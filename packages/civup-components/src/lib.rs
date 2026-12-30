//! Blocking BGE operations for a native host. Run calls on a blocking worker, not the UI
//! thread. Construction, discovery and inspection never download, install, elevate or launch.
//!
//! Keep one [`ComponentManager`] in application state; its clones share one operation mutex.
//! Tauri hosts should call it through `spawn_blocking` and expose only the typed operations, not
//! generic shell or file-copy commands. CivUp application updates are outside this crate.
//!
//! [`Config::cache_dir`] must be application-owned and outside the game. Release checks use the
//! actual upstream endpoints and pinned Ed25519 key, with a default 15-minute session cache.
//! The shared WinHTTP transport caps every response body while reading it; local distribution
//! overrides are disabled. Like the BGE installer, checks follow its pre-release channel when the
//! player chose it there (`%LOCALAPPDATA%\BetterGameExperience\canal.txt`). The complete pair
//! is verified again by the shared installer, under its installation lock and process guard.
//!
//! `detect` returns Steam-manifest candidates without selecting one. The host explicitly chooses
//! a validated game path. BGE installs beside Steam's DLLs. First install needs acknowledgement only
//! to adopt unrecorded BGE proxies or unauthenticated legacy backups. Automatic updates require
//! recorded hashes or a matching pair from a signed release manifest.
//! Unknown files and new game-build compatibility require separate review, never a guess that a DLL
//! is vanilla.
//! Installed/recorded versions are not the version loaded by a running game.
//!
//! Mutation errors serialize stable codes and safe messages, not arbitrary diagnostic strings.
//! Successful mutations whose follow-up inspection fails return that inspection error separately.
//! Permission errors do not elevate automatically. An authorized host flow must call the same
//! shared operations after elevation. Recovery is offline; keep the game's recovery journal.
//! Call `clear_cache` before shutdown (`process::exit` skips destructors). Only this manager's
//! private downloads are cleared, never supplied packages, other cache jobs or game journals.
//! Crashed-process cache leftovers are not swept automatically.
//!
//! Verify with `node scripts/vendor.mjs verify`, `cargo test --workspace --release` and
//! `cargo clippy --workspace --all-targets -- -D warnings` from this package. Synthetic transaction,
//! recovery and signature tests are retained in the vendored crate; its opt-in large-file profiler
//! is skipped by default. Vendor provenance and MIT terms are beside the vendored source.
mod backend;
mod discovery;
mod error;
mod model;

pub use error::{ComponentError, ErrorCode, ErrorDetails, Result};
pub use model::*;

use backend::{Backend, Native};
use bgd_updater::{managed, release};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tempfile::TempDir;

/// Clones share ONE operation mutex and ONE bounded, session-scoped release cache. The host should
/// keep one manager in application state. Other processes still meet the upstream installation lock.
#[derive(Clone)]
pub struct ComponentManager {
    state: Arc<Mutex<State>>,
    backend: Arc<dyn Backend>,
}
struct State {
    config: Config,
    cache: Option<CachedRelease>,
    auto_failed: Option<Instant>,
    installed_manifest: Option<Arc<release::Manifest>>,
    lookup_failed: Option<(String, Instant)>,
}
struct CachedRelease {
    directory: TempDir,
    manifest: Arc<release::Manifest>,
    info: ReleaseInfo,
    checked: Instant,
}

