//! One lock and one recoverable transaction per canonical game directory.
//! Never loads a game DLL. Side-by-side proxies and legacy replacement migration share one
//! durable transaction. Removal leaves Steam originals, configuration and launch options, and
//! deletes the team ping media that the startup proxy writes at game launch.
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::release::{self, MAX_DLL_SIZE, MAX_MANIFEST_SIZE};
use fs2::FileExt;
use serde::{Deserialize, Serialize};

pub struct Target {
    pub name: &'static str,
    pub dest: &'static str,
    marker: &'static [u8],
}
pub const TARGETS: [Target; 2] = [
    Target {
        name: "BGD_GameCore_XP2.dll",
        dest: "DLC/Expansion2/Binaries/Win64",
        marker: b"RolloverProxyStatus",
    },
    Target {
        name: "winmm.dll",
        dest: "Base/Binaries/Win64Steam",
        marker: b"StartupProxyStatus",
    },
];
/// Team ping media, written by winmm.dll at game launch (startup_proxy/src/medias.rs), never by
/// the installer. Removal deletes our files when the `.modinfo` is ours; player files stay.
const PING_MEDIA_DIR: &str = "DLC/BGEPings";
const PING_MEDIA_ID: &[u8] = b"863cf39b-8e3e-4dd9-aab1-1b4d4a66dabd";
const PING_MEDIA: [&str; 13] = [
    "BGEPings.modinfo",
    "Art/TPAssist.dds", "Art/TPComing.dds", "Art/TPDanger.dds", "Art/TPDenied.dds", "Art/TPFocus.dds",
    "Art/TPLook.dds", "Art/TPMissing.dds", "Art/TPRipple.dds", "Art/TPWheel.dds",
    "Platforms/Windows/Audio/TeamPingsAudio.bnk", "Platforms/Windows/Audio/TeamPingsAudio.xml",
    "Platforms/Windows/Audio/TeamPingsBanks.ini",
];
const META: &str = ".bettergamedlls";
const SCHEMA: u32 = 2;
const FILE_COUNT: usize = 7;
const WRITE_ORDER: [usize; FILE_COUNT] = [5, 6, 1, 3, 0, 2, 4];

#[derive(Debug)]
pub enum Error {
    Busy,
    GameRunning,
    ProcessCheck,
    Io(std::io::Error),
    Invalid(String),
    Conflict(String),
    RecoveryRequired(String),
}
impl Error {
    pub fn permission_denied(&self) -> bool {
        matches!(self, Self::Io(e) if e.kind() == std::io::ErrorKind::PermissionDenied)
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy => write!(
                f,
                "Another installer is changing this game folder. Close it and try again."
            ),
            Self::GameRunning => write!(f, "Close Civilization VI before changing its DLLs."),
            Self::ProcessCheck => write!(f, "Could not check whether Civilization VI is closed."),
            Self::Io(e) => write!(f, "Could not access the installation files: {e}"),
            Self::Invalid(s) | Self::Conflict(s) => f.write_str(s),
            Self::RecoveryRequired(s) => {
                write!(f, "An interrupted DLL operation needs recovery: {s}")
            }
        }
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}
type Result<T> = std::result::Result<T, Error>;

