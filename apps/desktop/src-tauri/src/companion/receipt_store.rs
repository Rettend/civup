use super::model::{persist, CaptureContext, Failure, Result};
use super::upload::{read_bundle, Bundle};
use civup_native::Keep;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

const MAX_RETAINED: usize = 4;
const MAX_RETAINED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const ZIP_LIMIT: u64 = 512 * 1024 * 1024;
const ZIP_STAGE: &str = ".civup-upload-bundle.stage";
const MAX_LEGACY_STAGES: usize = 8;

fn recovery() -> Failure {
    Failure::new("upload_recovery_required")
}
fn storage(e: impl std::fmt::Debug) -> Failure {
    Failure::diagnostic("storage_failed", e)
}
fn legacy_stage(name: &str) -> bool {
    name.strip_prefix(".tmp")
        .is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
}
fn reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}
fn plain_directory(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path).map_err(storage)?;
    if !metadata.is_dir() || reparse(&metadata) {
        return Err(recovery());
    }
    Ok(())
}
fn plain_file(path: &Path, limit: u64) -> Result<u64> {
    let metadata = fs::symlink_metadata(path).map_err(storage)?;
    if !metadata.is_file() || reparse(&metadata) || metadata.len() > limit {
        return Err(recovery());
    }
    Ok(metadata.len())
}
struct OperationFile {
    path: PathBuf,
    payload: bool,
    staging: bool,
    bytes: u64,
}
fn operation_files(root: &Path) -> Result<Vec<OperationFile>> {
    plain_directory(root)?;
    let mut files = Vec::new();
    let mut legacy = 0;
    for (index, entry) in fs::read_dir(root).map_err(storage)?.enumerate() {
        if index >= 5 + MAX_LEGACY_STAGES {
            return Err(recovery());
        }
        let entry = entry.map_err(storage)?;
        let name = entry.file_name().into_string().map_err(|_| recovery())?;
        let staging = name == ZIP_STAGE || legacy_stage(&name);
        let payload = staging || name == "bundle.zip";
        let maximum = match name.as_str() {
            "upload.json" => 1024 * 1024,
            "prepare.json" | "manual-intent.json" => 64 * 1024,
            "bundle.zip" => ZIP_LIMIT,
            _ if staging => ZIP_LIMIT,
            _ => return Err(recovery()),
        };
        if legacy_stage(&name) {
            legacy += 1;
            if legacy > MAX_LEGACY_STAGES {
                return Err(recovery());
            }
        }
        let path = entry.path();
        let bytes = plain_file(&path, maximum)?;
        files.push(OperationFile {
            path,
            payload,
            staging,
            bytes,
        });
    }
    Ok(files)
}

/// One fixed, nonauthoritative ZIP slot per reserved operation. A process crash
/// cannot create a new random large file on every retry. No stage is ever uploaded.
pub(super) struct ZipStage {
    path: PathBuf,
}
impl ZipStage {
    pub(super) fn create(root: &Path) -> Result<(Self, fs::File)> {
        let files = operation_files(root)?;
        if files.iter().any(|f| f.payload && !f.staging) {
            return Err(recovery());
        }
        // Only exact owned stages are discarded, never a published ZIP or receipt.
        for file in files.into_iter().filter(|f| f.staging) {
            fs::remove_file(file.path).map_err(storage)?;
        }
        let path = root.join(ZIP_STAGE);
        let mut options = fs::OpenOptions::new();
        options.create_new(true).read(true).write(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x0020_0000);
        }
        let file = options.open(&path).map_err(storage)?;
        Ok((Self { path }, file))
    }
    pub(super) fn publish(self, root: &Path) -> Result<()> {
        plain_file(&self.path, ZIP_LIMIT)?;
        // Atomic no-clobber publication. The ZIP writer/hash reader is already closed.
        fs::hard_link(&self.path, root.join("bundle.zip")).map_err(storage)?;
        fs::remove_file(&self.path).map_err(storage)
    }
}

