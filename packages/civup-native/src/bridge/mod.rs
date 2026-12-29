//! Opt-in, blocking-worker client for the source-reviewed BGE file bridge.
//! No network, game launch, process spawning, Lua evaluation or rating mutation.
//! Open one client per private native state directory. Only authenticated native
//! code may supply `ServerAssociation`; a bridge pairing is not server authority.
//!
//! # Native caller
//! Create `BridgeConfig::opted_in` only after player consent and native executable
//! confirmation. `open` touches only app-owned private state. Discover/select a
//! candidate, then use fresh authenticated `ServerAssociation` values for every
//! `submit`/`retry_pending`. No command accepts a path, Lua, session or attempt ID.
//! Keep one instance and its exclusive SQLite state directory on a blocking worker.
//! Use a separate private state directory for each signed-in account.
//!
//! Pair, Unpair, BindAttempt, Snapshot and Apply are explicit `BridgeRequest`s.
//! Engine contexts and apply revisions are not canonical attempts/server revisions.
//! `SlotPatch` independently preserves omitted/null team and leader fields. Team
//! -1 is the game's None team; never group these slots as a shared team. Apply is
//! gated by a fresh editable host-lobby snapshot, observed identities and the
//! producer's closed parameter list. The producer rechecks domains/races at execution.
//!
//! # Delivery and restart
//! Exact serialized bytes are committed before atomic no-clobber publication.
//! NTFS hard links publish the synced temporary file without replacing someone
//! else's command; unsupported filesystems fail closed. A delivery error can leave
//! a pending outbox. Inspect it and retry those bytes, including their original
//! expiry, nonce/context and sequence. Never create a new command because of an
//! ambiguous timeout. `last_response` and journal responses persist typed ACKs;
//! partial/error application is not a rollback. `completed_commands` recovers ACKs
//! after restart. ACK an outcome only after the native caller has handled it.
//! A verified process end can close an unconfirmed command, explicitly without
//! claiming whether it applied. Expiry alone does not clear ambiguous work.
//!
//! # Bounds and evidence
//! Discovery retains an iterator and checks at most 64 entries/4 MiB per step.
//! Each status is at most 128 KiB, at most 15 seconds old and bound to the actual
//! Windows PID, full executable path and process creation time. No process is spawned.
//! Hooks compiled/transport active do not prove a runtime context or full coverage.
//! A poll reads one status plus at most `BridgeBudget.bytes` journal bytes
//! (64 KiB..1 MiB) and 1..256 lines. Commands are at most 16 KiB, lines 48 KiB,
//! and source journals 16 MiB. The 48 KiB limit covers the complete serialized
//! record (envelope and explicit nulls), excluding its one-byte LF delimiter.
//! Oversized records are discarded through the next LF, never truncated into a
//! delivered record; durable oversized-line and subsequent gap counters expose loss.
//! Inbox: 512 records; command history: 256; stream
//! history: 64; SQLite: 64 MiB plus rollback-journal space. Backpressure retains
//! unread cursors; drain and ACK bounded `ObservationBatch` receipts before retrying.
//! `forget_ended_stream` frees an ended stream only after its records are handled;
//! save its quality first if needed. It never deletes producer files/directories.
//!
//! Observations are typed local evidence, not verified player identities or rating
//! authority. No result is reported here; validate pinned roster/teams separately.
//! Victory/MPH winners can remain unknown. No Steam lobby ID, restart cause, applied
//! damage or complete multiplayer coverage is invented. This bridge schema follows
//! producer 72ce7e6c; source/unit verification is not proof of real-game behavior.
mod process;
mod protocol;
#[cfg(test)]
mod tests;
use crate::{source, ServerAssociation};
use cap_fs_ext::DirExt;
use fs2::FileExt;
use process::{ProcessIdentity, ProcessVerifier, WindowsProcessVerifier};
pub use protocol::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::Arc;

const MAX_STATUS: usize = 128 * 1024;
const MAX_LINE: usize = 48 * 1024; // Complete serialized JSON, excluding LF.
const MAX_COMMAND: usize = 16 * 1024;
const MAX_JOURNAL: u64 = 16 * 1024 * 1024;
const MAX_INBOX: i64 = 512;
const MAX_COMMANDS: i64 = 256;
const MAX_STREAMS: i64 = 64;
const LOST_AFTER_MS: u64 = 5 * 60_000;
fn hash(bytes: &[u8]) -> String {
    crate::store::digest(bytes)
}

#[derive(Debug)]
pub enum BridgeError {
    Io(std::io::Error),
    Database(rusqlite::Error),
    InvalidConfiguration,
    Unsupported,
    InvalidData,
    UntrustedProcess,
    ProcessGone,
    NotSelected,
    NotAuthorized,
    PendingCommand,
    NotAvailable,
    NotEditable,
    InvalidRequest,
    StorageFull,
    CommandFileBusy,
    NotFound,
    RecordsPending,
    /// The outbox is durable even if publication failed. Inspect/retry it, not submit again.
    DeliveryPending(std::io::Error),
}
impl std::fmt::Display for BridgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Io(_) | Self::Database(_) => "The game connection could not be updated.",
            Self::InvalidConfiguration => "Check the selected game and connection settings.",
            Self::Unsupported => "This game connection is not supported on this computer.",
            Self::InvalidData | Self::UntrustedProcess => {
                "The game connection could not be verified."
            }
            Self::ProcessGone => "The selected game is no longer running.",
            Self::NotSelected => "Select a running game first.",
            Self::NotAuthorized => {
                "This command is not available for your current sign-in or match."
            }
            Self::PendingCommand => "Wait for the game to confirm your previous command.",
            Self::NotAvailable => "The selected game is not ready for this command.",
            Self::NotEditable => "These lobby settings cannot be changed right now.",
            Self::InvalidRequest => "Check the requested lobby settings and players.",
            Self::StorageFull => "The local game connection history is full.",
            Self::CommandFileBusy => "This game connection is busy with another command.",
            Self::NotFound => "This game connection record is no longer available.",
            Self::RecordsPending => "This game still has connection records waiting to be saved.",
            Self::DeliveryPending(_) => "Your command is saved, but the game has not confirmed it.",
        })
    }
}
impl std::error::Error for BridgeError {}
impl From<std::io::Error> for BridgeError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<rusqlite::Error> for BridgeError {
    fn from(e: rusqlite::Error) -> Self {
        if matches!(&e,rusqlite::Error::SqliteFailure(c,_) if c.code == rusqlite::ErrorCode::DiskFull)
        {
            Self::StorageFull
        } else {
            Self::Database(e)
        }
    }
}
pub type BridgeResult<T> = Result<T, BridgeError>;