/// Side-by-side installs never replace Steam originals. PreserveUnverified additionally permits
/// explicit adoption of recognized unrecorded BGE proxies and unauthenticated legacy backups.
/// Automatic update/repair must use RecordedOnly.
#[derive(Clone, Copy, Debug)]
pub enum OriginalPolicy {
    RecordedOnly,
    PreserveUnverified,
    Automatic,
    VerifiedPair([[u8; 64]; 2]),
    ReplaceCustom,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct OwnedFile {
    pub original_sha256: String,
    pub installed_sha256: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Ownership {
    pub schema: u32,
    pub release: String,
    /// Order is TARGETS order. No path from this record is ever followed.
    pub files: [OwnedFile; 2],
    /// Preservation records identity, not authenticity. No vanilla hashes are shipped today.
    pub originals_verified: bool,
}

#[derive(Debug)]
pub struct Inspection {
    pub ownership: Option<Ownership>,
    pub recovery_pending: bool,
    pub files: [FileState; 2],
}
#[derive(Debug, PartialEq, Eq)]
pub enum FileState {
    Missing,
    Unmanaged,
    Installed,
    RecordedOriginal,
    Changed,
}

/// Read-only; an interrupted transaction must be recovered before inspecting ownership.
pub fn inspect(game: &Path) -> Result<Inspection> {
    let root = fs::canonicalize(game)?;
    validate_layout(&root)?;
    let meta = root.join(META);
    let pending = meta.join("transaction").exists();
    if pending {
        return Ok(Inspection {
            ownership: None,
            recovery_pending: true,
            files: [FileState::Changed, FileState::Changed],
        });
    }
    let ownership = read_ownership(&meta.join("ownership.json"))?;
    let paths = target_paths(&root);
    let mut legacy = ownership.as_ref().is_some_and(|o| o.schema == 1);
    for i in 0..2 {
        legacy |= regular_file_exists(&paths[i * 2 + 1])?
            || file_is_proxy(&paths[5 + i])?;
    }
    let files = std::array::from_fn(|i| match (stamp_optional(&paths[i * 2], MAX_DLL_SIZE), ownership.as_ref()) {
        (Ok(_), _) if legacy => FileState::RecordedOriginal,
        (Ok(None), _) => FileState::Missing,
        (Ok(Some(data)), Some(o)) if o.schema == SCHEMA && data.sha256 == o.files[i].installed_sha256 => FileState::Installed,
        (Ok(Some(_)), Some(o)) if o.schema == SCHEMA => FileState::Changed,
        (Ok(Some(_)), _) => match read_optional(&paths[i * 2], MAX_DLL_SIZE) {
            Ok(Some(bytes)) if bytes.windows(TARGETS[i].marker.len()).any(|w| w == TARGETS[i].marker) => FileState::Installed,
            _ => FileState::Unmanaged,
        },
        _ => FileState::Changed,
    });
    Ok(Inspection {
        ownership,
        recovery_pending: false,
        files,
    })
}

/// Verify the signed pair before any game-directory write; stage it in the transaction before
/// replacing either DLL. Returns the recorded release. Does not elevate or launch the game.
pub fn install(game: &Path, package: &Path, policy: OriginalPolicy) -> Result<Ownership> {
    install_if(game, package, policy, || true)
}

pub fn install_if(game: &Path, package: &Path, policy: OriginalPolicy, allowed: impl FnOnce() -> bool) -> Result<Ownership> {
    let m = release::verify_manifest(package).map_err(Error::Invalid)?;
    let mut pair: [Bytes; 2] = std::array::from_fn(|_| Arc::from([]));
    for (i, t) in TARGETS.iter().enumerate() {
        let f = m.files.iter().find(|f| f.name == t.name).unwrap();
        let bytes = release::read_bounded(&package.join(t.name), f.size).map_err(Error::Invalid)?;
        // Hash exactly the bytes being staged, not a path checked earlier (TOCTOU).
        if bytes.len() as u64 != f.size || release::digest(&bytes) != f.sha256 {
            return Err(Error::Invalid(
                "The downloaded DLLs changed. Download the release again.".into(),
            ));
        }
        pair[i] = bytes.into();
    }
    if !allowed() { return Err(Error::Busy); }
    let mut guard = process_closed;
    let locked = Locked::open(game, &mut guard)?;
    install_locked(&locked, pair, &m.version, policy, &mut guard, &mut |_| {
        Ok(())
    })
}

/// Restore only recorded originals. Unknown/changed files and damaged backups are left alone.
pub fn remove(game: &Path) -> Result<()> {
    let mut guard = process_closed;
    let locked = Locked::open(game, &mut guard)?;
    remove_locked(&locked, &mut guard, &mut |_| Ok(()))
}

/// Roll back an interrupted operation, or finish cleanup of a committed one. No network needed.
/// Idempotent; refuses to overwrite a file changed by someone else after interruption.
pub fn recover(game: &Path) -> Result<()> {
    let mut guard = process_closed;
    let locked = Locked::open(game, &mut guard)?;
    recover_locked(&locked, &mut guard)
}

struct Locked {
    root: PathBuf,
    _lock: File,
}
impl Locked {
    fn open(game: &Path, guard: &mut impl FnMut() -> Result<()>) -> Result<Self> {
        guard()?;
        let root = fs::canonicalize(game)?;
        validate_layout(&root)?;
        let meta = root.join(META);
        match fs::create_dir(&meta) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
        safe_path(&root, &meta)?;
        let path = meta.join("lock");
        safe_path(&root, &path)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        lock.try_lock_exclusive().map_err(|e| {
            if e.kind() == std::io::ErrorKind::WouldBlock
                || e.raw_os_error() == fs2::lock_contended_error().raw_os_error()
            {
                Error::Busy
            } else {
                Error::Io(e)
            }
        })?;
        guard()?;
        validate_layout(&root)?;
        Ok(Self { root, _lock: lock })
    }
    fn meta(&self) -> PathBuf {
        self.root.join(META)
    }
    fn tx(&self) -> PathBuf {
        self.meta().join("transaction")
    }
}

fn install_locked(
    l: &Locked,
    pair: [Bytes; 2],
    version: &str,
    policy: OriginalPolicy,
    guard: &mut impl FnMut() -> Result<()>,
    fault: &mut impl FnMut(usize) -> Result<()>,
) -> Result<Ownership> {
    ensure_no_transaction(l)?;
    let paths = target_paths(&l.root);
    let before = snapshot(&paths)?;
    let prior = read_ownership(&paths[4])?;
    let mut after = before.clone();
    migrate_legacy(&before, &mut after, prior.as_ref(), policy)?;
    let mut owned = Vec::new();
    for (i, proxy) in pair.into_iter().enumerate() {
        let current = before[i * 2].as_ref();
        let current_hash = current.map(|b| release::digest(b));
        let verified = if let OriginalPolicy::VerifiedPair(hashes) = policy {
            if prior.is_some() || current_hash.as_ref().is_none_or(|h| h.as_bytes() != hashes[i]) {
                return Err(Error::Conflict("The verified BGE pair changed.".into()));
            }
            true
        } else { false };
        if matches!(policy, OriginalPolicy::Automatic)
            && (current.is_none() || !prior.as_ref().is_some_and(|o| o.schema == SCHEMA)) {
            return Err(Error::Conflict("The managed installation changed.".into()));
        }
        let replacing = matches!(policy, OriginalPolicy::ReplaceCustom) && current.is_some_and(|b|
            b.windows(TARGETS[i].marker.len()).any(|w| w == TARGETS[i].marker)
                && b.windows(b"BetterGameDLLs".len()).any(|w| w == b"BetterGameDLLs"));

        if let Some(prior) = prior.as_ref().filter(|o| o.schema == SCHEMA) {
            let p = &prior.files[i];
            if current_hash
                .as_ref()
                .is_some_and(|hash| hash != &p.installed_sha256 && !replacing)
            {
                return Err(Error::Conflict("A game DLL changed outside this installer. Keep these files and verify the game files in Steam before reinstalling.".into()));
            }
        } else if let Some(current) = current {
            if !current.windows(TARGETS[i].marker.len()).any(|w| w == TARGETS[i].marker)
                || (!verified && !replacing && !matches!(policy, OriginalPolicy::PreserveUnverified)) {
                return Err(Error::Conflict("An unrecorded or foreign side-by-side DLL exists. Open the installer to adopt a recognized BGE proxy; foreign DLLs are never overwritten.".into()));
            }
        }
        owned.push(OwnedFile {
            // Evidence only in schema 2: Steam may update this original independently.
            original_sha256: release::digest(after[5 + i].as_ref().unwrap()),
            installed_sha256: release::digest(&proxy),
        });
        after[i * 2] = Some(proxy);
    }
    let ownership = Ownership {
        schema: SCHEMA,
        release: version.into(),
        files: owned.try_into().unwrap(),
        originals_verified: false,
    };
    after[4] = Some(serde_json::to_vec(&ownership).unwrap().into());
    transact(l, before, after, guard, fault)?;
    Ok(ownership)
}

fn remove_locked(
    l: &Locked,
    guard: &mut impl FnMut() -> Result<()>,
    fault: &mut impl FnMut(usize) -> Result<()>,
) -> Result<()> {
    ensure_no_transaction(l)?;
    let paths = target_paths(&l.root);
    let Some(ownership) = read_ownership(&paths[4])? else {
        return Err(Error::Conflict(
            "No installation ownership record was found. Unrecorded files will not be removed."
                .into(),
        ));
    };
    let before = snapshot(&paths)?;
    let mut after = before.clone();
    migrate_legacy(&before, &mut after, Some(&ownership), OriginalPolicy::RecordedOnly)?;
    if ownership.schema == 2 {
        for i in 0..2 {
            let owned = &ownership.files[i];
            let current = before[i * 2].as_ref().map(|b| release::digest(b));
            if current.as_ref().is_some_and(|hash| hash != &owned.installed_sha256) {
                return Err(Error::Conflict("A BGE DLL changed outside this installer. It will not be removed.".into()));
            }
            after[i * 2] = None;
        }
    }
    after[4] = None;
    // Before the DLLs: a failed removal is retried with its record, and a rolled-back one gets its
    // media back from winmm.dll at the next game launch.
    guard()?;
    remove_ping_media(&l.root)?;
    transact(l, before, after, guard, fault)
}

/// Our ping media files, then their emptied folders. A player's files and folders stay.
fn remove_ping_media(root: &Path) -> Result<()> {
    let dir = root.join(PING_MEDIA_DIR);
    let modinfo = dir.join(PING_MEDIA[0]);
    safe_path(root, &modinfo)?;
    if !regular_file_exists(&modinfo)? {
        return Ok(());
    }
    let bytes = release::read_bounded(&modinfo, MAX_MANIFEST_SIZE).map_err(Error::Invalid)?;
    if !bytes.windows(PING_MEDIA_ID.len()).any(|w| w == PING_MEDIA_ID) {
        return Ok(());
    }
    // The .modinfo first: the game no longer sees the mod even if a later file fails.
    for relative in PING_MEDIA {
        let path = dir.join(relative);
        safe_path(root, &path)?;
        if regular_file_exists(&path)? {
            fs::remove_file(&path)?;
        }
    }
    for sub in ["Platforms/Windows/Audio", "Platforms/Windows", "Platforms", "Art", ""] {
        let _ = fs::remove_dir(dir.join(sub));
    }
    Ok(())
}

fn is_proxy(bytes: &[u8]) -> bool {
    TARGETS.iter().any(|t| bytes.windows(t.marker.len()).any(|w| w == t.marker))
}

fn file_is_proxy(path: &Path) -> Result<bool> {
    use std::io::Read;
    if !regular_file_exists(path)? { return Ok(false); }
    let mut file = File::open(path)?;
    let overlap = TARGETS.iter().map(|t| t.marker.len()).max().unwrap() - 1;
    let mut buffer = vec![0; 64 * 1024 + overlap];
    let (mut kept, mut total) = (0, 0u64);
    loop {
        let count = file.read(&mut buffer[kept..])?;
        if count == 0 { return Ok(false); }
        total += count as u64;
        if total > MAX_DLL_SIZE { return Err(Error::Invalid("A game DLL exceeds the supported size.".into())); }
        let end = kept + count;
        if is_proxy(&buffer[..end]) { return Ok(true); }
        kept = overlap.min(end);
        buffer.copy_within(end - kept..end, 0);
    }
}

/// Plan both legacy restores before any write. A marker identifies a proxy, never authenticates
/// a backup. Recorded replacements require their exact recorded backup; unrecorded ones need consent.
fn migrate_legacy(before: &Snapshot, after: &mut Snapshot, prior: Option<&Ownership>, policy: OriginalPolicy) -> Result<()> {
    for i in 0..2 {
        let original = &before[5 + i];
        let backup = &before[i * 2 + 1];
        let recorded = prior.filter(|o| o.schema == 1).map(|o| &o.files[i]);
        let proxy = original.as_ref().is_some_and(|b| is_proxy(b));
        if proxy || original.is_none() {
            let backup = backup.as_ref().filter(|b| !is_proxy(b)).ok_or_else(|| Error::Conflict(
                "A legacy proxy has no usable original backup. Verify the game files in Steam before continuing.".into()))?;
            if let Some(owned) = recorded {
                if release::digest(backup) != owned.original_sha256
                    || original.as_ref().is_some_and(|b| release::digest(b) != owned.installed_sha256) {
                    return Err(Error::Conflict("A recorded legacy DLL or backup changed. Preserve these files before repairing the game.".into()));
                }
            } else if !matches!(policy, OriginalPolicy::PreserveUnverified) {
                return Err(Error::Conflict("Legacy migration needs confirmation of its unverified original backups. Open the installer to continue.".into()));
            }
            after[5 + i] = Some(backup.clone());
        } else if let Some(backup) = backup {
            // Steam's current original wins. Delete only a known backup, or one explicitly adopted.
            if is_proxy(backup) || recorded.is_some_and(|o| release::digest(backup) != o.original_sha256)
                || (recorded.is_none() && !matches!(policy, OriginalPolicy::PreserveUnverified)) {
                return Err(Error::Conflict("An unverified legacy backup remains. Preserve it before continuing, or confirm migration in the installer.".into()));
            }
        }
        after[i * 2 + 1] = None;
    }
    Ok(())
}

// The immutable before/after snapshots and staged pair share contents, never deep-copy them.
type Bytes = Arc<[u8]>;
type Snapshot = [Option<Bytes>; FILE_COUNT];
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    schema: u32,
    before: Vec<Option<Stamp>>,
    after: Vec<Option<Stamp>>,
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Stamp {
    size: u64,
    sha256: String,
}
fn stamp(bytes: &Option<Bytes>) -> Option<Stamp> {
    bytes.as_ref().map(|b| Stamp {
        size: b.len() as u64,
        sha256: release::digest(b),
    })
}

fn transact(
    l: &Locked,
    before: Snapshot,
    after: Snapshot,
    guard: &mut impl FnMut() -> Result<()>,
    fault: &mut impl FnMut(usize) -> Result<()>,
) -> Result<()> {
    let tx = l.tx();
    guard()?;
    for path in target_paths(&l.root) {
        let temp = path.with_extension("bgd-write");
        safe_path(&l.root, &temp)?;
        if temp.exists() {
            return Err(Error::Conflict("An unexpected installer temporary file exists. Preserve it separately before continuing.".into()));
        }
    }
    fs::create_dir(&tx)?;
    // Immutable snapshots are durable before ready.json authorizes any target changes.
    for (side, files) in [("before", &before), ("after", &after)] {
        for (i, bytes) in files.iter().enumerate() {
            if let Some(bytes) = bytes {
                durable_new(&tx.join(format!("{side}-{i}")), bytes)?;
            }
        }
    }
    let journal = Journal {
        schema: SCHEMA,
        before: before.iter().map(stamp).collect(),
        after: after.iter().map(stamp).collect(),
    };
    marker(&tx, "ready.json", &serde_json::to_vec(&journal).unwrap())?;
    let paths = target_paths(&l.root);
    // Backups first; metadata last. Recovery covers all five files, not just the proxy pair.
    let result = (|| {
        for (step, i) in WRITE_ORDER.into_iter().enumerate() {
            fault(step)?;
            check_current(&paths[i], &journal.before[i], &journal.after[i])?;
            if journal.before[i] != journal.after[i] { replace(l, &paths[i], &after[i], guard)?; }
        }
        fault(FILE_COUNT)?;
        marker(&tx, "committed", b"1")?;
        Ok(())
    })();
    if let Err(e) = result {
        // Recovery reloads and verifies the durable journal. Release the live operation's buffers
        // first so automatic rollback does not retain a second full set of originals in memory.
        drop(before);
        drop(after);
        return match recover_locked(l, guard) {
            Ok(()) => Err(e),
            Err(recovery) => Err(Error::RecoveryRequired(format!("{e}; {recovery}"))),
        };
    }
    // A cleanup failure is recoverable, not grounds for undoing a committed transaction.
    cleanup(l).map_err(|e| Error::RecoveryRequired(e.to_string()))
}

fn recover_locked(l: &Locked, guard: &mut impl FnMut() -> Result<()>) -> Result<()> {
    let tx = l.tx();
    safe_path(&l.root, &tx)?;
    if !tx.exists() {
        return Ok(());
    }
    validate_tx(l)?;
    if !tx.join("ready.json").exists() {
        return cleanup(l);
    }
    if tx.join("committed").exists() {
        if release::read_bounded(&tx.join("committed"), 1).map_err(Error::RecoveryRequired)? != b"1"
        {
            return Err(Error::RecoveryRequired(
                "Invalid transaction commit marker.".into(),
            ));
        }
        return cleanup(l);
    }
    let bytes =
        release::read_bounded(&tx.join("ready.json"), MAX_MANIFEST_SIZE).map_err(Error::Invalid)?;
    let journal: Journal = serde_json::from_slice(&bytes).map_err(|_| {
        Error::RecoveryRequired(
            "The recovery record is unreadable. Preserve the installation files.".into(),
        )
    })?;
    let legacy = journal.schema == 1;
    let count = if legacy { 5 } else { FILE_COUNT };
    if (!legacy && journal.schema != SCHEMA) || journal.before.len() != count || journal.after.len() != count {
        return Err(Error::RecoveryRequired("Unknown recovery format.".into()));
    }
    let all_paths = target_paths(&l.root);
    // Schema 1 journals name the old replacement paths, not today's side-by-side paths.
    let paths: Vec<_> = if legacy { [5, 1, 6, 3, 4].map(|i| all_paths[i].clone()).to_vec() } else { all_paths.to_vec() };
    let mut before = vec![None; count];
    // Validate every snapshot and current file before changing any one of them.
    for i in 0..count {
        for (side, stamps) in [("before", &journal.before), ("after", &journal.after)] {
            if let Some(s) = &stamps[i] {
                let limit = if i == 4 {
                    MAX_MANIFEST_SIZE
                } else {
                    MAX_DLL_SIZE
                };
                if s.size > limit || !release::valid_hash(&s.sha256) {
                    return Err(Error::RecoveryRequired(
                        "Invalid recovery file size or hash.".into(),
                    ));
                }
                let path = tx.join(format!("{side}-{i}"));
                let actual = if side == "before" {
                    let data: Bytes = release::read_bounded(&path, limit)
                        .map_err(Error::RecoveryRequired)?
                        .into();
                    let actual = Stamp {
                        size: data.len() as u64,
                        sha256: release::digest(&data),
                    };
                    before[i] = Some(data);
                    actual
                } else {
                    let (size, sha256) =
                        release::fingerprint(&path, limit).map_err(Error::RecoveryRequired)?;
                    Stamp { size, sha256 }
                };
                if &actual != s {
                    return Err(Error::RecoveryRequired(
                        "A recovery snapshot changed. Preserve the installation files.".into(),
                    ));
                }
            }
        }
        check_current(&paths[i], &journal.before[i], &journal.after[i])?;
    }
    let order = if legacy { vec![4, 2, 0, 3, 1] } else { WRITE_ORDER.into_iter().rev().collect() };
    for i in order {
        check_current(&paths[i], &journal.before[i], &journal.after[i])?;
        if journal.before[i] != journal.after[i] { replace(l, &paths[i], &before[i], guard)?; }
    }
    cleanup(l)
}

fn check_current(path: &Path, before: &Option<Stamp>, after: &Option<Stamp>) -> Result<()> {
    let current = stamp_optional(
        path,
        if path.file_name().is_some_and(|s| s == "ownership.json") {
            MAX_MANIFEST_SIZE
        } else {
            MAX_DLL_SIZE
        },
    )?;
    if &current != before && &current != after {
        return Err(Error::RecoveryRequired(format!(
            "{} changed outside this operation; it will not be overwritten.",
            path.display()
        )));
    }
    Ok(())
}

fn target_paths(root: &Path) -> [PathBuf; FILE_COUNT] {
    std::array::from_fn(|i| {
        if i == 4 {
            root.join(META).join("ownership.json")
        } else if i == 5 {
            root.join(TARGETS[0].dest).join("GameCore_XP2_FinalRelease.dll")
        } else if i == 6 {
            root.join(TARGETS[1].dest).join("DatabaseDLL_FinalRelease.dll")
        } else {
            let t = &TARGETS[i / 2];
            root.join(t.dest).join(if i % 2 == 0 {
                t.name
            } else {
                ["GameCore_XP2_FinalRelease_orig.dll", "DatabaseDLL_FinalRelease_orig.dll"][i / 2]
            })
        }
    })
}
fn snapshot(paths: &[PathBuf; FILE_COUNT]) -> Result<Snapshot> {
    let mut files = std::array::from_fn(|_| None);
    for i in 0..FILE_COUNT {
        files[i] = read_optional(
            &paths[i],
            if i == 4 {
                MAX_MANIFEST_SIZE
            } else {
                MAX_DLL_SIZE
            },
        )?;
    }
    Ok(files)
}
fn regular_file_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
        Ok(m) if !m.is_file() || is_link(&m) => Err(Error::Invalid(
            "Expected a regular installation file, not a link.".into(),
        )),
        Ok(_) => Ok(true),
    }
}
fn read_optional(path: &Path, limit: u64) -> Result<Option<Bytes>> {
    if !regular_file_exists(path)? {
        return Ok(None);
    }
    release::read_bounded(path, limit)
        .map(|bytes| Some(bytes.into()))
        .map_err(Error::Invalid)
}
fn stamp_optional(path: &Path, limit: u64) -> Result<Option<Stamp>> {
    if !regular_file_exists(path)? {
        return Ok(None);
    }
    let (size, sha256) = release::fingerprint(path, limit).map_err(Error::Invalid)?;
    Ok(Some(Stamp { size, sha256 }))
}
fn read_ownership(path: &Path) -> Result<Option<Ownership>> {
    let Some(bytes) = read_optional(path, MAX_MANIFEST_SIZE)? else {
        return Ok(None);
    };
    let o: Ownership = serde_json::from_slice(&bytes).map_err(|_| Error::Invalid("The installation ownership record is unreadable. Preserve the files before repairing the game.".into()))?;
    if ![1, SCHEMA].contains(&o.schema)
        || o.originals_verified
        || o.release.len() > 64
        || o.files.iter().any(|f| {
            !release::valid_hash(&f.original_sha256) || !release::valid_hash(&f.installed_sha256)
        })
    {
        return Err(Error::Invalid(
            "Unsupported installation ownership record.".into(),
        ));
    }
    Ok(Some(o))
}
fn ensure_no_transaction(l: &Locked) -> Result<()> {
    if l.tx().exists() {
        Err(Error::RecoveryRequired(
            "Call recover before installing or removing DLLs.".into(),
        ))
    } else {
        Ok(())
    }
}
fn durable_new(path: &Path, data: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(data)?;
    file.sync_all()?;
    Ok(())
}
fn marker(tx: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let temp = tx.join(format!("{name}.tmp"));
    durable_new(&temp, bytes)?;
    atomic_replace(&temp, &tx.join(name))
}
fn replace(
    l: &Locked,
    path: &Path,
    bytes: &Option<Bytes>,
    guard: &mut impl FnMut() -> Result<()>,
) -> Result<()> {
    guard()?;
    safe_path(&l.root, path)?;
    let temp = path.with_extension("bgd-write");
    safe_path(&l.root, &temp)?;
    if let Some(bytes) = bytes {
        // A stale temporary file is never trusted or followed.
        if temp.exists() {
            fs::remove_file(&temp)?;
        }
        durable_new(&temp, bytes)?;
        guard()?;
        safe_path(&l.root, path)?;
        atomic_replace(&temp, path)?;
    } else {
        if temp.exists() {
            fs::remove_file(temp)?;
        }
        match fs::remove_file(path) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
#[cfg(windows)]
fn atomic_replace(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    }
    let from: Vec<_> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<_> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0x1 | 0x8) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}