/// App-owned journal directories. No caller supplies a path or server identity.
pub struct Receipts {
    root: PathBuf,
}
impl Receipts {
    pub fn read_only(root: &Path) -> Self {
        Self { root: root.into() }
    }
    fn hold_key(context: &CaptureContext) -> String {
        format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(
                    context.account_id.as_deref(),
                    &context.player_id,
                    &context.session_id,
                    context.attempt_id.as_deref(),
                    context.revision,
                    context.settings_revision
                ))
                .unwrap_or_default()
            )
        )
    }
    fn holds(&self) -> Result<std::collections::BTreeMap<String, bool>> {
        let path = self.root.join("automatic-holds.json");
        if !path.exists() {
            return Ok(Default::default());
        }
        super::model::load(&path, 128 * 1024)
            .ok_or_else(|| Failure::new("upload_recovery_required"))
    }
    pub fn hold(&self, context: &CaptureContext) -> Result<()> {
        let mut holds = self.holds()?;
        holds.insert(Self::hold_key(context), true);
        if holds.len() > 1024 {
            return Err(Failure::new("upload_storage_full"));
        }
        persist(&self.root.join("automatic-holds.json"), &holds)
    }
    fn explicit_new(&self, context: &CaptureContext, path: PathBuf) -> Result<PathBuf> {
        let mut holds = self.holds()?;
        if holds.remove(&Self::hold_key(context)).is_some() {
            persist(&self.root.join("automatic-holds.json"), &holds)?;
        }
        Ok(path)
    }
    pub fn ensure_capacity(&self, selected: &Path) -> Result<()> {
        let mut count = 0;
        let mut bytes = 0u64;
        let mut selected_bytes = ZIP_LIMIT;
        for (_, path) in self.paths()? {
            let files = operation_files(&path)?;
            let actual = files
                .iter()
                .filter(|f| f.payload)
                .map(|f| f.bytes)
                .sum::<u64>();
            let needs_zip = match read_bundle(&path)? {
                Some(bundle) => bundle.needs_zip(),
                None => {
                    let prepared = super::model::load::<serde_json::Value>(
                        &path.join("prepare.json"),
                        64 * 1024,
                    )
                    .ok_or_else(recovery)?;
                    if !prepared["owner"]
                        .as_str()
                        .is_some_and(super::model::valid_id)
                        || !prepared["player"]
                            .as_str()
                            .is_some_and(super::model::valid_id)
                    {
                        return Err(recovery());
                    }
                    prepared["disposed"] != true
                }
            };
            let retained = files.iter().any(|f| f.payload) || needs_zip;
            let reservation = if needs_zip {
                actual.max(ZIP_LIMIT)
            } else {
                actual
            };
            if path == selected {
                selected_bytes = reservation.max(ZIP_LIMIT);
                continue;
            }
            count += usize::from(retained);
            bytes = bytes.saturating_add(reservation);
        }
        if count >= MAX_RETAINED || bytes.saturating_add(selected_bytes) > MAX_RETAINED_BYTES {
            return Err(Failure::new("upload_storage_full"));
        }
        Ok(())
    }
    pub fn discard_local(&self, path: &Path, context: Option<&CaptureContext>) -> Result<()> {
        if let Some(context) = context {
            self.hold(context)?;
        }
        let id = path
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|id| valid_id(id))
            .ok_or_else(|| Failure::new("upload_recovery_required"))?;
        if self.path(id)? != path {
            return Err(Failure::new("upload_recovery_required"));
        }
        // Validate before moving: an unknown attachment must not poison every open
        // by first being moved into an otherwise authorized cleanup directory.
        operation_files(path)?;
        let removed = self.root.join(format!("removed-{id}"));
        fs::rename(path, &removed).map_err(|e| Failure::diagnostic("storage_failed", e))?;
        self.clean_removed()
    }
    fn clean_removed(&self) -> Result<()> {
        for (index, entry) in fs::read_dir(&self.root)
            .map_err(|e| Failure::diagnostic("storage_failed", e))?
            .enumerate()
        {
            if index >= 256 {
                return Err(Failure::new("upload_storage_full"));
            }
            let entry = entry.map_err(|e| Failure::diagnostic("storage_failed", e))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.strip_prefix("removed-").is_some_and(valid_id) {
                continue;
            }
            plain_directory(&entry.path())?;
            let files = operation_files(&entry.path())?;
            for file in files {
                fs::remove_file(file.path).map_err(|e| Failure::diagnostic("storage_failed", e))?;
            }
            fs::remove_dir(entry.path()).map_err(|e| Failure::diagnostic("storage_failed", e))?;
        }
        Ok(())
    }
    pub fn path(&self, id: &str) -> Result<PathBuf> {
        if !valid_id(id) {
            return Err(Failure::new("upload_recovery_required"));
        }
        let path = self.root.join("operations").join(id);
        plain_directory(&path)?;
        Ok(path)
    }
    pub fn paths(&self) -> Result<Vec<(String, PathBuf)>> {
        let mut paths = Vec::new();
        let entries = match fs::read_dir(self.root.join("operations")) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(paths),
            Err(e) => return Err(Failure::diagnostic("storage_failed", e)),
        };
        for entry in entries {
            let id = entry
                .map_err(|e| Failure::diagnostic("storage_failed", e))?
                .file_name()
                .to_string_lossy()
                .into_owned();
            paths.push((id.clone(), self.path(&id)?));
        }
        Ok(paths)
    }
    pub fn open(root: &Path) -> Result<Self> {
        fs::create_dir_all(root.join("operations"))
            .map_err(|e| Failure::diagnostic("storage_failed", e))?;
        let store = Self { root: root.into() };
        store.clean_removed()?;
        store.remove_finished();
        store.import_legacy()?;
        Ok(store)
    }
    fn remove_finished(&self) {
        for (_, path) in self.paths().unwrap_or_default() {
            if read_bundle(&path).is_ok_and(|bundle| bundle.is_some_and(|b| b.finished())) {
                if let Err(error) = self.discard_local(&path, None) {
                    eprintln!("[companion:receipt] {error:?}");
                }
            }
        }
    }
    pub fn entries(&self) -> Result<Vec<(String, PathBuf, Bundle)>> {
        let entries = fs::read_dir(self.root.join("operations"))
            .map_err(|e| Failure::diagnostic("storage_failed", e))?;
        let mut result = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| Failure::diagnostic("storage_failed", e))?;
            let id = entry.file_name().to_string_lossy().into_owned();
            if !valid_id(&id)
                || !entry
                    .file_type()
                    .is_ok_and(|kind| kind.is_dir() && !kind.is_symlink())
            {
                return Err(Failure::new("upload_recovery_required"));
            }
            if let Some(bundle) = read_bundle(&entry.path())? {
                result.push((id, entry.path(), bundle));
            }
        }
        Ok(result)
    }
    /// Stops uploads that can no longer finish and deletes their folders, never the saves.
    pub fn drop_unfinished(
        &self,
        dead: impl Fn(Option<&CaptureContext>, &Path) -> bool,
    ) -> Result<()> {
        for (_, path) in self.paths()? {
            if let Some(mut bundle) = read_bundle(&path)? {
                if !bundle.unresolved() || !dead(bundle.context.as_ref(), &path) {
                    continue;
                }
                bundle.stop();
                persist(&path.join("upload.json"), &bundle)?;
            } else {
                let file = path.join("prepare.json");
                let Some(mut prepared) = super::model::load::<serde_json::Value>(&file, 64 * 1024)
                else {
                    continue;
                };
                let context = serde_json::from_value(prepared["context"].clone()).ok();
                if !dead(context.as_ref(), &path) {
                    continue;
                }
                prepared["disposed"] = true.into();
                persist(&file, &prepared)?;
            }
            // A folder still in use stays behind, stopped.
            if let Err(error) = self.discard_local(&path, None) {
                eprintln!("[companion:receipt] {error:?}");
            }
        }
        Ok(())
    }
    pub fn canonical(&self, context: &CaptureContext) -> Result<PathBuf> {
        for (_, path, bundle) in self.entries()? {
            if bundle.unresolved()
                && bundle
                    .context
                    .as_ref()
                    .is_some_and(|c| c.same_attempt(context))
            {
                return Ok(path);
            }
        }
        if let Some(path) = self.preparing(
            context.account_id.as_deref().unwrap_or(""),
            &context.player_id,
            Some(context),
        )? {
            self.ensure_capacity(&path)?;
            return self.explicit_new(context, path);
        }
        let path = self.allocate(
            context
                .account_id
                .as_deref()
                .ok_or_else(|| Failure::new("account_changed"))?,
            &context.player_id,
            Some(context),
        )?;
        self.explicit_new(context, path)
    }
    pub fn canonical_automatic(&self, context: &CaptureContext) -> Result<PathBuf> {
        let entries = self.entries()?;
        for (_, path, bundle) in &entries {
            if bundle
                .context
                .as_ref()
                .is_some_and(|c| c.same_attempt(context))
                && bundle.unresolved()
            {
                return if bundle.paused() {
                    Err(Failure::new("upload_paused"))
                } else {
                    Ok(path.clone())
                };
            }
        }
        if self.holds()?.contains_key(&Self::hold_key(context))
            || entries.iter().any(|(_, _, bundle)| {
                bundle
                    .context
                    .as_ref()
                    .is_some_and(|c| c.same_attempt(context))
                    && bundle.disposed()
            })
        {
            return Err(Failure::new("upload_paused"));
        }
        if let Some(path) = self.preparing(
            context.account_id.as_deref().unwrap_or(""),
            &context.player_id,
            Some(context),
        )? {
            let prepared =
                super::model::load::<serde_json::Value>(&path.join("prepare.json"), 64 * 1024)
                    .ok_or_else(|| Failure::new("upload_recovery_required"))?;
            if prepared["paused"] == true {
                return Err(Failure::new("upload_paused"));
            }
        }
        self.canonical(context)
    }
    pub fn manual(&self, owner: &str, player: &str, create: bool) -> Result<PathBuf> {
        for (_, path, bundle) in self.entries()? {
            if bundle.unresolved()
                && bundle
                    .external
                    .as_ref()
                    .is_some_and(|e| e.account_id == owner && e.player_id == player)
            {
                return if create {
                    Err(Failure::new("upload_recovery_required"))
                } else {
                    Ok(path)
                };
            }
        }
        if let Some(path) = self.preparing(owner, player, None)? {
            self.ensure_capacity(&path)?;
            return if create {
                Ok(path)
            } else {
                Err(Failure::new("manual_select_again"))
            };
        }
        if create {
            self.allocate(owner, player, None)
        } else {
            Err(Failure::new("manual_select_again"))
        }
    }
    fn preparing(
        &self,
        owner: &str,
        player: &str,
        context: Option<&CaptureContext>,
    ) -> Result<Option<PathBuf>> {
        for entry in fs::read_dir(self.root.join("operations"))
            .map_err(|e| Failure::diagnostic("storage_failed", e))?
        {
            let path = entry
                .map_err(|e| Failure::diagnostic("storage_failed", e))?
                .path();
            if path.join("upload.json").exists() {
                continue;
            }
            let Some(prepared) =
                super::model::load::<serde_json::Value>(&path.join("prepare.json"), 64 * 1024)
            else {
                continue;
            };
            if prepared["owner"] != owner || prepared["player"] != player {
                continue;
            }
            if prepared["disposed"] == true {
                continue;
            }
            let same = context.map_or(prepared["context"].is_null(), |context| {
                serde_json::from_value::<CaptureContext>(prepared["context"].clone())
                    .is_ok_and(|old| old.same_attempt(context))
            });
            if same {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }
    fn allocate(
        &self,
        owner: &str,
        player: &str,
        context: Option<&CaptureContext>,
    ) -> Result<PathBuf> {
        self.ensure_capacity(std::path::Path::new(""))?;
        self.allocate_metadata(owner, player, context)
    }
    fn allocate_metadata(
        &self,
        owner: &str,
        player: &str,
        context: Option<&CaptureContext>,
    ) -> Result<PathBuf> {
        let id = super::intent::opaque_id()?;
        let staged = tempfile::tempdir_in(&self.root)
            .map_err(|e| Failure::diagnostic("storage_failed", e))?;
        persist(
            &staged.path().join("prepare.json"),
            &serde_json::json!({"owner":owner,"player":player,"context":context}),
        )?;
        let path = self.root.join("operations").join(id);
        fs::rename(staged.path(), &path).map_err(|e| Failure::diagnostic("storage_failed", e))?;
        Ok(path)
    }
    fn import_legacy(&self) -> Result<()> {
        // The migration ID is durable before moving either file, so an interrupted migration
        // resumes into the same directory rather than manufacturing a second operation.
        let legacy = read_bundle(&self.root)?;
        if let Some(bundle) = legacy {
            let marker = self.root.join("legacy-migration.json");
            let id = if marker.exists() {
                super::model::load::<String>(&marker, 256)
                    .filter(|id| valid_id(id))
                    .ok_or_else(|| Failure::new("upload_recovery_required"))?
            } else {
                let id = super::intent::opaque_id()?;
                persist(&marker, &id)?;
                id
            };
            let destination = self.root.join("operations").join(id);
            fs::create_dir_all(&destination)
                .map_err(|e| Failure::diagnostic("storage_failed", e))?;
            match read_bundle(&destination)? {
                Some(existing)
                    if serde_json::to_value(&existing)
                        .map_err(|e| Failure::diagnostic("storage_failed", e))?
                        != serde_json::to_value(&bundle)
                            .map_err(|e| Failure::diagnostic("storage_failed", e))? =>
                {
                    return Err(Failure::new("upload_recovery_required"))
                }
                Some(_) => {}
                None => persist(&destination.join("upload.json"), &bundle)?,
            }
            move_if_present(
                &self.root.join("bundle.zip"),
                &destination.join("bundle.zip"),
            )?;
            move_if_present(
                &self.root.join("manual-intent.json"),
                &destination.join("manual-intent.json"),
            )?;
            fs::remove_file(self.root.join("upload.json"))
                .map_err(|e| Failure::diagnostic("storage_failed", e))?;
            fs::remove_file(marker).map_err(|e| Failure::diagnostic("storage_failed", e))?;
        }
        let old = self.root.join("last-completed.json");
        if old.exists() {
            let value = super::model::load::<serde_json::Value>(&old, 1024 * 1024)
                .ok_or_else(|| Failure::new("upload_recovery_required"))?;
            let bundle: Bundle = serde_json::from_value(value)
                .map_err(|e| Failure::diagnostic("upload_recovery_required", e))?;
            let bundle = super::upload::validate_bundle(bundle)?;
            if !self.entries()?.iter().any(|(_, _, existing)| {
                existing.upload_id == bundle.upload_id && existing.sha256 == bundle.sha256
            }) {
                let (owner, player) = bundle.owner()?;
                let destination = self.allocate_metadata(owner, player, bundle.context.as_ref())?;
                persist(&destination.join("upload.json"), &bundle)?;
            }
            // Old code could archive before reconciling. The imported original tickets remain
            // unresolved even when the old code already removed their ZIP; exact ACK replay is safe.
            fs::remove_file(old).map_err(|e| Failure::diagnostic("storage_failed", e))?;
        }
        Ok(())
    }
}
fn move_if_present(source: &Path, destination: &Path) -> Result<()> {
    if source
        .try_exists()
        .map_err(|e| Failure::diagnostic("storage_failed", e))?
        && destination
            .try_exists()
            .map_err(|e| Failure::diagnostic("storage_failed", e))?
    {
        return Err(Failure::new("upload_recovery_required"));
    }
    match fs::rename(source, destination) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(Failure::diagnostic("storage_failed", e)),
    }
}
pub fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Whether an upload was given up: nothing written to its receipt since `before`, which a resume
/// would do, and not one the server has completed.
pub(super) fn given_up(operation: &Path, before: u64) -> bool {
    ["upload.json", "prepare.json"]
        .iter()
        .find_map(|name| {
            fs::metadata(operation.join(name))
                .and_then(|m| m.modified())
                .ok()
        })
        .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
        .is_some_and(|at| at.as_millis() < u128::from(before))
        && !read_bundle(operation).is_ok_and(|b| b.is_some_and(|b| !b.needs_zip()))
}