impl ComponentManager {
    pub fn new(config: Config) -> Result<Self> {
        if !cfg!(all(windows, target_arch = "x86_64")) {
            return Err(ComponentError::new(
                ErrorCode::UnsupportedPlatform,
                Operation::Inspect,
            ));
        }
        Self::create(config, Arc::new(Native))
    }
    fn create(config: Config, backend: Arc<dyn Backend>) -> Result<Self> {
        if !config.cache_dir.is_absolute()
            || config.release_cache_ttl.is_zero()
            || config.release_cache_ttl > Duration::from_secs(86400)
            || config.steam_roots.len() > 64
        {
            return Err(ComponentError::new(
                ErrorCode::InvalidConfiguration,
                Operation::Inspect,
            ));
        }
        Ok(Self {
            state: Arc::new(Mutex::new(State {
                config,
                cache: None,
                auto_failed: None,
                installed_manifest: None,
                lookup_failed: None,
            })),
            backend,
        })
    }
    fn lock(&self, operation: Operation) -> Result<MutexGuard<'_, State>> {
        self.state.try_lock().map_err(|e| match e {
            TryLockError::WouldBlock => ComponentError::new(ErrorCode::Busy, operation),
            TryLockError::Poisoned(_) => ComponentError::new(ErrorCode::Internal, operation),
        })
    }

    /// Returns choices; never silently selects the first Steam installation.
    pub fn detect(&self) -> Result<Detection> {
        let state = self.lock(Operation::Detect)?;
        let mut roots = state.config.steam_roots.clone();
        roots.extend(discovery::system_steam_roots());
        roots.truncate(64);
        Ok(discovery::discover(&roots))
    }
    pub fn set_game_path(&self, path: Option<PathBuf>) -> Result<Option<Installation>> {
        let mut state = self.lock(Operation::SelectGame)?;
        let Some(path) = path else {
            state.config.game_dir = None;
            return Ok(None);
        };
        let root = discovery::canonical_game(&path, Operation::SelectGame)?;
        let inspection = self.read_game(&root, Operation::SelectGame)?;
        let status = describe(&root, &inspection, &state);
        state.config.game_dir = Some(root);
        Ok(Some(status))
    }
    pub fn inspect(&self) -> Result<Installation> {
        let state = self.lock(Operation::Inspect)?;
        let root = selected_game(&state, Operation::Inspect)?;
        let inspection = self.read_game(&root, Operation::Inspect)?;
        Ok(describe(&root, &inspection, &state))
    }

    /// A failed refresh returns an error and retains the last verified release.
    pub fn check_release(&self, force: bool) -> Result<ReleaseInfo> {
        let mut state = self.lock(Operation::CheckRelease)?;
        let info = self.check(&mut state, force)?;
        if let Ok(root) = selected_game(&state, Operation::CheckRelease) {
            if self
                .read_game(&root, Operation::Inspect)
                .is_ok_and(|i| i.ownership.is_none() && complete(&i))
            {
                self.check_unrecorded(&mut state, &root);
            }
        }
        Ok(info)
    }
    fn check_unrecorded(&self, state: &mut State, root: &Path) {
        let Some(core) = proxy_bytes(root, 0) else {
            return;
        };
        let Some(version) = build_version(&core) else {
            return;
        };
        let Some(cache) = &state.cache else { return };
        if cache.manifest.version == version {
            state.installed_manifest = Some(cache.manifest.clone());
            state.lookup_failed = None;
            return;
        }
        if state
            .installed_manifest
            .as_ref()
            .is_some_and(|m| m.version == version)
            || state
                .lookup_failed
                .as_ref()
                .is_some_and(|(v, t)| *v == version && t.elapsed() < state.config.release_cache_ttl)
        {
            return;
        }
        let manifest = tempfile::tempdir_in(cache.directory.path())
            .ok()
            .and_then(|dir| self.backend.fetch_version(&version, dir.path()).ok());
        if let Some(manifest) = manifest {
            state.installed_manifest = Some(Arc::new(manifest));
            state.lookup_failed = None;
        } else {
            state.lookup_failed = Some((version, Instant::now()));
        }
    }

    fn check(&self, state: &mut State, force: bool) -> Result<ReleaseInfo> {
        if !force {
            if let Some(cache) = &state.cache {
                if cache.checked.elapsed() < state.config.release_cache_ttl {
                    let mut info = cache.info.clone();
                    info.from_cache = true;
                    return Ok(info);
                }
            }
        }
        let cache_dir = prepare_cache_root(&state.config, Operation::CheckRelease)?;
        let directory = tempfile::Builder::new()
            .prefix("bge-")
            .tempdir_in(cache_dir)
            .map_err(|e| {
                ComponentError::new(ErrorCode::CacheUnavailable, Operation::CheckRelease)
                    .with_diagnostic(e)
            })?;
        // This is the real upstream URL transport and pinned-key verifier, not a parallel verifier.
        let manifest = self.backend.fetch_manifest(directory.path()).map_err(|e| {
            ComponentError::new(ErrorCode::ReleaseCheckFailed, Operation::CheckRelease)
                .with_diagnostic(e)
        })?;
        let bytes = read_metadata(
            &directory.path().join("manifest.json"),
            release::MAX_MANIFEST_SIZE,
            Operation::CheckRelease,
        )?;
        let info = release_info(&manifest, &bytes);
        state.cache = Some(CachedRelease {
            directory,
            manifest: Arc::new(manifest),
            info: info.clone(),
            checked: Instant::now(),
        });
        Ok(info)
    }

    /// Downloads BOTH files without touching the selected game. install/update also call this
    /// verified download path when needed, then let the shared installer reverify at its boundary.
    pub fn download_release(&self, release_id: &str) -> Result<ReleaseInfo> {
        let mut state = self.lock(Operation::Download)?;
        self.download(&mut state, release_id, Operation::Download)?;
        Ok(state.cache.as_ref().unwrap().info.clone())
    }
    pub fn install(&self, request: InstallRequest) -> Result<MutationOutcome> {
        let mut state = self.lock(Operation::Install)?;
        let root = selected_game(&state, Operation::Install)?;
        let before = self.read_game(&root, Operation::Install)?;
        no_pending(&before, Operation::Install)?;
        if before.ownership.is_some() {
            return Err(ComponentError::new(
                ErrorCode::AlreadyManaged,
                Operation::Install,
            ));
        }
        // Side-by-side installs leave Steam's DLLs alone. Like the BGE installer, ask only before
        // adopting unrecorded BGE proxies or restoring backups from a legacy replacement install.
        let adopt = before.files.iter().any(|s| {
            matches!(
                s,
                managed::FileState::Installed | managed::FileState::RecordedOriginal
            )
        });
        if adopt && !request.acknowledge_unverified_originals {
            return Err(ComponentError::new(
                ErrorCode::ConsentRequired,
                Operation::Install,
            ));
        }
        self.download(&mut state, &request.release_id, Operation::Install)?;
        let cache = state.cache.as_ref().unwrap();
        self.backend
            .install(
                &root,
                cache.directory.path(),
                if adopt {
                    managed::OriginalPolicy::PreserveUnverified
                } else {
                    managed::OriginalPolicy::RecordedOnly
                },
                &mut || true,
            )
            .map_err(|e| ComponentError::installer(Operation::Install, e))?;
        Ok(self.completed(&state, &root, Operation::Install))
    }
    pub fn update(&self, release_id: &str) -> Result<MutationOutcome> {
        self.update_if(release_id, || true)
    }

    pub fn update_if(
        &self,
        release_id: &str,
        mut allowed: impl FnMut() -> bool,
    ) -> Result<MutationOutcome> {
        let mut state = self.lock(Operation::Update)?;
        self.apply_update(
            &mut state,
            release_id,
            managed::OriginalPolicy::RecordedOnly,
            &mut allowed,
        )
    }

    /// Only after the player confirms replacing a recognized custom BGE build.
    pub fn replace_custom(
        &self,
        release_id: &str,
        mut allowed: impl FnMut() -> bool,
    ) -> Result<MutationOutcome> {
        let mut state = self.lock(Operation::Update)?;
        self.apply_update(
            &mut state,
            release_id,
            managed::OriginalPolicy::ReplaceCustom,
            &mut allowed,
        )
    }

    /// The host checks the player's match again after verification, before the installer writes.
    pub fn automatic_update(
        &self,
        mut allowed: impl FnMut() -> bool,
    ) -> Result<Option<MutationOutcome>> {
        let mut state = self.lock(Operation::Update)?;
        if state
            .auto_failed
            .is_some_and(|t| t.elapsed() < state.config.release_cache_ttl)
        {
            return Ok(None);
        }
        let root = selected_game(&state, Operation::Update)?;
        let before = self.read_game(&root, Operation::Update)?;
        if !complete(&before) {
            return Ok(None);
        }
        let result = (|| {
            let release = self.check(&mut state, false)?;
            let (version, policy) = if let Some(owned) = before.ownership {
                (owned.release, managed::OriginalPolicy::Automatic)
            } else {
                self.check_unrecorded(&mut state, &root);
                let Some(startup) = proxy_bytes(&root, 1) else {
                    return Ok(None);
                };
                let Some(proof) = official_pair(&root, &state, &startup) else {
                    return Ok(None);
                };
                (proof.version.clone(), verified_policy(proof))
            };
            if !older(&version, &release.version) {
                return Ok(None);
            }
            self.install_update(&mut state, &root, &release.id, policy, &mut allowed)
                .map(Some)
        })();
        if result.as_ref().is_err_and(|e| e.code != ErrorCode::Busy) {
            state.auto_failed = Some(Instant::now());
        }
        result
    }

    fn apply_update(
        &self,
        state: &mut State,
        release_id: &str,
        policy: managed::OriginalPolicy,
        allowed: &mut dyn FnMut() -> bool,
    ) -> Result<MutationOutcome> {
        let root = selected_game(state, Operation::Update)?;
        let before = self.read_game(&root, Operation::Update)?;
        no_pending(&before, Operation::Update)?;
        let replacing = matches!(policy, managed::OriginalPolicy::ReplaceCustom);
        let policy = if !replacing && before.ownership.is_none() {
            if !complete(&before) {
                return Err(ComponentError::new(
                    ErrorCode::NotManaged,
                    Operation::Update,
                ));
            }
            let target_version = selected_release(state, release_id, Operation::Update)?
                .info
                .version
                .clone();
            let proof = proxy_bytes(&root, 1)
                .and_then(|startup| official_pair(&root, state, &startup))
                .ok_or_else(|| ComponentError::new(ErrorCode::NotManaged, Operation::Update))?;
            if !older(&proof.version, &target_version) {
                return Err(ComponentError::new(
                    ErrorCode::DowngradeBlocked,
                    Operation::Update,
                ));
            }
            verified_policy(proof)
        } else {
            policy
        };
        if (replacing && !describe(&root, &before, state).custom_build)
            || (!replacing && before.files.contains(&managed::FileState::Changed))
        {
            return Err(ComponentError::new(
                ErrorCode::InstallationChanged,
                Operation::Update,
            ));
        }
        let cache = selected_release(state, release_id, Operation::Update)?;
        if before
            .ownership
            .as_ref()
            .is_some_and(|o| older(&cache.info.version, &o.release))
        {
            return Err(ComponentError::new(
                ErrorCode::DowngradeBlocked,
                Operation::Update,
            ));
        }
        self.install_update(state, &root, release_id, policy, allowed)
    }

    fn install_update(
        &self,
        state: &mut State,
        root: &Path,
        release_id: &str,
        policy: managed::OriginalPolicy,
        allowed: &mut dyn FnMut() -> bool,
    ) -> Result<MutationOutcome> {
        self.download(state, release_id, Operation::Update)?;
        let cache = state.cache.as_ref().unwrap();
        self.backend
            .install(root, cache.directory.path(), policy, allowed)
            .map_err(|e| ComponentError::installer(Operation::Update, e))?;
        Ok(self.completed(state, root, Operation::Update))
    }
    pub fn remove(&self) -> Result<MutationOutcome> {
        let state = self.lock(Operation::Remove)?;
        let root = selected_game(&state, Operation::Remove)?;
        let before = self.read_game(&root, Operation::Remove)?;
        no_pending(&before, Operation::Remove)?;
        if before.ownership.is_none() {
            return Err(ComponentError::new(
                ErrorCode::NotManaged,
                Operation::Remove,
            ));
        }
        self.backend
            .remove(&root)
            .map_err(|e| ComponentError::installer(Operation::Remove, e))?;
        Ok(self.completed(&state, &root, Operation::Remove))
    }
    /// Does not need a selected release or a network connection. Never deletes the game's journal.
    pub fn recover(&self) -> Result<MutationOutcome> {
        let state = self.lock(Operation::Recover)?;
        let root = selected_game(&state, Operation::Recover)?;
        self.backend
            .recover(&root)
            .map_err(|e| ComponentError::installer(Operation::Recover, e))?;
        Ok(self.completed(&state, &root, Operation::Recover))
    }
    /// Only this manager's private download directory; not the cache root, other jobs or game data.
    /// Call before native-host shutdown, since process::exit does not run Rust destructors.
    pub fn clear_cache(&self) -> Result<()> {
        let mut state = self.lock(Operation::ClearCache)?;
        state.installed_manifest = None;
        state.lookup_failed = None;
        state.auto_failed = None;
        if let Some(cache) = state.cache.take() {
            cache.directory.close().map_err(|e| {
                ComponentError::new(ErrorCode::CacheUnavailable, Operation::ClearCache)
                    .with_diagnostic(e)
            })?;
        }
        Ok(())
    }

    fn read_game(&self, root: &Path, operation: Operation) -> Result<managed::Inspection> {
        self.backend
            .inspect(root)
            .map_err(|e| ComponentError::installer(operation, e))
    }
    fn completed(&self, state: &State, root: &Path, operation: Operation) -> MutationOutcome {
        match self.read_game(root, Operation::Inspect) {
            Ok(inspection) => MutationOutcome {
                operation,
                installation: Some(describe(root, &inspection, state)),
                inspection_error: None,
            },
            Err(error) => MutationOutcome {
                operation,
                installation: None,
                inspection_error: Some(error),
            },
        }
    }
    fn download(&self, state: &mut State, id: &str, operation: Operation) -> Result<()> {
        let cache = selected_release(state, id, operation)?;
        self.backend
            .verify_manifest(cache.directory.path())
            .map_err(|e| {
                ComponentError::new(ErrorCode::ReleaseDownloadFailed, operation).with_diagnostic(e)
            })?;
        let check_identity = || -> Result<()> {
            let bytes = read_metadata(
                &cache.directory.path().join("manifest.json"),
                release::MAX_MANIFEST_SIZE,
                operation,
            )?;
            if hash(&bytes) != cache.info.id {
                return Err(ComponentError::new(
                    ErrorCode::ReleaseSelectionChanged,
                    operation,
                ));
            }
            Ok(())
        };
        check_identity()?;
        self.backend
            .fetch_files(&cache.manifest, cache.directory.path())
            .map_err(|e| {
                ComponentError::new(ErrorCode::ReleaseDownloadFailed, operation).with_diagnostic(e)
            })?;
        check_identity()?;
        cache.info.downloaded = true;
        Ok(())
    }
}