#[cfg(not(windows))]
fn atomic_replace(from: &Path, to: &Path) -> Result<()> {
    fs::rename(from, to)?;
    Ok(())
}

fn validate_layout(root: &Path) -> Result<()> {
    for path in target_paths(root) {
        safe_path(root, &path)?;
    }
    safe_path(root, &root.join(META).join("transaction"))?;
    let paths = target_paths(root);
    if !TARGETS.iter().all(|t| root.join(t.dest).is_dir())
        || !(paths[5].is_file() || paths[1].is_file() || paths[4].is_file() || root.join(META).join("transaction").is_dir()) {
        return Err(Error::Invalid(format!("{} is not a supported Civilization VI installation.", root.display())));
    }
    Ok(())
}
fn safe_path(root: &Path, path: &Path) -> Result<()> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| Error::Invalid("Installation path escaped the game directory.".into()))?;
    let mut parent = root.to_path_buf();
    for component in relative.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err(Error::Invalid("Invalid installation path.".into()));
        }
        parent.push(component);
        match fs::symlink_metadata(&parent) {
            Ok(m) if is_link(&m) => {
                return Err(Error::Invalid(
                    "Installation paths must not contain symbolic links or junctions.".into(),
                ))
            }
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
pub(crate) fn is_link(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        m.file_type().is_symlink()
    }
}
fn validate_tx(l: &Locked) -> Result<()> {
    for entry in fs::read_dir(l.tx())? {
        let path = entry?.path();
        safe_path(&l.root, &path)?;
        let name = path.file_name().unwrap().to_string_lossy();
        let known = ["ready.json", "committed", "ready.json.tmp", "committed.tmp"]
            .contains(&name.as_ref())
            || (0..FILE_COUNT).any(|i| name == format!("before-{i}") || name == format!("after-{i}"));
        if !known || !fs::symlink_metadata(path)?.is_file() {
            return Err(Error::RecoveryRequired(
                "Unexpected recovery files. Preserve them before continuing.".into(),
            ));
        }
    }
    Ok(())
}
fn cleanup(l: &Locked) -> Result<()> {
    validate_tx(l)?;
    // Removing ready first is safe only after rollback or commit; interruption then needs cleanup.
    let ready = l.tx().join("ready.json");
    if ready.exists() {
        fs::remove_file(ready)?;
    }
    for entry in fs::read_dir(l.tx())? {
        fs::remove_file(entry?.path())?;
    }
    fs::remove_dir(l.tx())?;
    Ok(())
}