/// Conservative protection covers every retained ticket, including DONE, other owners and
/// interrupted/legacy migrations. A malformed journal fails closed instead of enabling pruning.
/// The saves unfinished uploads still need. None when that cannot be told, so nothing may go.
pub(super) fn held(roots: &[PathBuf]) -> Result<Option<Keep>> {
    held_since(roots, 0)
}

pub(super) fn held_since(roots: &[PathBuf], before: u64) -> Result<Option<Keep>> {
    let mut keep = Keep::default();
    for root in roots {
        if root.join("upload.json").exists() || root.join("last-completed.json").exists() {
            return Ok(None);
        }
        let entries = match fs::read_dir(root.join("operations")) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(Failure::diagnostic("storage_failed", e)),
        };
        for entry in entries {
            let path = entry
                .map_err(|e| Failure::diagnostic("storage_failed", e))?
                .path();
            if before > 0 && given_up(&path, before) {
                continue;
            }
            let session = match read_bundle(&path)? {
                Some(bundle) if !bundle.unresolved() => continue,
                Some(bundle) => {
                    keep.pending_hashes.extend(
                        bundle
                            .tickets
                            .iter()
                            .filter_map(|t| t["sha256"].as_str().map(str::to_owned)),
                    );
                    bundle.context.map(|context| context.session_id)
                }
                // Still being prepared: its saves are those linked to the match.
                None => {
                    let prepared = super::model::load::<serde_json::Value>(
                        &path.join("prepare.json"),
                        64 * 1024,
                    );
                    match prepared {
                        Some(p) if p["disposed"] == true => continue,
                        Some(p) => p["context"]["sessionId"].as_str().map(str::to_owned),
                        None => continue,
                    }
                }
            };
            keep.pending_sessions.extend(session);
        }
    }
    Ok(Some(keep))
}