fn selected_game(state: &State, operation: Operation) -> Result<PathBuf> {
    let path = state
        .config
        .game_dir
        .as_ref()
        .ok_or_else(|| ComponentError::new(ErrorCode::GamePathRequired, operation))?;
    discovery::canonical_game(path, operation)
}
fn fresh_cache(state: &State) -> Option<&CachedRelease> {
    state
        .cache
        .as_ref()
        .filter(|cache| cache.checked.elapsed() < state.config.release_cache_ttl)
}
fn no_pending(inspection: &managed::Inspection, operation: Operation) -> Result<()> {
    if inspection.recovery_pending {
        Err(ComponentError::new(ErrorCode::RecoveryRequired, operation))
    } else {
        Ok(())
    }
}
fn selected_release<'a>(
    state: &'a mut State,
    id: &str,
    operation: Operation,
) -> Result<&'a mut CachedRelease> {
    let cache = state
        .cache
        .as_mut()
        .ok_or_else(|| ComponentError::new(ErrorCode::ReleaseCheckRequired, operation))?;
    if cache.info.id != id {
        return Err(ComponentError::new(
            ErrorCode::ReleaseSelectionChanged,
            operation,
        ));
    }
    if cache.checked.elapsed() >= state.config.release_cache_ttl {
        return Err(ComponentError::new(
            ErrorCode::ReleaseCheckRequired,
            operation,
        ));
    }
    Ok(cache)
}
fn prepare_cache_root(config: &Config, operation: Operation) -> Result<PathBuf> {
    // Resolve existing ancestors before making directories, so an accidental cache inside the game
    // is rejected without writing there. Missing suffixes must be ordinary path components.
    let mut ancestor = config.cache_dir.as_path();
    let mut missing = Vec::new();
    while !ancestor.exists() {
        missing.push(
            ancestor
                .file_name()
                .ok_or_else(|| ComponentError::new(ErrorCode::InvalidConfiguration, operation))?,
        );
        ancestor = ancestor
            .parent()
            .ok_or_else(|| ComponentError::new(ErrorCode::InvalidConfiguration, operation))?;
    }
    let mut resolved = fs::canonicalize(ancestor).map_err(|e| {
        ComponentError::new(ErrorCode::CacheUnavailable, operation).with_diagnostic(e)
    })?;
    for name in missing.into_iter().rev() {
        resolved.push(name);
    }
    if let Some(game) = &config.game_dir {
        let game = discovery::canonical_game(game, operation)?;
        if resolved.starts_with(game) {
            return Err(ComponentError::new(
                ErrorCode::InvalidConfiguration,
                operation,
            ));
        }
    }
    fs::create_dir_all(&resolved).map_err(|e| {
        ComponentError::new(ErrorCode::CacheUnavailable, operation).with_diagnostic(e)
    })?;
    Ok(resolved)
}
fn read_metadata(path: &Path, limit: u64, operation: Operation) -> Result<Vec<u8>> {
    let fail = || {
        ComponentError::new(
            if operation == Operation::CheckRelease {
                ErrorCode::ReleaseCheckFailed
            } else {
                ErrorCode::ReleaseDownloadFailed
            },
            operation,
        )
    };
    let file = fs::File::open(path).map_err(|e| fail().with_diagnostic(e))?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| fail().with_diagnostic(e))?;
    if bytes.len() as u64 > limit {
        return Err(fail());
    }
    Ok(bytes)
}
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn release_info(manifest: &release::Manifest, bytes: &[u8]) -> ReleaseInfo {
    let extra: serde_json::Value = serde_json::from_slice(bytes).unwrap_or_default();
    let lobby_version = extra
        .get("lobby_version")
        .and_then(|v| v.as_str())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 64
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
        })
        .map(str::to_owned);
    let source_commit = extra
        .get("commit")
        .and_then(|v| v.as_str())
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned);
    ReleaseInfo {
        id: hash(bytes),
        version: manifest.version.clone(),
        lobby_version,
        source_commit,
        checked_at_unix_ms: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u64::MAX as u128) as u64,
        from_cache: false,
        downloaded: false,
        game_compatibility_verified: false,
        files: manifest
            .files
            .iter()
            .map(|f| ReleaseFile {
                name: f.name.clone(),
                destination: f.dest.clone(),
                size: f.size,
                sha256: f.sha256.clone(),
            })
            .collect(),
    }
}
fn older(target: &str, installed: &str) -> bool {
    match (
        semver::Version::parse(target),
        semver::Version::parse(installed),
    ) {
        (Ok(target), Ok(installed)) => target < installed,
        _ => false,
    }
}
fn proxy_bytes(root: &Path, index: usize) -> Option<Vec<u8>> {
    let target = &managed::TARGETS[index];
    let path = root.join(target.dest).join(target.name);
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > release::MAX_DLL_SIZE {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(release::MAX_DLL_SIZE)
        .read_to_end(&mut bytes)
        .ok()?;
    contains(&bytes, b"BetterGameDLLs").then_some(bytes)
}

fn contains(bytes: &[u8], marker: &[u8]) -> bool {
    bytes.windows(marker.len()).any(|part| part == marker)
}

fn build_version(bytes: &[u8]) -> Option<String> {
    for marker in [
        b"dll_version".as_slice(),
        b"BGD_GameCore_XP2.dll",
        b"BgdVersion=",
    ] {
        let Some(start) = bytes.windows(marker.len()).position(|part| part == marker) else {
            continue;
        };
        let rest = &bytes[start + marker.len()..];
        let length = rest
            .iter()
            .take(32)
            .take_while(|c| c.is_ascii_digit() || **c == b'.')
            .count();
        let version = std::str::from_utf8(&rest[..length]).ok()?;
        if semver::Version::parse(version).is_ok() {
            return Some(version.into());
        }
    }
    None
}

fn complete(inspection: &managed::Inspection) -> bool {
    !inspection.recovery_pending
        && inspection
            .files
            .iter()
            .all(|s| *s == managed::FileState::Installed)
}

// Embedded versions locate metadata. Only a signed manifest matching both files proves the build.
fn official_pair<'a>(
    root: &Path,
    state: &'a State,
    startup: &[u8],
) -> Option<&'a release::Manifest> {
    let winmm = hash(startup);
    let core = hash(&proxy_bytes(root, 0)?);
    state
        .cache
        .as_ref()
        .map(|c| c.manifest.as_ref())
        .into_iter()
        .chain(state.installed_manifest.as_deref())
        .find(|manifest| {
            managed::TARGETS
                .iter()
                .zip([&core, &winmm])
                .all(|(target, digest)| {
                    manifest
                        .files
                        .iter()
                        .any(|f| f.name == target.name && &f.sha256 == digest)
                })
        })
}