/// Fail closed if native enumeration fails. Run at every write boundary, also after UAC.
pub fn process_closed() -> Result<()> {
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        #[repr(C)]
        struct Entry {
            size: u32,
            usage: u32,
            pid: u32,
            heap: usize,
            module: u32,
            threads: u32,
            parent: u32,
            priority: i32,
            flags: u32,
            exe: [u16; 260],
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> *mut c_void;
            fn Process32FirstW(snapshot: *mut c_void, entry: *mut Entry) -> i32;
            fn Process32NextW(snapshot: *mut c_void, entry: *mut Entry) -> i32;
            fn CloseHandle(handle: *mut c_void) -> i32;
        }
        let snapshot = unsafe { CreateToolhelp32Snapshot(2, 0) };
        if snapshot as isize == -1 {
            return Err(Error::ProcessCheck);
        }
        let mut entry: Entry = unsafe { std::mem::zeroed() };
        entry.size = std::mem::size_of::<Entry>() as u32;
        let mut found = false;
        let mut ok = unsafe { Process32FirstW(snapshot, &mut entry) };
        if ok == 0 {
            unsafe {
                CloseHandle(snapshot);
            }
            return Err(Error::ProcessCheck);
        }
        while ok != 0 {
            let end = entry
                .exe
                .iter()
                .position(|c| *c == 0)
                .unwrap_or(entry.exe.len());
            let name = String::from_utf16_lossy(&entry.exe[..end]).to_ascii_lowercase();
            found |= name.starts_with("civilizationvi") && name.ends_with(".exe");
            ok = unsafe { Process32NextW(snapshot, &mut entry) };
        }
        let error = std::io::Error::last_os_error().raw_os_error();
        unsafe {
            CloseHandle(snapshot);
        }
        if found {
            return Err(Error::GameRunning);
        }
        if error != Some(18) {
            return Err(Error::ProcessCheck);
        } // ERROR_NO_MORE_FILES
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err(Error::ProcessCheck)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::panic::{catch_unwind, AssertUnwindSafe};

    fn closed() -> Result<()> {
        Ok(())
    }
    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (i, t) in TARGETS.iter().enumerate() {
            fs::create_dir_all(dir.path().join(t.dest)).unwrap();
            fs::write(
                target_paths(dir.path())[5 + i].clone(),
                format!("synthetic original {i}"),
            )
            .unwrap();
        }
        fs::write(
            dir.path().join(TARGETS[0].dest).join("rollover_proxy.cfg"),
            b"player config",
        )
        .unwrap();
        dir
    }
    fn pair(version: u8) -> [Bytes; 2] {
        std::array::from_fn(|i| {
            let mut b = TARGETS[i].marker.to_vec();
            b.push(version);
            b.into()
        })
    }
    fn locked(dir: &tempfile::TempDir) -> Locked {
        Locked::open(dir.path(), &mut closed).unwrap()
    }
    fn install_test(l: &Locked, v: u8) -> Result<Ownership> {
        install_locked(
            l,
            pair(v),
            &format!("1.0.{v}"),
            OriginalPolicy::PreserveUnverified,
            &mut closed,
            &mut |_| Ok(()),
        )
    }
    fn assert_config(dir: &tempfile::TempDir) {
        assert_eq!(
            fs::read(dir.path().join(TARGETS[0].dest).join("rollover_proxy.cfg")).unwrap(),
            b"player config"
        );
    }
    fn fail_at(step: usize) -> impl FnMut(usize) -> Result<()> {
        move |s| {
            if s == step {
                Err(Error::Invalid("synthetic failure".into()))
            } else {
                Ok(())
            }
        }
    }
    fn interrupt(l: &Locked, step: usize, version: u8) {
        assert!(catch_unwind(AssertUnwindSafe(|| {
            install_locked(
                l,
                pair(version),
                "1.0.9",
                OriginalPolicy::PreserveUnverified,
                &mut closed,
                &mut |s| {
                    if s == step {
                        panic!("synthetic process interruption");
                    }
                    Ok(())
                },
            )
            .unwrap();
        }))
        .is_err());
    }

    #[test]
    fn install_update_remove_preserves_originals_and_config() {
        let dir = fixture();
        let l = locked(&dir);
        let before = snapshot(&target_paths(&l.root)).unwrap();
        let o = install_test(&l, 1).unwrap();
        assert!(!o.originals_verified);
        let installed = snapshot(&target_paths(&l.root)).unwrap();
        assert_eq!(installed[5], before[5]);
        assert_eq!(installed[6], before[6]);
        assert!(installed[1].is_none() && installed[3].is_none());
        let next = install_test(&l, 2).unwrap();
        assert_eq!(o.files[0].original_sha256, next.files[0].original_sha256);
        remove_locked(&l, &mut closed, &mut |_| Ok(())).unwrap();
        assert_eq!(snapshot(&target_paths(&l.root)).unwrap(), before);
        assert_config(&dir);
    }

    #[test]
    fn removal_deletes_ping_media_written_by_the_startup_proxy() {
        let write = |root: &Path, relative: &str, data: &[u8]| {
            let path = root.join(PING_MEDIA_DIR).join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, data).unwrap();
        };
        let dir = fixture();
        let l = locked(&dir);
        install_test(&l, 1).unwrap();
        for relative in PING_MEDIA {
            write(dir.path(), relative, b"media");
        }
        write(dir.path(), PING_MEDIA[0], b"<Mod id=\"863cf39b-8e3e-4dd9-aab1-1b4d4a66dabd\"/>");
        write(dir.path(), "Art/player.dds", b"player");
        remove_locked(&l, &mut closed, &mut |_| Ok(())).unwrap();
        let media = dir.path().join(PING_MEDIA_DIR);
        assert!(PING_MEDIA.iter().all(|r| !media.join(r).exists()));
        assert!(!media.join("Platforms").exists());
        assert_eq!(fs::read(media.join("Art/player.dds")).unwrap(), b"player");

        // Another mod using the same folder name is left alone.
        let dir = fixture();
        let l = locked(&dir);
        install_test(&l, 1).unwrap();
        write(dir.path(), PING_MEDIA[0], b"<Mod id=\"other\"/>");
        write(dir.path(), "Art/TPWheel.dds", b"other");
        remove_locked(&l, &mut closed, &mut |_| Ok(())).unwrap();
        assert!(dir.path().join(PING_MEDIA_DIR).join("Art/TPWheel.dds").exists());
    }

    #[test]
    fn every_install_update_and_remove_failure_rolls_back_all_files() {
        for step in 0..=FILE_COUNT {
            let dir = fixture();
            let l = locked(&dir);
            let paths = target_paths(&l.root);
            let before = snapshot(&paths).unwrap();
            assert!(install_locked(
                &l,
                pair(1),
                "1.0.1",
                OriginalPolicy::PreserveUnverified,
                &mut closed,
                &mut fail_at(step)
            )
            .is_err());
            assert_eq!(snapshot(&paths).unwrap(), before);
            install_test(&l, 1).unwrap();
            let installed = snapshot(&paths).unwrap();
            assert!(install_locked(
                &l,
                pair(2),
                "1.0.2",
                OriginalPolicy::RecordedOnly,
                &mut closed,
                &mut fail_at(step)
            )
            .is_err());
            assert_eq!(snapshot(&paths).unwrap(), installed);
            assert!(remove_locked(&l, &mut closed, &mut fail_at(step)).is_err());
            assert_eq!(snapshot(&paths).unwrap(), installed);
            assert!(!l.tx().exists());
            assert_config(&dir);
        }
    }

    #[test]
    fn interruption_releases_os_lock_and_recovers_idempotently() {
        for step in 0..=FILE_COUNT {
            let dir = fixture();
            let l = locked(&dir);
            let before = snapshot(&target_paths(&l.root)).unwrap();
            interrupt(&l, step, 1);
            assert!(matches!(
                install_test(&l, 2),
                Err(Error::RecoveryRequired(_))
            ));
            assert!(inspect(dir.path()).unwrap().recovery_pending);
            drop(l); // Equivalent lock lifetime to an exiting process.
            let l = locked(&dir);
            recover_locked(&l, &mut closed).unwrap();
            recover_locked(&l, &mut closed).unwrap();
            assert_eq!(snapshot(&target_paths(&l.root)).unwrap(), before);
            assert_config(&dir);
        }
    }

    #[test]
    fn interrupted_removal_restores_backups_and_record() {
        for step in 0..=FILE_COUNT {
            let dir = fixture();
            let l = locked(&dir);
            install_test(&l, 1).unwrap();
            let before = snapshot(&target_paths(&l.root)).unwrap();
            assert!(catch_unwind(AssertUnwindSafe(|| {
                remove_locked(&l, &mut closed, &mut |s| {
                    if s == step {
                        panic!("interrupted removal");
                    }
                    Ok(())
                })
                .unwrap();
            }))
            .is_err());
            recover_locked(&l, &mut closed).unwrap();
            assert_eq!(snapshot(&target_paths(&l.root)).unwrap(), before);
        }
    }

    #[test]
    fn pair_is_fully_staged_before_first_target_write() {
        let dir = fixture();
        let l = locked(&dir);
        let before = snapshot(&target_paths(&l.root)).unwrap();
        install_locked(
            &l,
            pair(1),
            "1.0.1",
            OriginalPolicy::PreserveUnverified,
            &mut closed,
            &mut |step| {
                for i in [0, 2, 4, 5, 6] {
                    assert!(l.tx().join(format!("after-{i}")).is_file());
                }
                if step == 0 {
                    assert_eq!(snapshot(&target_paths(&l.root)).unwrap(), before);
                }
                Ok(())
            },
        )
        .unwrap();
    }

    #[test]
    fn same_installation_lock_excludes_other_callers_but_not_other_installations() {
        let dir = fixture();
        let l = locked(&dir);
        assert!(matches!(
            Locked::open(dir.path(), &mut closed),
            Err(Error::Busy)
        ));
        let other = fixture();
        let _other_lock = locked(&other);
        drop(l);
        assert!(Locked::open(dir.path(), &mut closed).is_ok());
    }

    #[test]
    fn subprocess_lock_and_abrupt_exit_recovery() {
        use std::process::{Command, Stdio};
        let dir = fixture();
        let l = locked(&dir);
        let before = snapshot(&target_paths(&l.root)).unwrap();
        fs::write(dir.path().join("synthetic-test-only"), b"synthetic").unwrap();
        let child = |mode| {
            let mut command = Command::new(std::env::current_exe().unwrap());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(release::CREATE_NO_WINDOW);
            }
            command
                .args(["--exact", "managed::tests::synthetic_child", "--nocapture"])
                .env("BGD_SYNTHETIC_GAME", dir.path())
                .env("BGD_SYNTHETIC_MODE", mode)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .unwrap()
        };
        assert_eq!(child("busy").code(), Some(77));
        drop(l);
        assert_eq!(child("interrupt").code(), Some(86));
        let l = locked(&dir);
        recover_locked(&l, &mut closed).unwrap();
        assert_eq!(snapshot(&target_paths(&l.root)).unwrap(), before);
    }

    #[test]
    fn synthetic_child() {
        let Some(root) = std::env::var_os("BGD_SYNTHETIC_GAME") else {
            return;
        };
        let root = PathBuf::from(root);
        assert_eq!(
            fs::read(root.join("synthetic-test-only")).unwrap(),
            b"synthetic"
        );
        match std::env::var("BGD_SYNTHETIC_MODE").unwrap().as_str() {
            "busy" => {
                assert!(matches!(Locked::open(&root, &mut closed), Err(Error::Busy)));
                std::process::exit(77);
            }
            "interrupt" => {
                let l = Locked::open(&root, &mut closed).unwrap();
                let _ = install_locked(
                    &l,
                    pair(1),
                    "1.0.1",
                    OriginalPolicy::PreserveUnverified,
                    &mut closed,
                    &mut |step| {
                        if step == 3 {
                            std::process::exit(86);
                        }
                        Ok(())
                    },
                );
                panic!("child failed to interrupt");
            }
            _ => panic!("unknown synthetic mode"),
        }
    }

    #[test]
    fn missing_owned_proxy_can_be_repaired_or_removed_without_backups() {
        let dir = fixture();
        let l = locked(&dir);
        let paths = target_paths(&l.root);
        let before = snapshot(&paths).unwrap();
        install_test(&l, 1).unwrap();
        fs::remove_file(&paths[0]).unwrap();
        install_test(&l, 2).unwrap();
        assert_eq!(fs::read(&paths[0]).unwrap(), pair(2)[0].as_ref());
        fs::remove_file(&paths[0]).unwrap();
        remove_locked(&l, &mut closed, &mut |_| Ok(())).unwrap();
        assert_eq!(snapshot(&paths).unwrap(), before);
    }

    #[test]
    fn process_guard_is_at_write_boundary_and_failed_rollback_stays_recoverable() {
        let dir = fixture();
        let l = locked(&dir);
        let before = snapshot(&target_paths(&l.root)).unwrap();
        let running = std::cell::Cell::new(false);
        let result = install_locked(
            &l,
            pair(1),
            "1.0.1",
            OriginalPolicy::PreserveUnverified,
            &mut || {
                if running.get() {
                    Err(Error::GameRunning)
                } else {
                    Ok(())
                }
            },
            &mut |step| {
                if step == 3 {
                    running.set(true);
                }
                Ok(())
            },
        );
        assert!(matches!(result, Err(Error::RecoveryRequired(_))));
        assert!(l.tx().join("ready.json").is_file());
        recover_locked(&l, &mut closed).unwrap();
        assert_eq!(snapshot(&target_paths(&l.root)).unwrap(), before);
        assert!(matches!(
            Locked::open(dir.path(), &mut || Err(Error::GameRunning)),
            Err(Error::GameRunning)
        ));
    }

    #[test]
    fn steam_can_update_originals_but_foreign_sidecars_are_never_overwritten() {
        let dir = fixture();
        let l = locked(&dir);
        let paths = target_paths(&l.root);
        install_test(&l, 1).unwrap();
        fs::write(&paths[5], b"Steam's newer GameCore").unwrap();
        install_test(&l, 2).unwrap();
        assert_eq!(fs::read(&paths[5]).unwrap(), b"Steam's newer GameCore");
        fs::write(&paths[0], b"unknown mod, no proxy marker").unwrap();
        let before = snapshot(&paths).unwrap();
        assert!(matches!(install_test(&l, 3), Err(Error::Conflict(_))));
        assert!(matches!(
            remove_locked(&l, &mut closed, &mut |_| Ok(())),
            Err(Error::Conflict(_))
        ));
        assert_eq!(snapshot(&paths).unwrap(), before);
    }

    #[test]
    fn clean_install_needs_no_original_backup_but_adoption_requires_consent() {
        let dir = fixture();
        let l = locked(&dir);
        let paths = target_paths(&l.root);
        install_locked(
            &l,
            pair(1),
            "1.0.1",
            OriginalPolicy::RecordedOnly,
            &mut closed,
            &mut |_| Ok(())
        ).unwrap();
        remove_locked(&l, &mut closed, &mut |_| Ok(())).unwrap();
        fs::write(&paths[1], b"someone else's original").unwrap();
        let before = snapshot(&paths).unwrap();
        assert!(install_locked(&l, pair(1), "1.0.1", OriginalPolicy::RecordedOnly, &mut closed, &mut |_| Ok(())).is_err());
        assert_eq!(snapshot(&paths).unwrap(), before);
        fs::remove_file(&paths[1]).unwrap();
        fs::write(&paths[0], &pair(0)[0]).unwrap();
        assert!(install_locked(&l, pair(1), "1.0.1", OriginalPolicy::RecordedOnly, &mut closed, &mut |_| Ok(())).is_err());
        install_test(&l, 1).unwrap();
    }

    #[test]
    fn invalid_signed_package_cannot_create_installation_metadata() {
        let dir = fixture();
        let package = tempfile::tempdir().unwrap();
        fs::write(package.path().join("manifest.json"), b"{}").unwrap();
        fs::write(package.path().join("manifest.json.sig"), b"not a signature").unwrap();
        let before = snapshot(&target_paths(dir.path())).unwrap();
        assert!(matches!(
            install(
                dir.path(),
                package.path(),
                OriginalPolicy::PreserveUnverified
            ),
            Err(Error::Invalid(_))
        ));
        assert!(!dir.path().join(META).exists());
        assert_eq!(snapshot(&target_paths(dir.path())).unwrap(), before);
    }

    #[test]
    fn missing_original_or_unexpected_backup_is_not_silently_repaired() {
        let dir = fixture();
        let l = locked(&dir);
        install_test(&l, 1).unwrap();
        let paths = target_paths(&l.root);
        fs::write(&paths[1], b"unexpected backup").unwrap();
        let before = snapshot(&paths).unwrap();
        assert!(install_locked(&l, pair(2), "1.0.2", OriginalPolicy::RecordedOnly, &mut closed, &mut |_| Ok(())).is_err());
        assert!(remove_locked(&l, &mut closed, &mut |_| Ok(())).is_err());
        assert_eq!(snapshot(&paths).unwrap(), before);
        fs::remove_file(&paths[1]).unwrap();
        fs::remove_file(&paths[5]).unwrap();
        let before = snapshot(&paths).unwrap();
        assert!(install_test(&l, 2).is_err());
        assert!(remove_locked(&l, &mut closed, &mut |_| Ok(())).is_err());
        assert_eq!(snapshot(&paths).unwrap(), before);
    }

    #[test]
    fn recovery_refuses_foreign_changes_and_tampered_snapshots() {
        let dir = fixture();
        let l = locked(&dir);
        let paths = target_paths(&l.root);
        interrupt(&l, 5, 1);
        let expected = fs::read(&paths[0]).unwrap();
        fs::write(&paths[0], b"foreign change").unwrap();
        let changed = snapshot(&paths).unwrap();
        assert!(recover_locked(&l, &mut closed).is_err());
        assert_eq!(snapshot(&paths).unwrap(), changed);
        fs::write(&paths[0], expected).unwrap();
        fs::write(l.tx().join("before-5"), b"corrupt recovery snapshot").unwrap();
        let changed = snapshot(&paths).unwrap();
        assert!(recover_locked(&l, &mut closed).is_err());
        assert_eq!(snapshot(&paths).unwrap(), changed);
    }

    #[test]
    fn cleanup_only_before_ready_and_after_commit() {
        let dir = fixture();
        let l = locked(&dir);
        let before = snapshot(&target_paths(&l.root)).unwrap();
        fs::create_dir(l.tx()).unwrap();
        durable_new(&l.tx().join("before-0"), b"partial staging").unwrap();
        durable_new(&l.tx().join("ready.json.tmp"), b"partial journal").unwrap();
        recover_locked(&l, &mut closed).unwrap();
        assert_eq!(snapshot(&target_paths(&l.root)).unwrap(), before);
        interrupt(&l, FILE_COUNT, 1); // All targets written; commit marker not yet published.
        let installed = snapshot(&target_paths(&l.root)).unwrap();
        marker(&l.tx(), "committed", b"1").unwrap();
        fs::remove_file(l.tx().join("after-0")).unwrap(); // Simulate interrupted committed cleanup.
        recover_locked(&l, &mut closed).unwrap();
        assert_eq!(snapshot(&target_paths(&l.root)).unwrap(), installed);
    }

    #[test]
    fn unexpected_recovery_files_are_not_deleted() {
        let dir = fixture();
        let l = locked(&dir);
        fs::create_dir(l.tx()).unwrap();
        fs::write(l.tx().join("unrelated"), b"keep").unwrap();
        assert!(recover_locked(&l, &mut closed).is_err());
        assert_eq!(fs::read(l.tx().join("unrelated")).unwrap(), b"keep");
    }

    fn legacy_fixture(recorded: bool) -> tempfile::TempDir {
        let dir = fixture();
        let paths = target_paths(dir.path());
        let originals: [Vec<u8>; 2] = std::array::from_fn(|i| fs::read(&paths[5 + i]).unwrap());
        let proxies = pair(0);
        for i in 0..2 {
            fs::write(&paths[i * 2 + 1], &originals[i]).unwrap();
            fs::write(&paths[5 + i], &proxies[i]).unwrap();
        }
        if recorded {
            fs::create_dir(dir.path().join(META)).unwrap();
            let record = Ownership {
                schema: 1, release: "0.3.0".into(), originals_verified: false,
                files: std::array::from_fn(|i| OwnedFile {
                    original_sha256: release::digest(&originals[i]),
                    installed_sha256: release::digest(&proxies[i]),
                }),
            };
            fs::write(&paths[4], serde_json::to_vec(&record).unwrap()).unwrap();
        }
        dir
    }

    #[test]
    fn recorded_legacy_migration_and_removal_are_atomic_at_every_write_boundary() {
        for step in 0..=FILE_COUNT {
            let dir = legacy_fixture(true);
            let l = locked(&dir);
            let paths = target_paths(&l.root);
            let before = snapshot(&paths).unwrap();
            assert!(inspect(dir.path()).unwrap().files.iter().all(|s| *s == FileState::RecordedOriginal));
            assert!(install_locked(&l, pair(1), "0.10.0", OriginalPolicy::RecordedOnly, &mut closed, &mut fail_at(step)).is_err());
            assert_eq!(snapshot(&paths).unwrap(), before);
            assert!(catch_unwind(AssertUnwindSafe(|| {
                install_locked(&l, pair(1), "0.10.0", OriginalPolicy::RecordedOnly, &mut closed, &mut |s| {
                    if s == step { panic!("migration interrupted"); } Ok(())
                }).unwrap();
            })).is_err());
            recover_locked(&l, &mut closed).unwrap();
            assert_eq!(snapshot(&paths).unwrap(), before);
            let record = install_locked(&l, pair(2), "0.10.0", OriginalPolicy::RecordedOnly, &mut closed, &mut |_| Ok(())).unwrap();
            assert_eq!(record.schema, 2);
            assert_eq!(fs::read(&paths[5]).unwrap(), before[1].as_ref().unwrap().as_ref());
            assert_eq!(fs::read(&paths[6]).unwrap(), before[3].as_ref().unwrap().as_ref());
            assert!(!paths[1].exists() && !paths[3].exists());
            remove_locked(&l, &mut closed, &mut |_| Ok(())).unwrap();
            assert!(!paths[0].exists() && !paths[2].exists());
            assert_eq!(fs::read(&paths[5]).unwrap(), before[1].as_ref().unwrap().as_ref());
            assert_config(&dir);
        }
    }

    #[test]
    fn legacy_backups_need_consent_or_recorded_identity_and_both_are_validated_first() {
        let dir = legacy_fixture(false);
        let l = locked(&dir);
        let paths = target_paths(&l.root);
        let before = snapshot(&paths).unwrap();
        assert!(install_locked(&l, pair(1), "0.10.0", OriginalPolicy::RecordedOnly, &mut closed, &mut |_| Ok(())).is_err());
        assert_eq!(snapshot(&paths).unwrap(), before);
        fs::remove_file(&paths[3]).unwrap();
        let missing = snapshot(&paths).unwrap();
        assert!(install_test(&l, 1).is_err());
        assert_eq!(snapshot(&paths).unwrap(), missing, "first original must not be restored before checking second");
        fs::write(&paths[3], before[3].as_ref().unwrap()).unwrap();
        // A mixed installation may already have the recognized startup sidecar.
        fs::write(&paths[2], &pair(0)[1]).unwrap();
        install_test(&l, 1).unwrap();
        assert_eq!(fs::read(&paths[5]).unwrap(), before[1].as_ref().unwrap().as_ref());

        let recorded = legacy_fixture(true);
        let l = locked(&recorded);
        let paths = target_paths(&l.root);
        fs::write(&paths[3], b"tampered original backup").unwrap();
        let before = snapshot(&paths).unwrap();
        assert!(install_test(&l, 1).is_err());
        assert_eq!(snapshot(&paths).unwrap(), before);
    }

    #[test]
    fn steam_restored_originals_win_over_stale_legacy_backups() {
        let dir = legacy_fixture(true);
        let l = locked(&dir);
        let paths = target_paths(&l.root);
        fs::write(&paths[5], b"Steam updated GameCore").unwrap();
        fs::write(&paths[6], b"Steam updated DatabaseDLL").unwrap();
        install_locked(&l, pair(1), "0.10.0", OriginalPolicy::RecordedOnly, &mut closed, &mut |_| Ok(())).unwrap();
        assert_eq!(fs::read(&paths[5]).unwrap(), b"Steam updated GameCore");
        assert_eq!(fs::read(&paths[6]).unwrap(), b"Steam updated DatabaseDLL");
        assert!(!paths[1].exists() && !paths[3].exists());
    }

    #[test]
    fn schema_one_journal_recovers_original_replacement_paths_not_new_sidecars() {
        let dir = legacy_fixture(true);
        let l = locked(&dir);
        let paths = target_paths(&l.root);
        let before = snapshot(&paths).unwrap();
        let mapping = [5, 1, 6, 3, 4];
        let old_before: Vec<_> = mapping.iter().map(|&i| before[i].clone()).collect();
        let mut old_after = old_before.clone();
        old_after[0] = Some(pair(9)[0].clone());
        old_after[2] = Some(pair(9)[1].clone());
        fs::create_dir(l.tx()).unwrap();
        for (side, files) in [("before", &old_before), ("after", &old_after)] {
            for (i, bytes) in files.iter().enumerate() {
                if let Some(bytes) = bytes { durable_new(&l.tx().join(format!("{side}-{i}")), bytes).unwrap(); }
            }
        }
        let journal = Journal { schema: 1, before: old_before.iter().map(stamp).collect(), after: old_after.iter().map(stamp).collect() };
        marker(&l.tx(), "ready.json", &serde_json::to_vec(&journal).unwrap()).unwrap();
        fs::write(&paths[5], old_after[0].as_ref().unwrap()).unwrap();
        recover_locked(&l, &mut closed).unwrap();
        recover_locked(&l, &mut closed).unwrap();
        assert_eq!(snapshot(&paths).unwrap(), before);
        assert!(!paths[0].exists() && !paths[2].exists());
    }

    #[test]
    fn side_by_side_operations_do_not_rewrite_unchanged_steam_originals() {
        let dir = fixture();
        let l = locked(&dir);
        let paths = target_paths(&l.root);
        let times: [_; 2] = std::array::from_fn(|i| fs::metadata(&paths[5 + i]).unwrap().modified().unwrap());
        install_test(&l, 1).unwrap();
        install_test(&l, 2).unwrap();
        remove_locked(&l, &mut closed, &mut |_| Ok(())).unwrap();
        for i in 0..2 { assert_eq!(fs::metadata(&paths[5 + i]).unwrap().modified().unwrap(), times[i]); }
    }

    #[test]
    fn unrelated_directory_is_rejected_before_creating_metadata() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Locked::open(dir.path(), &mut closed).is_err());
        assert!(!dir.path().join(META).exists());
    }

    #[test]
    fn streaming_proxy_marker_detection_covers_chunk_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("synthetic.dll");
        for target in &TARGETS {
            let mut bytes = vec![b'x'; 65530];
            bytes.extend_from_slice(target.marker);
            bytes.extend_from_slice(&[b'x'; 100]);
            fs::write(&path, bytes).unwrap();
            assert!(file_is_proxy(&path).unwrap());
        }
        fs::write(&path, vec![b'x'; 131072]).unwrap();
        assert!(!file_is_proxy(&path).unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn junctions_inside_destination_are_rejected() {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        let dir = fixture();
        let outside = tempfile::tempdir().unwrap();
        let base = dir.path().join("Base/Binaries/Win64Steam");
        fs::remove_file(target_paths(dir.path())[6].clone()).unwrap();
        fs::remove_dir(&base).unwrap();
        let status = Command::new("cmd.exe")
            .args(["/C", "mklink", "/J"])
            .arg(base.to_string_lossy().replace('/', "\\"))
            .arg(outside.path())
            .creation_flags(release::CREATE_NO_WINDOW)
            .status()
            .unwrap();
        assert!(status.success());
        assert!(Locked::open(dir.path(), &mut closed).is_err());
        fs::remove_dir(base).unwrap(); // Remove only the synthetic junction, never its target.
    }
}

#[cfg(all(test, windows))]
#[path = "managed_profile.rs"]
mod profile;