pub fn protection(roots: &[PathBuf], hashes: Option<&HashSet<String>>) -> Result<bool> {
    for root in roots {
        if root.join("upload.json").exists() || root.join("last-completed.json").exists() {
            return Ok(true);
        }
        let operations = root.join("operations");
        let entries = match fs::read_dir(operations) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(Failure::diagnostic("storage_failed", e)),
        };
        for entry in entries {
            let entry = entry.map_err(|e| Failure::diagnostic("storage_failed", e))?;
            let Some(bundle) = read_bundle(&entry.path())? else {
                let prepared = super::model::load::<serde_json::Value>(
                    &entry.path().join("prepare.json"),
                    64 * 1024,
                );
                if prepared.is_some_and(|p| p["disposed"] == true) {
                    continue;
                }
                return Ok(true);
            }; // preparation reserves protection before taking the snapshot
            let pins = |hashes: &HashSet<String>| {
                let mut tickets = bundle.tickets.iter();
                tickets.any(|t| t["sha256"].as_str().is_some_and(|s| hashes.contains(s)))
            };
            if bundle.unresolved() && hashes.is_none_or(pins) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn context(index: usize) -> CaptureContext {
        serde_json::from_value(json!({"schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a","sessionId":format!("session-{index}"),"matchId":"match-a","attemptId":format!("attempt-{index}"),"revision":1,"sessionVersion":3,"settingsRevision":2,"expiresAt":super::super::model::now_ms()+120000,"phase":"reported","publication":"public-after-match"})).unwrap()
    }
    #[test]
    fn prepared_directories_and_zip_bytes_count_toward_capacity_but_completed_metadata_does_not_reserve_a_zip(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        for i in 0..MAX_RETAINED {
            let path = store.canonical(&context(i)).unwrap();
            fs::write(path.join("bundle.zip"), b"reserved").unwrap();
        }
        assert_eq!(
            store.canonical(&context(10)).unwrap_err().code,
            "upload_storage_full"
        );
        let receipt = json!({"schemaVersion":1,"context":context(20),"external":null,"tickets":[],"sha256":"a".repeat(64),"bytes":1,"uploadId":"upload-completed","artifactId":"artifact-a","parts":[],"serverCompleted":true,"localReconciled":true});
        persist(&temp.path().join("last-completed.json"), &receipt).unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        assert_eq!(store.paths().unwrap().len(), 5);
        assert!(!temp.path().join("last-completed.json").exists());
    }
    #[test]
    fn unfinished_uploads_hold_their_saves_and_their_match() {
        let temp = tempfile::tempdir().unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        let receipt = |index: usize, hash: &str, done: bool| json!({"schemaVersion":1,"context":context(index),"external":null,"tickets":[{"sha256":hash}],"sha256":"a".repeat(64),"bytes":1,"uploadId":"upload-a","artifactId":done.then_some("artifact-a"),"parts":[],"serverCompleted":done,"localReconciled":done});
        let paths = [1, 2, 3, 4].map(|index| store.canonical(&context(index)).unwrap());
        persist(&paths[0].join("upload.json"), &receipt(1, "b", false)).unwrap();
        persist(&paths[1].join("upload.json"), &receipt(2, "c", true)).unwrap();
        for (index, disposed) in [(3, false), (4, true)] {
            persist(
                &paths[index - 1].join("prepare.json"),
                &json!({"context":context(index),"disposed":disposed}),
            )
            .unwrap();
        }
        let roots = [temp.path().to_path_buf()];
        let keep = held(&roots).unwrap().unwrap();
        assert_eq!(keep.pending_hashes, ["b".to_string()].into());
        assert_eq!(
            keep.pending_sessions,
            ["session-1".to_string(), "session-3".to_string()].into()
        );
        // The server has a completed upload, so it isn't given up however old it is.
        assert!(given_up(&paths[0], u64::MAX));
        let mut completed = receipt(1, "b", false);
        completed["serverCompleted"] = true.into();
        persist(&paths[0].join("upload.json"), &completed).unwrap();
        assert!(!given_up(&paths[0], u64::MAX));
        persist(&temp.path().join("upload.json"), &receipt(5, "d", false)).unwrap();
        assert!(held(&roots).unwrap().is_none());
    }
    #[test]
    fn discarded_preparations_do_not_block_a_new_upload() {
        let temp = tempfile::tempdir().unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        for i in 0..80 {
            let owner = format!("account-{i}");
            let path = store.manual(&owner, "player-a", true).unwrap();
            persist(
                &path.join("prepare.json"),
                &json!({"owner":owner,"player":"player-a","context":null,"disposed":true}),
            )
            .unwrap();
        }
        let store = Receipts::open(temp.path()).unwrap();
        store.manual("extra-owner", "player-a", true).unwrap();
        assert_eq!(store.paths().unwrap().len(), 81);
    }
    #[test]
    fn locally_reconciled_without_server_completion_is_rejected_and_preserved() {
        let temp = tempfile::tempdir().unwrap();
        let receipt = json!({"schemaVersion":1,"context":context(0),"external":null,"tickets":[],"sha256":"a".repeat(64),"bytes":1,"uploadId":null,"artifactId":null,"parts":[],"serverCompleted":false,"localReconciled":true});
        persist(&temp.path().join("upload.json"), &receipt).unwrap();
        assert!(matches!(read_bundle(temp.path()),Err(e) if e.code=="upload_recovery_required"));
        assert!(temp.path().join("upload.json").exists());
    }
    #[test]
    fn stale_legacy_marker_never_replaces_a_different_retained_receipt_or_zip() {
        let temp = tempfile::tempdir().unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        let path = store.canonical(&context(1)).unwrap();
        let id = path.file_name().unwrap().to_str().unwrap();
        let old = json!({"schemaVersion":1,"context":context(1),"external":null,"tickets":[],"sha256":"a".repeat(64),"bytes":3,"uploadId":"upload-original","artifactId":null,"parts":[],"serverCompleted":false,"localReconciled":false});
        let mut replacement = old.clone();
        replacement["context"] = json!(context(2));
        replacement["uploadId"] = json!("upload-replacement");
        replacement["sha256"] = json!("b".repeat(64));
        persist(&path.join("upload.json"), &old).unwrap();
        fs::write(path.join("bundle.zip"), b"old").unwrap();
        persist(&temp.path().join("legacy-migration.json"), &id).unwrap();
        persist(&temp.path().join("upload.json"), &replacement).unwrap();
        fs::write(temp.path().join("bundle.zip"), b"new").unwrap();
        assert_eq!(
            store.import_legacy().unwrap_err().code,
            "upload_recovery_required"
        );
        assert_eq!(fs::read(path.join("bundle.zip")).unwrap(), b"old");
        assert_eq!(
            super::super::model::load::<serde_json::Value>(&path.join("upload.json"), 1024 * 1024)
                .unwrap(),
            old
        );
        assert_eq!(fs::read(temp.path().join("bundle.zip")).unwrap(), b"new");
        assert!(temp.path().join("upload.json").exists());
    }

    fn kept_zip_residue(root: &Path, length: u64) -> PathBuf {
        let file = tempfile::NamedTempFile::new_in(root).unwrap();
        file.as_file().set_len(length).unwrap();
        file.as_file().sync_all().unwrap();
        let (file, path) = file.keep().unwrap();
        drop(file);
        path
    }

    #[test]
    fn four_interrupted_preparations_reserve_capacity_before_any_zip_is_published() {
        for residue in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let store = Receipts::open(temp.path()).unwrap();
            for i in 0..MAX_RETAINED {
                let path = store.canonical(&context(i)).unwrap();
                if residue {
                    kept_zip_residue(&path, 17);
                    let (_, file) = ZipStage::create(&path).unwrap();
                    file.set_len(23).unwrap();
                    file.sync_all().unwrap();
                    drop(file); // Fixed stage also survives without RAII deletion.
                    kept_zip_residue(&path, 19);
                }
            }
            let store = Receipts::open(temp.path()).unwrap();
            assert_eq!(store.paths().unwrap().len(), MAX_RETAINED);
            assert_eq!(
                store.canonical(&context(10)).unwrap_err().code,
                "upload_storage_full"
            );
            // The selected reservation is counted exactly once, not as a fifth ZIP.
            let path = store.canonical(&context(0)).unwrap();
            store.discard_local(&path, Some(&context(0))).unwrap();
            assert!(!path.exists());
            let store = Receipts::open(temp.path()).unwrap();
            assert_eq!(store.paths().unwrap().len(), MAX_RETAINED - 1);
            assert_eq!(
                store.canonical_automatic(&context(0)).unwrap_err().code,
                "upload_paused"
            );
            store.canonical(&context(10)).unwrap();
            assert_eq!(
                Receipts::open(temp.path()).unwrap().paths().unwrap().len(),
                MAX_RETAINED
            );
        }
    }

    #[test]
    fn actual_staging_bytes_are_summed_even_when_they_share_one_operation() {
        let temp = tempfile::tempdir().unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        let path = store.canonical(&context(0)).unwrap();
        // Sparse fixtures exercise accounting without allocating or reading ZIP bodies.
        for _ in 0..3 {
            kept_zip_residue(&path, ZIP_LIMIT);
        }
        store.canonical(&context(1)).unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        assert_eq!(
            store.canonical(&context(2)).unwrap_err().code,
            "upload_storage_full"
        );
        store.ensure_capacity(&path).unwrap();
        store.discard_local(&path, None).unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        store.canonical(&context(2)).unwrap();
    }

    #[test]
    fn completed_metadata_without_payload_has_no_zip_reservation() {
        let temp = tempfile::tempdir().unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        for i in 0..8 {
            let path = store.canonical(&context(i)).unwrap();
            let receipt = json!({"schemaVersion":1,"context":context(i),"external":null,"tickets":[],"sha256":"a".repeat(64),"bytes":1,"uploadId":format!("upload-{i}"),"artifactId":"artifact-a","parts":[],"serverCompleted":true,"localReconciled":true});
            persist(&path.join("upload.json"), &receipt).unwrap();
        }
        let store = Receipts::open(temp.path()).unwrap();
        for i in 10..14 {
            store.canonical(&context(i)).unwrap();
        }
        assert_eq!(
            store.canonical(&context(14)).unwrap_err().code,
            "upload_storage_full"
        );
    }

    #[test]
    fn invalid_stage_or_unknown_attachment_is_preserved_before_disposal_rename() {
        for kind in ["unknown", "directory", "oversized", "count"] {
            let temp = tempfile::tempdir().unwrap();
            let store = Receipts::open(temp.path()).unwrap();
            let path = store.canonical(&context(0)).unwrap();
            let prepare = fs::read(path.join("prepare.json")).unwrap();
            let extra = match kind {
                "directory" => {
                    let p = path.join(ZIP_STAGE);
                    fs::create_dir(&p).unwrap();
                    p
                }
                "oversized" => {
                    let p = path.join(ZIP_STAGE);
                    fs::File::create(&p)
                        .unwrap()
                        .set_len(ZIP_LIMIT + 1)
                        .unwrap();
                    p
                }
                "count" => {
                    for _ in 0..MAX_LEGACY_STAGES {
                        kept_zip_residue(&path, 0);
                    }
                    kept_zip_residue(&path, 0)
                }
                _ => {
                    let p = path.join(".tmp1234567");
                    fs::write(&p, b"unknown ticket attachment").unwrap();
                    p
                }
            };
            assert_eq!(
                store.discard_local(&path, None).unwrap_err().code,
                "upload_recovery_required",
                "{kind}"
            );
            assert!(extra.exists());
            assert_eq!(fs::read(path.join("prepare.json")).unwrap(), prepare);
            assert!(!temp
                .path()
                .join(format!(
                    "removed-{}",
                    path.file_name().unwrap().to_str().unwrap()
                ))
                .exists());
            let store = Receipts::open(temp.path()).unwrap();
            assert_eq!(store.paths().unwrap().len(), 1);
            assert_eq!(
                store.ensure_capacity(Path::new("")).unwrap_err().code,
                "upload_recovery_required"
            );
        }
    }

    #[test]
    fn authorized_removed_directory_with_crash_residue_finishes_cleanup_on_open() {
        let temp = tempfile::tempdir().unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        let path = store.canonical(&context(0)).unwrap();
        kept_zip_residue(&path, 7);
        fs::write(path.join(ZIP_STAGE), b"partial ZIP").unwrap();
        let removed = temp.path().join(format!(
            "removed-{}",
            path.file_name().unwrap().to_str().unwrap()
        ));
        fs::rename(path, &removed).unwrap();
        assert!(Receipts::open(temp.path())
            .unwrap()
            .paths()
            .unwrap()
            .is_empty());
        assert!(!removed.exists());
        Receipts::open(temp.path()).unwrap();
    }

    #[test]
    fn zip_stage_retries_reuse_one_slot_and_publication_never_clobbers() {
        use std::io::Write;
        let temp = tempfile::tempdir().unwrap();
        let store = Receipts::open(temp.path()).unwrap();
        let path = store.canonical(&context(0)).unwrap();
        let residue = kept_zip_residue(&path, 17);
        for _ in 0..5 {
            let (_, mut file) = ZipStage::create(&path).unwrap();
            file.write_all(b"partial").unwrap();
            file.sync_all().unwrap();
            drop(file);
        }
        assert!(!residue.exists());
        assert_eq!(
            operation_files(&path)
                .unwrap()
                .iter()
                .filter(|f| f.staging)
                .count(),
            1
        );
        let (stage, mut file) = ZipStage::create(&path).unwrap();
        file.write_all(b"new ZIP").unwrap();
        file.sync_all().unwrap();
        drop(file);
        fs::write(path.join("bundle.zip"), b"original ZIP").unwrap();
        assert!(stage.publish(&path).is_err());
        assert_eq!(fs::read(path.join("bundle.zip")).unwrap(), b"original ZIP");
        assert_eq!(fs::read(path.join(ZIP_STAGE)).unwrap(), b"new ZIP");
        assert!(ZipStage::create(&path).is_err());
        store.discard_local(&path, None).unwrap();
        assert!(Receipts::open(temp.path())
            .unwrap()
            .paths()
            .unwrap()
            .is_empty());
    }
}