pub struct BridgeConfig {
    root: PathBuf,
    executable: PathBuf,
    client: String,
}
impl BridgeConfig {
    /// Only call after explicit opt-in. The executable comes from trusted native
    /// installation discovery/confirmation, never an arbitrary webview argument.
    /// The production bridge root is fixed; no source path is accepted on requests.
    pub fn opted_in(executable: PathBuf, client: String) -> BridgeResult<Self> {
        if !cfg!(windows) {
            return Err(BridgeError::Unsupported);
        }
        let executable = fs::canonicalize(executable)?;
        let name = executable
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or(BridgeError::InvalidConfiguration)?;
        if !token(&client)
            || !executable.is_file()
            || !matches!(
                name.to_ascii_lowercase().as_str(),
                "civilizationvi.exe" | "civilizationvi_dx12.exe"
            )
        {
            return Err(BridgeError::InvalidConfiguration);
        }
        let root = PathBuf::from(
            std::env::var_os("LOCALAPPDATA").ok_or(BridgeError::InvalidConfiguration)?,
        )
        .join("Civ6RolloverProxy/bridge/v1");
        Ok(Self {
            root,
            executable,
            client,
        })
    }
}
/// Discovery checks at most `entries` directory entries and `bytes` source bytes.
#[derive(Clone, Copy, Debug)]
pub struct DiscoveryBudget {
    pub entries: usize,
    pub bytes: usize,
}
impl Default for DiscoveryBudget {
    fn default() -> Self {
        Self {
            entries: 64,
            bytes: 512 * 1024,
        }
    }
}
#[derive(Clone, Copy, Debug)]
pub struct BridgeBudget {
    pub bytes: usize,
    pub lines: usize,
}
impl Default for BridgeBudget {
    fn default() -> Self {
        Self {
            bytes: 256 * 1024,
            lines: 64,
        }
    }
}
pub struct BridgeCandidate {
    stream: String,
    status: BridgeStatus,
    process: ProcessIdentity,
    directory: source::Directory,
}
impl BridgeCandidate {
    pub fn stream(&self) -> &str {
        &self.stream
    }
    pub fn status(&self) -> &BridgeStatus {
        &self.status
    }
}
pub struct DiscoveryReport {
    pub candidates: Vec<BridgeCandidate>,
    pub entries_checked: usize,
    pub bytes_read: usize,
    pub rejected: usize,
    /// A running game's connection has stopped and can't come back before a restart.
    pub lost: bool,
    pub more_work: bool,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct BridgeQuality {
    pub invalid_lines: u64,
    pub oversized_lines: u64,
    pub sequence_gaps: u64,
    pub conflicting_records: u64,
    pub source_resets: u64,
    pub missing_sources: u64,
    pub unread_bytes_lost: u64,
    pub source_read_errors: u64,
    pub unverifiable_duplicates: u64,
    pub producer_dropped: u64,
    pub producer_rejected: u64,
    pub producer_write_errors: u64,
}
#[derive(Clone, Debug, Serialize)]
pub struct BridgeStep {
    pub bytes_read: usize,
    pub lines_read: usize,
    pub observations_added: usize,
    pub more_work: bool,
    pub inbox_full: bool,
    pub quality: BridgeQuality,
    pub status: BridgeStatus,
}
/// Retained local history only, never a claim of current process liveness or
/// permission to forget it. No process probing, filesystem scan or payload read.
#[derive(Clone, Debug, Serialize)]
pub struct RetainedBridgeStream {
    pub stream: String,
    pub cursor_offset: u64,
    pub seen_bytes: u64,
    pub last_sequence: u64,
    pub skipping_oversized_line: bool,
    pub inbox_records: u32,
    pub completed_commands: u32,
    pub pending_command_seq: Option<u32>,
    pub pending_ambiguous: bool,
    pub selected: bool,
}
/// Opaque identity for one durable command, not an authorization token.
#[derive(Clone, Debug, Serialize)]
pub struct CommandTicket {
    store_id: String,
    id: i64,
    stream: String,
    seq: u32,
    sha256: String,
}
impl CommandTicket {
    pub fn id(&self) -> i64 {
        self.id
    }
    pub fn stream(&self) -> &str {
        &self.stream
    }
    pub fn sequence(&self) -> u32 {
        self.seq
    }
}
#[derive(Clone, Debug, Serialize)]
pub struct PendingCommand {
    pub ticket: CommandTicket,
    pub context: u32,
    pub expires_at_ms: u64,
    pub ambiguous: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum CommandOutcome {
    Acknowledged(Box<BridgeResponse>),
    ProcessEndedUnconfirmed,
}
#[derive(Clone, Debug, Serialize)]
pub struct CompletedCommand {
    pub ticket: CommandTicket,
    pub outcome: CommandOutcome,
}
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
pub enum Delivery {
    Published,
    AlreadyPresent,
    Acknowledged,
}
#[derive(Clone, Debug, Serialize)]
pub struct StoredObservation {
    id: i64,
    record: BridgeRecord,
    client: String,
}
impl StoredObservation {
    pub fn record(&self) -> &BridgeRecord {
        &self.record
    }
    /// A structural association check only. It is not result/rating authority and
    /// does not verify a roster or turn an observed network ID into a player ID.
    pub fn associated_with(&self, auth: &ServerAssociation, now: u64) -> bool {
        auth.bridge_scope(now)
            .is_ok_and(|(_, session, attempt, _)| {
                self.record.association.as_ref().is_some_and(|p| {
                    p.client == self.client
                        && p.session == session
                        && p.attempt == attempt
                        && p.context == self.record.context
                })
            })
    }
}
pub struct ObservationBatch {
    store_id: String,
    pub observations: Vec<StoredObservation>,
    receipt: Vec<(i64, String)>,
}
struct Selected {
    stream: String,
    process: ProcessIdentity,
    directory: source::Directory,
}
pub struct BridgeClient {
    store_id: String,
    config: BridgeConfig,
    db: Connection,
    _lock: File,
    verifier: Box<dyn ProcessVerifier>,
    root: Option<source::Directory>,
    discovery: Option<cap_std::fs::ReadDir>,
    selected: Option<Selected>,
}
fn encode<T: Serialize>(v: &T) -> BridgeResult<String> {
    serde_json::to_string(v).map_err(|_| BridgeError::InvalidData)
}
fn decode<T: serde::de::DeserializeOwned>(s: &str) -> BridgeResult<T> {
    serde_json::from_str(s).map_err(|_| BridgeError::InvalidData)
}
fn read_file(dir: &source::Directory, name: &str, limit: usize) -> BridgeResult<Vec<u8>> {
    let source = source::Source {
        directory: dir.clone(),
        name: name.into(),
        path: PathBuf::from(name),
    };
    let file = source.open().map_err(|e| match e {
        crate::Error::Io(e) => BridgeError::Io(e),
        _ => BridgeError::InvalidData,
    })?;
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(BridgeError::InvalidData);
    }
    Ok(bytes)
}
impl BridgeClient {
    /// Starts no thread and performs no game discovery or command writes. All
    /// methods belong on the same blocking worker as the private state owner.
    pub fn open(config: BridgeConfig, state_directory: PathBuf) -> BridgeResult<Self> {
        Self::open_internal(
            config,
            state_directory,
            Box::new(WindowsProcessVerifier::default()),
        )
    }
    fn open_internal(
        config: BridgeConfig,
        state_directory: PathBuf,
        verifier: Box<dyn ProcessVerifier>,
    ) -> BridgeResult<Self> {
        fs::create_dir_all(&state_directory)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(state_directory.join("bridge.lock"))?;
        lock.try_lock_exclusive()?;
        let path = state_directory.join("bridge.sqlite3");
        if fs::metadata(&path).is_ok_and(|m| m.len() > 64 * 1024 * 1024) {
            return Err(BridgeError::StorageFull);
        }
        let db = Connection::open(path)?;
        if db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? > 1
            || db.query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0))? != 4096
        {
            return Err(BridgeError::InvalidConfiguration);
        }
        db.busy_timeout(std::time::Duration::from_millis(100))?;
        db.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA max_page_count=16384;
            CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS streams(stream TEXT PRIMARY KEY,process TEXT NOT NULL,offset INTEGER NOT NULL DEFAULT 0,tail TEXT NOT NULL DEFAULT '',identity TEXT NOT NULL DEFAULT '',seen INTEGER NOT NULL DEFAULT 0,last_seq INTEGER NOT NULL DEFAULT 0,skipping INTEGER NOT NULL DEFAULT 0,quality TEXT NOT NULL DEFAULT '{}');
            CREATE TABLE IF NOT EXISTS commands(id INTEGER PRIMARY KEY AUTOINCREMENT,stream TEXT NOT NULL,seq INTEGER NOT NULL,scope TEXT NOT NULL,bytes BLOB NOT NULL,sha256 TEXT NOT NULL,context INTEGER NOT NULL,expires INTEGER NOT NULL,ambiguous INTEGER NOT NULL DEFAULT 0,outcome TEXT,UNIQUE(stream,seq));
            CREATE TABLE IF NOT EXISTS inbox(id INTEGER PRIMARY KEY AUTOINCREMENT,stream TEXT NOT NULL,seq INTEGER NOT NULL,sha256 TEXT NOT NULL,json TEXT NOT NULL,UNIQUE(stream,seq)); PRAGMA user_version=1;")?;
        let configured = encode(&(&config.client, &config.executable))?;
        let old: Option<String> = db
            .query_row(
                "SELECT value FROM meta WHERE key='configuration'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if old.is_some_and(|v| v != configured) {
            return Err(BridgeError::InvalidConfiguration);
        }
        db.execute(
            "INSERT OR IGNORE INTO meta VALUES('configuration',?)",
            [configured],
        )?;
        let store_id: Option<String> = db
            .query_row("SELECT value FROM meta WHERE key='store_id'", [], |r| {
                r.get(0)
            })
            .optional()?;
        let store_id = match store_id {
            Some(id) => id,
            None => {
                let mut random = [0u8; 32];
                getrandom::fill(&mut random).map_err(|_| {
                    BridgeError::Io(std::io::Error::other(
                        "bridge receipt randomness unavailable",
                    ))
                })?;
                let id = hash(&random);
                db.execute("INSERT INTO meta VALUES('store_id',?)", [&id])?;
                id
            }
        };
        Ok(Self {
            store_id,
            config,
            db,
            _lock: lock,
            verifier,
            root: None,
            discovery: None,
            selected: None,
        })
    }
    fn root(&mut self) -> BridgeResult<source::Directory> {
        if self.root.is_none() {
            self.root = Some(source::directory(&self.config.root).map_err(|e| match e {
                crate::Error::Io(e) => BridgeError::Io(e),
                _ => BridgeError::InvalidData,
            })?);
        }
        Ok(self.root.as_ref().unwrap().clone())
    }
    fn verified_status(
        &self,
        dir: &source::Directory,
        stream: &str,
        expected: Option<&ProcessIdentity>,
        now: u64,
    ) -> BridgeResult<(BridgeStatus, ProcessIdentity, usize)> {
        let bytes = read_file(dir, "status.json", MAX_STATUS)?;
        let status = BridgeStatus::parse(&bytes, stream, now)?;
        let process = self.verified_process(&status, expected)?;
        Ok((status, process, bytes.len()))
    }
    fn verified_process(
        &self,
        status: &BridgeStatus,
        expected: Option<&ProcessIdentity>,
    ) -> BridgeResult<ProcessIdentity> {
        let process = self.verifier.inspect(status.pid, &self.config.executable)?;
        let name = self
            .config
            .executable
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or(BridgeError::InvalidConfiguration)?;
        let backend = if name.eq_ignore_ascii_case("CivilizationVI.exe") {
            "dx11"
        } else {
            "dx12"
        };
        if process.created_ms() > status.observed_at_ms
            || status
                .executable
                .as_ref()
                .is_none_or(|s| !s.eq_ignore_ascii_case(name))
            || status.backend != backend
            || expected.is_some_and(|p| p != &process)
        {
            return Err(BridgeError::UntrustedProcess);
        }
        Ok(process)
    }
    /// Old age alone is no proof, because loading a game can hold the connection up for a while.
    fn lost(&self, dir: &source::Directory, stream: &str, now: u64) -> bool {
        read_file(dir, "status.json", MAX_STATUS)
            .and_then(|bytes| BridgeStatus::parse_any_age(&bytes, stream, now))
            .is_ok_and(|status| {
                (status.worker == WorkerState::Stopped
                    || now - status.observed_at_ms > LOST_AFTER_MS)
                    && self.verified_process(&status, None).is_ok()
            })
    }
    /// Retains its iterator between calls. Rejected/stale directories cannot force
    /// an unbounded walk, and byte exhaustion does not skip the next candidate.
    pub fn discover_step(
        &mut self,
        now: u64,
        budget: DiscoveryBudget,
    ) -> BridgeResult<DiscoveryReport> {
        if budget.entries == 0
            || budget.entries > 64
            || budget.bytes < MAX_STATUS + 1
            || budget.bytes > 4 * 1024 * 1024
        {
            return Err(BridgeError::InvalidConfiguration);
        }
        let root = self.root()?;
        if self.discovery.is_none() {
            self.discovery = Some(root.entries()?);
        }
        let mut r = DiscoveryReport {
            candidates: vec![],
            entries_checked: 0,
            bytes_read: 0,
            rejected: 0,
            lost: false,
            more_work: false,
        };
        while r.entries_checked < budget.entries && budget.bytes - r.bytes_read >= MAX_STATUS + 1 {
            let entry = match self.discovery.as_mut().unwrap().next() {
                Some(v) => v,
                None => {
                    self.discovery = None;
                    return Ok(r);
                }
            };
            r.entries_checked += 1;
            let result = (|| -> BridgeResult<BridgeCandidate> {
                let entry = entry?;
                if !entry.file_type()?.is_dir() {
                    return Err(BridgeError::InvalidData);
                }
                let stream = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| BridgeError::InvalidData)?;
                if !stream_name(&stream) {
                    return Err(BridgeError::InvalidData);
                }
                let dir = Arc::new(root.open_dir_nofollow(&stream)?);
                let (status, process, bytes) = match self.verified_status(&dir, &stream, None, now)
                {
                    Ok(found) => found,
                    Err(error) => {
                        r.lost |= self.lost(&dir, &stream, now);
                        return Err(error);
                    }
                };
                r.lost |= status.worker == WorkerState::Stopped;
                r.bytes_read += bytes;
                Ok(BridgeCandidate {
                    stream,
                    status,
                    process,
                    directory: dir,
                })
            })();
            match result {
                Ok(c) => r.candidates.push(c),
                Err(_) => {
                    r.rejected += 1;
                    r.bytes_read += MAX_STATUS + 1;
                }
            }
        }
        r.more_work = true;
        Ok(r)
    }
    pub fn select(&mut self, candidate: &BridgeCandidate, now: u64) -> BridgeResult<BridgeStatus> {
        if self
            .pending_command()?
            .is_some_and(|p| p.ticket.stream != candidate.stream)
        {
            return Err(BridgeError::PendingCommand);
        }
        let (status, process, _) = self.verified_status(
            &candidate.directory,
            &candidate.stream,
            Some(&candidate.process),
            now,
        )?;
        let old: Option<String> = self
            .db
            .query_row(
                "SELECT process FROM streams WHERE stream=?",
                [&candidate.stream],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(old) = old {
            if decode::<ProcessIdentity>(&old)? != process {
                return Err(BridgeError::UntrustedProcess);
            }
        } else if self
            .db
            .query_row("SELECT COUNT(*) FROM streams", [], |r| r.get::<_, i64>(0))?
            >= MAX_STREAMS
        {
            return Err(BridgeError::StorageFull);
        }
        self.db.execute(
            "INSERT OR IGNORE INTO streams(stream,process) VALUES(?,?)",
            params![candidate.stream, encode(&process)?],
        )?;
        self.db.execute("INSERT INTO meta VALUES('selected',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[&candidate.stream])?;
        self.selected = Some(Selected {
            stream: candidate.stream.clone(),
            process,
            directory: candidate.directory.clone(),
        });
        Ok(status)
    }
    fn selected(&mut self) -> BridgeResult<(String, source::Directory, ProcessIdentity)> {
        if self.selected.is_none() {
            let stream: Option<String> = self
                .db
                .query_row("SELECT value FROM meta WHERE key='selected'", [], |r| {
                    r.get(0)
                })
                .optional()?;
            let stream = stream.ok_or(BridgeError::NotSelected)?;
            if !stream_name(&stream) {
                return Err(BridgeError::InvalidData);
            }
            let process: String = self.db.query_row(
                "SELECT process FROM streams WHERE stream=?",
                [&stream],
                |r| r.get(0),
            )?;
            let dir = Arc::new(self.root()?.open_dir_nofollow(&stream)?);
            self.selected = Some(Selected {
                stream,
                process: decode(&process)?,
                directory: dir,
            });
        }
        let s = self.selected.as_ref().unwrap();
        Ok((s.stream.clone(), s.directory.clone(), s.process.clone()))
    }
    /// Always re-reads and verifies freshness/PID/path/creation time; no cached
    /// status is a command authorization or a claim that a context is live.
    pub fn read_status(&mut self, now: u64) -> BridgeResult<BridgeStatus> {
        let (stream, dir, process) = self.selected()?;
        Ok(self.verified_status(&dir, &stream, Some(&process), now)?.0)
    }
    /// Read-only foreground signal, not route/tab visibility or process-running
    /// inference. Uses the last verified OS handle, with no process open, path
    /// lookup, filesystem read, thread or timer here. Returns None when unselected,
    /// unsupported, unavailable or the retained handle is for another identity.
    /// Refresh selected status on the existing actor cadence before querying:
    /// discovery/verification of another process can replace the one-handle cache.
    pub fn selected_process_foreground(&self) -> Option<bool> {
        self.verifier.foreground(&self.selected.as_ref()?.process)
    }
    fn scope(auth: &ServerAssociation, now: u64) -> BridgeResult<String> {
        let (account, session, attempt, revision) = auth
            .bridge_scope(now)
            .map_err(|_| BridgeError::NotAuthorized)?;
        if !token(session) || !token(attempt) {
            return Err(BridgeError::NotAuthorized);
        }
        encode(&(account, session, attempt, revision))
    }
    fn check_owner(&self, auth: &ServerAssociation, now: u64) -> BridgeResult<String> {
        let scope = Self::scope(auth, now)?;
        let account = auth
            .bridge_scope(now)
            .map_err(|_| BridgeError::NotAuthorized)?
            .0;
        let old: Option<String> = self
            .db
            .query_row("SELECT value FROM meta WHERE key='owner'", [], |r| r.get(0))
            .optional()?;
        if old.is_some_and(|s| s != hash(account.as_bytes())) {
            return Err(BridgeError::NotAuthorized);
        }
        Ok(scope)
    }
    pub fn pending_command(&self) -> BridgeResult<Option<PendingCommand>> {
        Ok(self.db.query_row("SELECT id,stream,seq,sha256,context,expires,ambiguous FROM commands WHERE outcome IS NULL ORDER BY id LIMIT 1",[],|r|Ok(PendingCommand{
            ticket:CommandTicket{store_id:self.store_id.clone(),id:r.get(0)?,stream:r.get(1)?,seq:r.get(2)?,sha256:r.get(3)?},context:r.get(4)?,expires_at_ms:r.get::<_,i64>(5)? as u64,ambiguous:r.get(6)?,
        })).optional()?)
    }
    /// Persists the exact bytes before publishing. A delivery error leaves a
    /// pending outbox; inspect `pending_command` then use `retry_pending`, never
    /// submit a replacement command with a new sequence because of a timeout.
    pub fn submit(
        &mut self,
        auth: &ServerAssociation,
        request: BridgeRequest,
        now: u64,
    ) -> BridgeResult<CommandTicket> {
        self.submit_internal(auth, None, request, now)
    }
    /// Submit fresh intent for the caller's captured selection. Both values must
    /// match the selected stream and the verified status used to prepare/encode
    /// this command; a mismatch returns `NotAvailable` without command writes.
    /// Use this for every fresh request from a captured selection, not retries:
    /// `retry_pending` must replay the original durable bytes unchanged.
    pub fn submit_for_selection(
        &mut self,
        auth: &ServerAssociation,
        expected_stream: &str,
        expected_context: u32,
        request: BridgeRequest,
        now: u64,
    ) -> BridgeResult<CommandTicket> {
        self.submit_internal(
            auth,
            Some((expected_stream, expected_context)),
            request,
            now,
        )
    }
    fn submit_internal(
        &mut self,
        auth: &ServerAssociation,
        expected_selection: Option<(&str, u32)>,
        request: BridgeRequest,
        now: u64,
    ) -> BridgeResult<CommandTicket> {
        let scope = self.check_owner(auth, now)?;
        if self.pending_command()?.is_some() {
            return Err(BridgeError::PendingCommand);
        }
        if self
            .db
            .query_row("SELECT COUNT(*) FROM commands", [], |r| r.get::<_, i64>(0))?
            >= MAX_COMMANDS
        {
            return Err(BridgeError::StorageFull);
        }
        let (stream, dir, process) = self.selected()?;
        let (status, _, _) = self.verified_status(&dir, &stream, Some(&process), now)?;
        if expected_selection.is_some_and(|(expected_stream, expected_context)| {
            expected_stream != stream || expected_context != status.context
        }) {
            return Err(BridgeError::NotAvailable);
        }
        let (_, session, attempt, _) = auth
            .bridge_scope(now)
            .map_err(|_| BridgeError::NotAuthorized)?;
        let operation = prepare(&status, &self.config.client, session, attempt, request, now)?;
        let previous: u32 = self.db.query_row(
            "SELECT COALESCE(MAX(seq),0) FROM commands WHERE stream=?",
            [&stream],
            |r| r.get(0),
        )?;
        let durable: u32 = self
            .db
            .query_row(
                "SELECT COALESCE((SELECT value FROM meta WHERE key=?),'0')",
                [format!("sequence:{stream}")],
                |r| r.get::<_, String>(0),
            )?
            .parse()
            .map_err(|_| BridgeError::InvalidData)?;
        let seq = status
            .last_command_seq
            .max(previous)
            .max(durable)
            .checked_add(1)
            .ok_or(BridgeError::StorageFull)?;
        let expires = now
            .checked_add(30_000)
            .filter(|v| *v <= i64::MAX as u64)
            .ok_or(BridgeError::InvalidConfiguration)?;
        let bytes = serde_json::to_vec(&Command {
            protocol: 1,
            nonce: status.nonce,
            client: self.config.client.clone(),
            seq,
            expires_at_ms: expires,
            context: status.context,
            operation,
        })
        .map_err(|_| BridgeError::InvalidData)?;
        if bytes.len() > MAX_COMMAND {
            return Err(BridgeError::InvalidRequest);
        }
        let digest = hash(&bytes);
        let account = auth
            .bridge_scope(now)
            .map_err(|_| BridgeError::NotAuthorized)?
            .0;
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO meta VALUES('owner',?)",
            [hash(account.as_bytes())],
        )?;
        tx.execute("INSERT INTO commands(stream,seq,scope,bytes,sha256,context,expires) VALUES(?,?,?,?,?,?,?)",params![stream,seq,scope,bytes,digest,status.context,expires as i64])?;
        let id = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![format!("sequence:{stream}"), seq.to_string()],
        )?;
        tx.commit()?;
        let ticket = CommandTicket {
            store_id: self.store_id.clone(),
            id,
            stream,
            seq,
            sha256: digest,
        };
        self.publish(&dir, &bytes)?;
        Ok(ticket)
    }
    /// Replays the original expiry/context/nonce/JSON bytes, even after expiry, so
    /// the producer can return its cached ACK or reject without another write.
    pub fn retry_pending(&mut self, auth: &ServerAssociation, now: u64) -> BridgeResult<Delivery> {
        let scope = self.check_owner(auth, now)?;
        let p = self.pending_command()?.ok_or(BridgeError::NotFound)?;
        let (stream, dir, process) = self.selected()?;
        if stream != p.ticket.stream {
            return Err(BridgeError::NotSelected);
        }
        let (status, _, _) = self.verified_status(&dir, &stream, Some(&process), now)?;
        let stored_scope: String = self.db.query_row(
            "SELECT scope FROM commands WHERE id=?",
            [p.ticket.id],
            |r| r.get(0),
        )?;
        if scope != stored_scope {
            return Err(BridgeError::NotAuthorized);
        }
        if let Some(r) = &status.last_response {
            self.accept_response(&stream, r)?;
        }
        if self.outcome(&p.ticket)?.is_some() {
            self.cleanup_temp(&dir, &stream);
            return Ok(Delivery::Acknowledged);
        }
        if p.ambiguous || status.last_command_seq > p.ticket.seq {
            self.db
                .execute("UPDATE commands SET ambiguous=1 WHERE id=?", [p.ticket.id])?;
            return Err(BridgeError::PendingCommand);
        }
        if !status.active || status.worker != WorkerState::Active {
            return Err(BridgeError::NotAvailable);
        }
        let bytes: Vec<u8> = self.db.query_row(
            "SELECT bytes FROM commands WHERE id=?",
            [p.ticket.id],
            |r| r.get(0),
        )?;
        if hash(&bytes) != p.ticket.sha256 {
            return Err(BridgeError::InvalidData);
        }
        self.publish(&dir, &bytes)
    }
    fn temp_name(&self) -> String {
        format!("companion-{}.tmp", hash(self.config.client.as_bytes()))
    }
    fn publish(&self, dir: &source::Directory, bytes: &[u8]) -> BridgeResult<Delivery> {
        match read_file(dir, "command.json", MAX_COMMAND) {
            Ok(existing) => {
                return if existing == bytes {
                    Ok(Delivery::AlreadyPresent)
                } else {
                    Err(BridgeError::CommandFileBusy)
                }
            }
            Err(BridgeError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let name = self.temp_name();
        let mut options = cap_std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        match dir.open_with(&name, &options) {
            Ok(mut file) => {
                file.write_all(bytes)
                    .map_err(BridgeError::DeliveryPending)?;
                file.sync_all().map_err(BridgeError::DeliveryPending)?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let partial = read_file(dir, &name, MAX_COMMAND)?;
                if partial != bytes {
                    let old = serde_json::from_slice::<Command>(&partial).ok();
                    let current = serde_json::from_slice::<Command>(bytes)
                        .map_err(|_| BridgeError::InvalidData)?;
                    let old_own_temp = old.is_some_and(|old| {
                        old.protocol == 1
                            && old.client == current.client
                            && old.nonce == current.nonce
                            && old.seq < current.seq
                    });
                    if !bytes.starts_with(&partial) && !old_own_temp {
                        return Err(BridgeError::CommandFileBusy);
                    }
                    dir.remove_file(&name)?;
                    let mut file = dir
                        .open_with(&name, &options)
                        .map_err(BridgeError::DeliveryPending)?;
                    file.write_all(bytes)
                        .map_err(BridgeError::DeliveryPending)?;
                    file.sync_all().map_err(BridgeError::DeliveryPending)?;
                }
            }
            Err(e) => return Err(BridgeError::DeliveryPending(e)),
        }
        // Atomic no-clobber publication of a fully synced regular file. Unlike a
        // replace-rename this cannot erase another client's command. NTFS supports
        // hard links; unsupported filesystems fail closed with the outbox retained.
        let delivery = match dir.hard_link(&name, dir, "command.json") {
            Ok(()) => Delivery::Published,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if read_file(dir, "command.json", MAX_COMMAND)? != bytes {
                    return Err(BridgeError::CommandFileBusy);
                }
                Delivery::AlreadyPresent
            }
            Err(e) => return Err(BridgeError::DeliveryPending(e)),
        };
        let _ = dir.remove_file(name);
        Ok(delivery)
    }
    fn cleanup_temp(&self, dir: &source::Directory, stream: &str) {
        if let Ok(bytes) = read_file(dir, &self.temp_name(), MAX_COMMAND) {
            if self.db.query_row("SELECT EXISTS(SELECT 1 FROM commands WHERE stream=? AND sha256=? AND outcome IS NOT NULL)",params![stream,hash(&bytes)],|r|r.get::<_,bool>(0)).unwrap_or(false) {let _=dir.remove_file(self.temp_name());}
        }
    }
    fn ticket_exists(&self, ticket: &CommandTicket) -> BridgeResult<bool> {
        if ticket.store_id != self.store_id {
            return Ok(false);
        }
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM commands WHERE id=? AND stream=? AND seq=? AND sha256=?)",
            params![ticket.id, ticket.stream, ticket.seq, ticket.sha256],
            |r| r.get(0),
        )?)
    }
    pub fn outcome(&self, ticket: &CommandTicket) -> BridgeResult<Option<CommandOutcome>> {
        if !self.ticket_exists(ticket)? {
            return Err(BridgeError::NotFound);
        }
        let s: Option<String> = self.db.query_row(
            "SELECT outcome FROM commands WHERE id=?",
            [ticket.id],
            |r| r.get(0),
        )?;
        s.map(|s| decode(&s)).transpose()
    }
    /// Recover outcomes after a host restart even when the caller lost its old
    /// in-memory tickets. ACK each only after the host persisted/handled it.
    pub fn completed_commands(&self, limit: usize) -> BridgeResult<Vec<CompletedCommand>> {
        let mut q=self.db.prepare("SELECT id,stream,seq,sha256,outcome FROM commands WHERE outcome IS NOT NULL ORDER BY id LIMIT ?")?;
        let rows = q
            .query_map([limit.min(64) as i64], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, u32>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        rows.into_iter()
            .map(|(id, stream, seq, sha256, outcome)| {
                Ok(CompletedCommand {
                    ticket: CommandTicket {
                        store_id: self.store_id.clone(),
                        id,
                        stream,
                        seq,
                        sha256,
                    },
                    outcome: decode(&outcome)?,
                })
            })
            .collect()
    }
    /// Delete an outcome only after its caller has persisted/displayed it. This
    /// does not reset the stream sequence high-water mark or resend any command.
    pub fn ack_outcome(&mut self, ticket: &CommandTicket) -> BridgeResult<()> {
        if !self.ticket_exists(ticket)? {
            return Err(BridgeError::NotFound);
        }
        if self.outcome(ticket)?.is_none() {
            return Err(BridgeError::PendingCommand);
        }
        self.db.execute(
            "DELETE FROM commands WHERE id=? AND outcome IS NOT NULL",
            [ticket.id],
        )?;
        Ok(())
    }
    /// The sole non-ACK resolution: the original process is provably gone or its
    /// PID was reused. An expired/slow/denied process is NOT proof of failure.
    pub fn close_ended_process_command(&mut self) -> BridgeResult<CommandTicket> {
        let p = self.pending_command()?.ok_or(BridgeError::NotFound)?;
        let stored: String = self.db.query_row(
            "SELECT process FROM streams WHERE stream=?",
            [&p.ticket.stream],
            |r| r.get(0),
        )?;
        let process: ProcessIdentity = decode(&stored)?;
        match self.verifier.inspect(process.pid, &self.config.executable) {
            Err(BridgeError::ProcessGone) => {}
            Ok(current) if current != process => {}
            Err(e) => return Err(e),
            _ => return Err(BridgeError::PendingCommand),
        }
        self.db.execute(
            "UPDATE commands SET outcome=? WHERE id=? AND outcome IS NULL",
            params![
                encode(&CommandOutcome::ProcessEndedUnconfirmed)?,
                p.ticket.id
            ],
        )?;
        Ok(p.ticket)
    }
    fn accept_response(&self, stream: &str, response: &BridgeResponse) -> BridgeResult<()> {
        accept_response(&self.db, stream, response)
    }
    pub fn observations(&self, limit: usize) -> BridgeResult<ObservationBatch> {
        let mut q = self
            .db
            .prepare("SELECT id,sha256,json FROM inbox ORDER BY id LIMIT ?")?;
        let rows = q
            .query_map([limit.min(64) as i64], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut observations = vec![];
        let mut receipt = vec![];
        for (id, digest, json) in rows {
            observations.push(StoredObservation {
                id,
                record: decode(&json)?,
                client: self.config.client.clone(),
            });
            receipt.push((id, digest));
        }
        Ok(ObservationBatch {
            store_id: self.store_id.clone(),
            observations,
            receipt,
        })
    }
    /// Receipt IDs cannot be reused. ACK releases only these persisted rows, not
    /// observations that arrived after the batch or a caller-supplied sequence.
    pub fn ack_observations(&mut self, batch: &ObservationBatch) -> BridgeResult<()> {
        if batch.store_id != self.store_id {
            return Err(BridgeError::NotAuthorized);
        }
        let tx = self.db.transaction()?;
        for (id, digest) in &batch.receipt {
            tx.execute(
                "DELETE FROM inbox WHERE id=? AND sha256=?",
                params![id, digest],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn quality(&self, stream: &str) -> BridgeResult<BridgeQuality> {
        let json: String = self.db.query_row(
            "SELECT quality FROM streams WHERE stream=?",
            [stream],
            |r| r.get(0),
        )?;
        decode(&json)
    }
    /// Keyset-paginated retained history, including ended/unselected streams.
    /// Limit is 1..=64 (the real stream-history cap); use ("",64) for the complete
    /// current history. Metadata can change after return. Ended/drained proof and
    /// ambiguity checks remain exclusively in `forget_ended_stream` and command APIs.
    pub fn retained_streams(
        &self,
        after_stream: &str,
        limit: usize,
    ) -> BridgeResult<Vec<RetainedBridgeStream>> {
        if limit == 0 || limit > MAX_STREAMS as usize {
            return Err(BridgeError::InvalidConfiguration);
        }
        let mut q=self.db.prepare("SELECT s.stream,s.offset,s.seen,s.last_seq,s.skipping,(SELECT COUNT(*) FROM inbox i WHERE i.stream=s.stream),(SELECT COUNT(*) FROM commands c WHERE c.stream=s.stream AND c.outcome IS NOT NULL),(SELECT seq FROM commands c WHERE c.stream=s.stream AND c.outcome IS NULL ORDER BY id LIMIT 1),EXISTS(SELECT 1 FROM commands c WHERE c.stream=s.stream AND c.outcome IS NULL AND c.ambiguous=1),EXISTS(SELECT 1 FROM meta WHERE key='selected' AND value=s.stream) FROM streams s WHERE s.stream>? ORDER BY s.stream LIMIT ?")?;
        let rows = q
            .query_map(params![after_stream, limit as i64], |r| {
                Ok(RetainedBridgeStream {
                    stream: r.get(0)?,
                    cursor_offset: r.get::<_, i64>(1)? as u64,
                    seen_bytes: r.get::<_, i64>(2)? as u64,
                    last_sequence: r.get::<_, i64>(3)? as u64,
                    skipping_oversized_line: r.get(4)?,
                    inbox_records: r.get(5)?,
                    completed_commands: r.get(6)?,
                    pending_command_seq: r.get(7)?,
                    pending_ambiguous: r.get(8)?,
                    selected: r.get(9)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }
    /// Release a historical stream slot only after its original process ended,
    /// and after the host persisted/ACKed its inbox and command outcomes. Export
    /// quality first if needed. This never deletes producer files/directories.
    pub fn forget_ended_stream(&mut self, stream: &str) -> BridgeResult<()> {
        let process: String = self.db.query_row(
            "SELECT process FROM streams WHERE stream=?",
            [stream],
            |r| r.get(0),
        )?;
        let process: ProcessIdentity = decode(&process)?;
        match self.verifier.inspect(process.pid, &self.config.executable) {
            Err(BridgeError::ProcessGone) => {}
            Ok(current) if current != process => {}
            Err(e) => return Err(e),
            _ => return Err(BridgeError::NotAvailable),
        }
        if self.db.query_row("SELECT EXISTS(SELECT 1 FROM inbox WHERE stream=?1 UNION ALL SELECT 1 FROM commands WHERE stream=?1)",[stream],|r|r.get::<_,bool>(0))? {return Err(BridgeError::RecordsPending);}
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM streams WHERE stream=?", [stream])?;
        tx.execute(
            "DELETE FROM meta WHERE (key='selected' AND value=?1) OR key=?2",
            params![stream, format!("sequence:{stream}")],
        )?;
        tx.commit()?;
        if self.selected.as_ref().is_some_and(|s| s.stream == stream) {
            self.selected = None;
        }
        Ok(())
    }
    /// Refresh status/ACKs and ingest a bounded journal portion. Backpressure keeps
    /// the unread cursor; drain/ACK the inbox before scheduling another busy step.
    pub fn poll_step(&mut self, now: u64, budget: BridgeBudget) -> BridgeResult<BridgeStep> {
        if budget.bytes < 64 * 1024
            || budget.bytes > 1024 * 1024
            || budget.lines == 0
            || budget.lines > 256
        {
            return Err(BridgeError::InvalidConfiguration);
        }
        let (stream, dir, process) = self.selected()?;
        let (status, _, status_bytes) = self.verified_status(&dir, &stream, Some(&process), now)?;
        if let Some(response) = &status.last_response {
            self.accept_response(&stream, response)?;
        }
        self.cleanup_temp(&dir, &stream);
        if let Some(p) = self.pending_command()? {
            if p.ticket.stream == stream && status.last_command_seq > p.ticket.seq {
                self.db
                    .execute("UPDATE commands SET ambiguous=1 WHERE id=?", [p.ticket.id])?;
            }
        }
        let mut quality = self.quality(&stream)?;
        quality.producer_dropped = quality.producer_dropped.max(status.dropped);
        quality.producer_rejected = quality.producer_rejected.max(status.rejected);
        quality.producer_write_errors = quality.producer_write_errors.max(status.write_errors);
        let mut step = BridgeStep {
            bytes_read: status_bytes,
            lines_read: 0,
            observations_added: 0,
            more_work: false,
            inbox_full: false,
            quality,
            status,
        };
        // Status has its own fixed 128 KiB ceiling; `budget.bytes` is the additional
        // journal-read ceiling, reported together in bytes_read.
        let before = step.quality.clone();
        let result = self.consume(&stream, &dir, now, budget, &mut step);
        if let Err(e) = &result {
            step.quality = before;
            if matches!(e, BridgeError::Io(_) | BridgeError::InvalidData) {
                step.quality.source_read_errors = step.quality.source_read_errors.saturating_add(1);
            }
        }
        let json = encode(&step.quality)?;
        self.db.execute(
            "UPDATE streams SET quality=? WHERE stream=? AND quality<>?",
            params![json, stream, json],
        )?;
        result?;
        Ok(step)
    }
    fn consume(
        &mut self,
        stream: &str,
        dir: &source::Directory,
        now: u64,
        budget: BridgeBudget,
        step: &mut BridgeStep,
    ) -> BridgeResult<()> {
        let (mut offset, tail, old_identity, seen, mut last_seq, mut skipping): (
            u64,
            String,
            String,
            u64,
            u64,
            bool,
        ) = self.db.query_row(
            "SELECT offset,tail,identity,seen,last_seq,skipping FROM streams WHERE stream=?",
            [stream],
            |r| {
                Ok((
                    r.get::<_, i64>(0)? as u64,
                    r.get(1)?,
                    r.get(2)?,
                    r.get::<_, i64>(3)? as u64,
                    r.get::<_, i64>(4)? as u64,
                    r.get(5)?,
                ))
            },
        )?;
        let source = source::Source {
            directory: dir.clone(),
            name: "events.jsonl".into(),
            path: PathBuf::from("events.jsonl"),
        };
        let mut f = match source.open() {
            Ok(f) => f,
            Err(crate::Error::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
                if !old_identity.is_empty() {
                    step.quality.missing_sources = step.quality.missing_sources.saturating_add(1);
                    step.quality.unread_bytes_lost = step
                        .quality
                        .unread_bytes_lost
                        .saturating_add(seen.saturating_sub(offset));
                    self.db.execute("UPDATE streams SET offset=0,tail='',identity='',seen=0,skipping=0,quality=? WHERE stream=?",params![encode(&step.quality)?,stream])?;
                }
                return Ok(());
            }
            Err(crate::Error::Io(e)) => return Err(e.into()),
            Err(_) => return Err(BridgeError::InvalidData),
        };
        let len = f.metadata()?.len();
        if len > MAX_JOURNAL {
            return Err(BridgeError::InvalidData);
        }
        let identity = source::identity(&f).map_err(|_| BridgeError::InvalidData)?;
        let mut read = 0;
        let mut check = [0u8; 64];
        let mut reset =
            len < offset || len < seen || (!old_identity.is_empty() && old_identity != identity);
        if !reset && offset > 0 {
            let n = offset.min(64) as usize;
            f.seek(SeekFrom::Start(offset - n as u64))?;
            f.read_exact(&mut check[..n])?;
            read += n;
            reset = hash(&check[..n]) != tail;
        }
        if reset {
            step.quality.source_resets = step.quality.source_resets.saturating_add(1);
            step.quality.unread_bytes_lost = step
                .quality
                .unread_bytes_lost
                .saturating_add(seen.saturating_sub(offset));
            offset = 0;
            skipping = false;
        }
        f.seek(SeekFrom::Start(offset))?;
        let allowed = budget.bytes - read - 64;
        let mut bytes = vec![0; allowed];
        let n = f.read(&mut bytes)?;
        read += n;
        bytes.truncate(n);
        if n == 0 && !reset && !old_identity.is_empty() && seen == len {
            step.bytes_read += read;
            return Ok(());
        }
        let tx = self.db.transaction()?;
        let mut count: i64 = tx.query_row("SELECT COUNT(*) FROM inbox", [], |r| r.get(0))?;
        let mut consumed = 0;
        for part in bytes.split_inclusive(|b| *b == b'\n') {
            if step.lines_read >= budget.lines {
                break;
            }
            let complete = part.last() == Some(&b'\n');
            if skipping {
                consumed += part.len();
                if complete {
                    skipping = false;
                    step.lines_read += 1;
                }
                continue;
            }
            if part.len() - usize::from(complete) > MAX_LINE {
                step.quality.oversized_lines = step.quality.oversized_lines.saturating_add(1);
                consumed += part.len();
                skipping = !complete;
                if complete {
                    step.lines_read += 1;
                }
                continue;
            }
            if !complete {
                break;
            }
            let record = match BridgeRecord::parse(&part[..part.len() - 1], stream, now) {
                Ok(r) => r,
                Err(_) => {
                    step.quality.invalid_lines = step.quality.invalid_lines.saturating_add(1);
                    step.lines_read += 1;
                    consumed += part.len();
                    continue;
                }
            };
            let json = encode(&record)?;
            let digest = hash(json.as_bytes());
            let old: Option<String> = tx
                .query_row(
                    "SELECT sha256 FROM inbox WHERE stream=? AND seq=?",
                    params![stream, record.seq as i64],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(old) = old {
                if old != digest {
                    step.quality.conflicting_records =
                        step.quality.conflicting_records.saturating_add(1);
                }
            } else if record.seq <= last_seq {
                step.quality.unverifiable_duplicates =
                    step.quality.unverifiable_duplicates.saturating_add(1);
            } else {
                if count >= MAX_INBOX {
                    step.inbox_full = true;
                    break;
                }
                if record.seq > last_seq.saturating_add(1) {
                    step.quality.sequence_gaps = step
                        .quality
                        .sequence_gaps
                        .saturating_add(record.seq - last_seq - 1);
                }
                if let Some(response) = record.response() {
                    accept_response(&tx, stream, &response)?;
                }
                tx.execute(
                    "INSERT INTO inbox(stream,seq,sha256,json) VALUES(?,?,?,?)",
                    params![stream, record.seq as i64, digest, json],
                )?;
                count += 1;
                step.observations_added += 1;
                last_seq = record.seq;
            }
            step.lines_read += 1;
            consumed += part.len();
        }
        offset += consumed as u64;
        let tail_len = offset.min(64) as usize;
        f.seek(SeekFrom::Start(offset - tail_len as u64))?;
        f.read_exact(&mut check[..tail_len])?;
        read += tail_len;
        tx.execute("UPDATE streams SET offset=?,tail=?,identity=?,seen=?,last_seq=?,skipping=?,quality=? WHERE stream=?",params![offset as i64,hash(&check[..tail_len]),identity,len as i64,last_seq as i64,skipping,encode(&step.quality)?,stream])?;
        tx.commit()?;
        step.bytes_read += read;
        step.more_work =
            !step.inbox_full && len > offset && (n == allowed || step.lines_read >= budget.lines);
        Ok(())
    }
}
fn stream_name(s: &str) -> bool {
    s.split_once('-').is_some_and(|(pid, nonce)| {
        pid.parse::<u32>()
            .is_ok_and(|p| p > 0 && p.to_string() == pid)
            && nonce.len() == 32
            && nonce.bytes().all(|b| b.is_ascii_hexdigit())
    })
}
fn prepare(
    status: &BridgeStatus,
    client: &str,
    session: &str,
    attempt: &str,
    request: BridgeRequest,
    now: u64,
) -> BridgeResult<Operation> {
    if !status.active || status.worker != WorkerState::Active {
        return Err(BridgeError::NotAvailable);
    }
    if status.pending_command_seq.is_some() {
        return Err(BridgeError::PendingCommand);
    }
    let pairing = status.pairing.as_ref();
    let owned = pairing.is_some_and(|p| p.client == client);
    let bound = pairing.is_some_and(|p| {
        p.client == client
            && p.session == session
            && p.attempt == attempt
            && p.context == status.context
    });
    let live = matches!(status.phase, Phase::Lobby | Phase::Game)
        && status.context > 0
        && status.snapshot.is_some()
        && now.saturating_sub(status.snapshot_at_ms) <= 15_000;
    let own = matches!(request, BridgeRequest::OwnSlot(_));
    Ok(match request {
        BridgeRequest::Pair => {
            if pairing.is_some() || !live {
                return Err(BridgeError::NotAvailable);
            }
            Operation::Pair {
                session: session.into(),
                attempt: attempt.into(),
            }
        }
        BridgeRequest::BindAttempt => {
            if !owned || !live {
                return Err(BridgeError::NotAvailable);
            }
            Operation::BindAttempt {
                session: session.into(),
                attempt: attempt.into(),
            }
        }
        BridgeRequest::Unpair => {
            if !owned || pairing.is_none_or(|p| p.session != session || p.attempt != attempt) {
                return Err(BridgeError::NotAuthorized);
            }
            Operation::Unpair {}
        }
        BridgeRequest::Snapshot => {
            if !bound {
                return Err(BridgeError::NotAuthorized);
            }
            Operation::Snapshot {}
        }
        BridgeRequest::MoveSeat(m) => {
            let snapshot = status.snapshot.as_ref().ok_or(BridgeError::NotEditable)?;
            let seat = snapshot.slots.iter().find(|p| p.slot == m.slot);
            if !bound
                || !status.capabilities.move_seat
                || status.phase != Phase::Lobby
                || (snapshot.host && !snapshot.editable)
                || !snapshot.in_session
                || snapshot.truncated
                || now.saturating_sub(status.snapshot_at_ms) > EDITABLE_MS
                || m.expected_context != status.context
                || m.expected_revision != status.revision
                || m.revision <= m.expected_revision
                || snapshot.local_player != Some(i32::from(m.slot))
                || seat.is_none_or(|p| {
                    p.human != Some(true)
                        || p.connected != Some(true)
                        || p.ready != Some(false)
                        || p.network_id.as_deref() != Some(m.network_id.as_str())
                })
            {
                return Err(BridgeError::NotEditable);
            }
            if m.to > 63 || !token(&m.network_id) {
                return Err(BridgeError::InvalidRequest);
            }
            Operation::MoveSeat {
                expected_revision: m.expected_revision,
                revision: m.revision,
                slot: m.slot,
                network_id: m.network_id,
                to: m.to,
            }
        }
        BridgeRequest::Apply(a) | BridgeRequest::OwnSlot(a) => {
            let snapshot = status.snapshot.as_ref().ok_or(BridgeError::NotEditable)?;
            if !bound
                || status.phase != Phase::Lobby
                || (!own && (!snapshot.host || !snapshot.editable))
                || (own
                    && (!status.capabilities.own_slot
                        || snapshot.host
                        || !a.settings.is_empty()
                        || a.slots.len() != 1))
                || !snapshot.in_session
                || snapshot.truncated
                || now.saturating_sub(status.snapshot_at_ms) > EDITABLE_MS
                || a.expected_context != status.context
                || a.expected_revision != status.revision
                || a.revision <= a.expected_revision
            {
                return Err(BridgeError::NotEditable);
            }
            if a.settings.len() > status.capabilities.max_settings() || a.slots.len() > 16 {
                return Err(BridgeError::InvalidRequest);
            }
            // The game checks the other values once the new preset and map are in place.
            let reshapes = status.capabilities.whole_lobby
                && a.settings.iter().any(|s| reshapes_lobby(&s.parameter));
            for (i, s) in a.settings.iter().enumerate() {
                if !SETTINGS.contains(&s.parameter.as_str())
                    || !s.value.valid()
                    || a.settings[..i].iter().any(|p| p.parameter == s.parameter)
                    || !status.capabilities.apply_parameters.contains(&s.parameter)
                {
                    return Err(BridgeError::InvalidRequest);
                }
                if reshapes {
                    continue;
                }
                let d = snapshot
                    .definitions
                    .iter()
                    .find(|d| d.parameter == s.parameter && d.available && d.writable)
                    .ok_or(BridgeError::NotEditable)?;
                if (!d.values.is_empty()
                    && !d.values.contains(&s.value)
                    && !(d.truncated && status.capabilities.snapshot == "draft_v1"))
                    || matches!(&s.value,Scalar::Int(n) if d.minimum.is_some_and(|m|*n<m)||d.maximum.is_some_and(|m|*n>m))
                {
                    return Err(BridgeError::InvalidRequest);
                }
            }
            for (i, s) in a.slots.iter().enumerate() {
                if s.slot > 63
                    || s.team.is_some_and(|t| !(-1..=63).contains(&t))
                    || (s.team.is_none() && s.leader.is_none())
                    || s.leader
                        .as_ref()
                        .is_some_and(|l| !token(l) || !l.starts_with("LEADER_"))
                    || s.network_id.as_ref().is_some_and(|id| !token(id))
                    || a.slots[..i].iter().any(|p| p.slot == s.slot)
                {
                    return Err(BridgeError::InvalidRequest);
                }
                if !status.capabilities.supports_slot_patches()
                    && (s.team.is_none() || s.leader.is_none() || s.team == Some(-1))
                {
                    return Err(BridgeError::NotAvailable);
                }
                let observed = snapshot
                    .slots
                    .iter()
                    .find(|p| p.slot == s.slot)
                    .ok_or(BridgeError::InvalidRequest)?;
                if own
                    && (observed.human != Some(true)
                        || observed.status != Some(3)
                        || snapshot.local_player != Some(s.slot as i32)
                        || observed.ready != Some(false)
                        || observed.connected != Some(true))
                {
                    return Err(BridgeError::NotEditable);
                }
                if observed.network_id != s.network_id
                    || (s.network_id.is_none() && observed.human != Some(false))
                {
                    return Err(BridgeError::InvalidRequest);
                }
                let changed = s.team.is_some_and(|t| Some(t as i32) != observed.team)
                    || s.leader
                        .as_ref()
                        .is_some_and(|l| Some(l) != observed.leader.as_ref());
                if changed
                    && (observed.human != Some(false)
                        && snapshot.local_player != Some(s.slot as i32))
                {
                    return Err(BridgeError::NotEditable);
                }
            }
            if own {
                return Ok(Operation::OwnSlot {
                    expected_revision: a.expected_revision,
                    revision: a.revision,
                    slots: a.slots,
                });
            }
            Operation::Apply {
                expected_revision: a.expected_revision,
                revision: a.revision,
                settings: a.settings,
                slots: a.slots,
            }
        }
    })
}
fn accept_response(db: &Connection, stream: &str, r: &BridgeResponse) -> BridgeResult<()> {
    if !r.valid() {
        return Err(BridgeError::InvalidData);
    }
    let row: Option<(i64, Vec<u8>, Option<String>, String)> = db
        .query_row(
            "SELECT id,bytes,outcome,scope FROM commands WHERE stream=? AND seq=?",
            params![stream, r.command_seq],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((id, bytes, old, scope)) = row else {
        return Ok(());
    };
    let (_, session, attempt, _): (String, String, String, u64) = decode(&scope)?;
    let c: Command = serde_json::from_slice(&bytes).map_err(|_| BridgeError::InvalidData)?;
    let binding = r.association.as_ref().is_some_and(|p| {
        p.client == c.client
            && p.context == c.context
            && p.session == session
            && p.attempt == attempt
    });
    let valid = match (&c.operation, &r.code) {
        (
            Operation::Pair { session, attempt } | Operation::BindAttempt { session, attempt },
            ResponseCode::Paired,
        ) => {
            binding
                && r.context == c.context
                && r.association
                    .as_ref()
                    .is_some_and(|p| &p.session == session && &p.attempt == attempt)
        }
        (Operation::Unpair {}, ResponseCode::Unpaired) => {
            r.context == c.context && r.association.is_none()
        }
        (Operation::Snapshot {}, ResponseCode::Snapshot) => binding && r.context == c.context,
        (
            Operation::Apply { revision, .. }
            | Operation::OwnSlot { revision, .. }
            | Operation::MoveSeat { revision, .. },
            ResponseCode::Executed,
        ) => binding && r.context == c.context && r.revision == *revision,
        (
            _,
            ResponseCode::Paired
            | ResponseCode::Unpaired
            | ResponseCode::Snapshot
            | ResponseCode::Executed,
        ) => false,
        _ => true,
    };
    if !valid {
        return Err(BridgeError::InvalidData);
    }
    let outcome = encode(&CommandOutcome::Acknowledged(Box::new(r.clone())))?;
    if let Some(old) = old {
        if old != outcome {
            return Err(BridgeError::InvalidData);
        }
        return Ok(());
    }
    db.execute(
        "UPDATE commands SET outcome=? WHERE id=? AND outcome IS NULL",
        params![outcome, id],
    )?;
    Ok(())
}