fn verified_policy(manifest: &release::Manifest) -> managed::OriginalPolicy {
    managed::OriginalPolicy::VerifiedPair(managed::TARGETS.each_ref().map(|target| {
        let file = manifest
            .files
            .iter()
            .find(|f| f.name == target.name)
            .expect("validated pair");
        file.sha256
            .as_bytes()
            .try_into()
            .expect("validated SHA-256")
    }))
}

struct CustomBuild {
    version: Option<String>,
}

fn custom_build(root: &Path, inspection: &managed::Inspection) -> Option<CustomBuild> {
    let mut version = None;
    for (i, marker) in [b"RolloverProxyStatus".as_slice(), b"StartupProxyStatus"]
        .iter()
        .enumerate()
    {
        match inspection.files[i] {
            managed::FileState::Installed => continue,
            managed::FileState::Changed => {
                let bytes = proxy_bytes(root, i)?;
                if !contains(&bytes, marker) {
                    return None;
                }
                version = build_version(&bytes).or(version);
            }
            _ => return None,
        }
    }
    Some(CustomBuild { version })
}

fn describe(root: &Path, inspection: &managed::Inspection, manager: &State) -> Installation {
    let cache = fresh_cache(manager);
    let installed = inspection.ownership.is_some() && complete(inspection);
    let state = if inspection.recovery_pending {
        InstallationState::RecoveryRequired
    } else if installed {
        InstallationState::Installed
    } else if inspection.ownership.is_some() {
        InstallationState::RepairRequired
    } else {
        InstallationState::Unmanaged
    };
    let startup = (state == InstallationState::Unmanaged)
        .then(|| proxy_bytes(root, 1))
        .flatten();
    let unrecorded = complete(inspection) && inspection.ownership.is_none();
    let proof = startup
        .as_deref()
        .filter(|_| unrecorded)
        .and_then(|bytes| official_pair(root, manager, bytes));
    let custom = if unrecorded && proof.is_none() {
        Some(CustomBuild {
            version: startup
                .as_deref()
                .and_then(build_version)
                .or_else(|| proxy_bytes(root, 0).and_then(|b| build_version(&b))),
        })
    } else if state == InstallationState::RepairRequired {
        custom_build(root, inspection)
    } else {
        None
    };
    let update =
        match (&inspection.ownership, cache, proof) {
            _ if inspection.recovery_pending || state == InstallationState::RepairRequired => {
                UpdateAvailability::RepairRequired
            }
            (None, Some(cache), Some(proof)) => {
                let version = &proof.version;
                if version == &cache.info.version {
                    UpdateAvailability::Current
                } else if older(version, &cache.info.version) {
                    UpdateAvailability::Available
                } else {
                    UpdateAvailability::OlderRelease
                }
            }
            (Some(owned), Some(cache), _) if installed => {
                if managed::TARGETS.iter().enumerate().all(|(i, target)| {
                    cache.manifest.files.iter().any(|f| {
                        f.name == target.name && f.sha256 == owned.files[i].installed_sha256
                    })
                }) {
                    UpdateAvailability::Current
                } else if older(&cache.info.version, &owned.release) {
                    UpdateAvailability::OlderRelease
                } else {
                    UpdateAvailability::Available
                }
            }
            _ => UpdateAvailability::Unknown,
        };
    Installation {
        game_dir: root.into(),
        state,
        installed_by_hand: startup.is_some(),
        custom_build: custom.is_some(),
        installed_version: inspection
            .ownership
            .as_ref()
            .filter(|_| installed)
            .map(|o| o.release.clone())
            .or_else(|| proof.map(|m| m.version.clone()))
            .or_else(|| custom.and_then(|build| build.version)),
        recorded_version: inspection.ownership.as_ref().map(|o| o.release.clone()),
        originals_verified: inspection.ownership.as_ref().map(|o| o.originals_verified),
        recovery_pending: inspection.recovery_pending,
        update,
        files: managed::TARGETS
            .iter()
            .zip(&inspection.files)
            .map(|(target, state)| InstalledFile {
                name: target.name.into(),
                state: match state {
                    managed::FileState::Missing => FileState::Missing,
                    managed::FileState::Unmanaged => FileState::Unmanaged,
                    managed::FileState::Installed => FileState::Installed,
                    managed::FileState::RecordedOriginal => FileState::RecordedOriginal,
                    managed::FileState::Changed => FileState::Changed,
                },
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests;
