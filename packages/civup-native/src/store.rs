use crate::{files, games, journal, pack, source, Error, Issue, Result, StepReport};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const MAX_PENDING: usize = 128;
pub(crate) const MAX_UPLOADS: i64 = 16384;
/// Save files remembered before those that are gone are forgotten, and how many more until the next time.
const SEEN_LIMIT: i64 = 4096;
const SEEN_STEP: i64 = 512;
const DISK_RETRY_MS: u64 = 60_000;
const COPY_CHUNK: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct Config {
    /// Only paths explicitly selected/confirmed by the player. No recursive discovery.
    pub save_directories: Vec<PathBuf>,
    pub journal_directories: Vec<PathBuf>,
    pub max_archive_bytes: u64,
    pub max_save_bytes: u64,
    pub stable_for_ms: u64,
    pub auto_upload: bool,
    /// Which server's match links and queued uploads this store works with.
    pub server: String,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            save_directories: vec![],
            journal_directories: vec![],
            max_archive_bytes: 2 * 1024 * 1024 * 1024,
            max_save_bytes: 512 * 1024 * 1024,
            stable_for_ms: 1500,
            auto_upload: false,
            server: String::new(),
        }
    }
}
/// Saves the application still needs, on top of what the store protects itself.
#[derive(Debug, Default, Clone)]
pub struct Keep {
    pub hashes: HashSet<String>,
    /// Sessions whose linked saves all stay.
    pub sessions: HashSet<String>,
    /// Saves and sessions an unfinished upload holds.
    pub pending_hashes: HashSet<String>,
    pub pending_sessions: HashSet<String>,
    /// A queued match whose newest save is older than this is stale.
    pub stale_before: u64,
}
/// Saves that stay or go together: a game's, or before they are in one, a match's or one save.
#[derive(Default)]
pub(crate) struct Droppable {
    pub(crate) game: Option<i64>,
    hashes: Vec<String>,
    bytes: u64,
    newest: u64,
    held: bool,
    /// Still waiting to be uploaded, so it goes after every other game.
    stale: bool,
}
#[derive(Debug, Clone, Copy)]
pub struct Budget {
    pub entries: usize,
    pub bytes: usize,
    pub lines: usize,
}
impl Default for Budget {
    fn default() -> Self {
        Self {
            entries: 64,
            bytes: 512 * 1024,
            lines: 256,
        }
    }
}
impl Budget {
    fn valid(self) -> bool {
        self.entries > 0
            && self.entries <= 256
            && self.bytes >= 16 * 1024
            && self.bytes <= 4 * 1024 * 1024
            && self.lines > 0
            && self.lines <= 2048
    }
}

/// Construct ONLY from a server response checked by the native authenticated client.
/// What goes in front of everything stored for a server. Older records have none.
pub(crate) fn tag(server: &str) -> String {
    if server.is_empty() {
        String::new()
    } else {
        format!("{server}/")
    }
}
/// SQL for a column holding something of the server whose tag is `?1`.
pub(crate) fn ours(column: &str) -> String {
    format!("substr({column},1,length(?1))=?1 AND instr(substr({column},length(?1)+1),'/')=0")
}

/// Not Deserialize: never expose this constructor as a raw webview command.
#[derive(Debug, Clone)]
pub struct ServerAssociation {
    account: String,
    session: String,
    attempt: String,
    revision: u64,
    expires_at_ms: u64,
    save_after_ms: Option<u64>,
}
impl ServerAssociation {
    pub(crate) fn bridge_scope(&self, now_ms: u64) -> Result<(&str, &str, &str, u64)> {
        if self.expires_at_ms <= now_ms {
            return Err(Error::NotAuthorized);
        }
        Ok((&self.account, &self.session, &self.attempt, self.revision))
    }
    pub fn from_authenticated_server(
        account: String,
        session: String,
        attempt: String,
        revision: u64,
        expires_at_ms: u64,
    ) -> Result<Self> {
        if [&account, &session, &attempt]
            .iter()
            .any(|s| s.is_empty() || s.len() > 128 || s.chars().any(char::is_control))
            || revision > i64::MAX as u64
            || expires_at_ms > i64::MAX as u64
        {
            return Err(Error::NotAuthorized);
        }
        Ok(Self {
            account,
            session,
            attempt,
            revision,
            expires_at_ms,
            save_after_ms: None,
        })
    }
    /// Keeps what is queued for one server apart from every other's.
    pub fn on(mut self, server: &str) -> Self {
        self.account.insert_str(0, &tag(server));
        self
    }
    pub fn starting_after(mut self, after_ms: u64) -> Self {
        self.save_after_ms = Some(after_ms);
        self
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Artifact {
    pub sha256: String,
    pub bytes: u64,
    pub captured_at_ms: u64,
    pub kind: String,
    pub available: bool,
}
#[derive(Debug, Clone, Serialize)]
pub struct Status {
    pub recording: bool,
    pub archive_bytes: u64,
    pub database_bytes: u64,
    pub artifacts: usize,
    pub pending_uploads: usize,
    pub pending_copies: usize,
    pub staging_bytes: u64,
    pub reserved_bytes: u64,
}
#[derive(Debug, Clone, Serialize)]
pub struct Upload {
    pub id: i64,
    pub sha256: String,
    pub bytes: u64,
    pub session: String,
    pub attempt: String,
    pub revision: u64,
    pub idempotency_key: String,
    pub failures: u32,
    pub kind: String,
}

struct Scanner {
    directory: PathBuf,
    journal: bool,
    entries: Option<cap_std::fs::ReadDir>,
    handle: Option<source::Directory>,
    /// A folder Civ makes when it first needs it.
    optional: bool,
    primed: bool,
    done: bool,
}
struct CopyJob {
    source: source::Source,
    size: u64,
    stamp: String,
    // A null timestamp keeps single-player saves out of both automatic linking queries.
    linkable_modified_ms: Option<u64>,
    offset: u64,
    hash: Sha256,
    association: Option<ServerAssociation>,
}

/// The disk or the database has no space left. SQLite's own errors arrive as `StorageFull`.
fn disk_full(error: &Error) -> bool {
    matches!(error, Error::StorageFull)
        || matches!(error, Error::Io(e) if e.kind() == std::io::ErrorKind::StorageFull)
}
fn modified_ms(stamp: &str) -> Option<u64> {
    let nanoseconds = stamp.split(':').nth(1)?.parse::<u128>().ok()?;
    u64::try_from(nanoseconds / 1_000_000).ok()
}

pub struct CaptureStore {
    pub(crate) db: Connection,
    pub(crate) root: PathBuf,
    pub(crate) blob_directory: source::Directory,
    /// The bytes of the logs and analyses, as last measured.
    extra: u64,
    _lock: File,
    pub(crate) config: Config,
    recording: bool,
    association: Option<ServerAssociation>,
    scanners: VecDeque<Scanner>,
    jobs: VecDeque<CopyJob>,
    cursor_prune_after: String,
    candidate_prune_after: String,
    maintenance_tick: u8,
    /// Unreadable loose saves get another packing attempt when the store reopens.
    pub(crate) pack_later: HashSet<String>,
    pub(crate) retried: HashSet<String>,
    /// Saves the budget had no room for, with the file version and size refused.
    pub(crate) refused: HashMap<PathBuf, (String, u64)>,
    /// How many remembered save files make it time to forget those that are gone.
    forget_at: i64,
    disk_retry_ms: u64,
    pub(crate) changes: u64,
    /// Saves may be waiting to be put into games.
    pub(crate) unread: bool,
    #[cfg(test)]
    pub(crate) other_compressor: bool,
    #[cfg(test)]
    pub(crate) write_error: Option<fn() -> Error>,
}

fn stamp(file: &File) -> Result<String> {
    let metadata = file.metadata()?;
    Ok(format!(
        "{}:{}:{}",
        metadata.len(),
        metadata
            .modified()?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        source::identity(file)?
    ))
}
/// Missing from a folder that can be read, unlike a file on an unplugged drive.
fn gone(path: &Path) -> bool {
    matches!(path.try_exists(), Ok(false))
        && path.parent().is_some_and(|dir| fs::read_dir(dir).is_ok())
}
fn key(path: &Path) -> Result<&str> {
    path.to_str().ok_or(Error::InvalidConfiguration)
}
pub(crate) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(crate) fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn upload_ticket(r: &rusqlite::Row<'_>, auth: &ServerAssociation) -> rusqlite::Result<Upload> {
    let hash: String = r.get(1)?;
    Ok(Upload {
        id: r.get(0)?,
        sha256: hash.clone(),
        bytes: r.get::<_, i64>(2)? as u64,
        session: r.get(3)?,
        attempt: r.get(4)?,
        revision: r.get::<_, i64>(5)? as u64,
        failures: r.get(6)?,
        kind: r.get(7)?,
        idempotency_key: digest(
            serde_json::json!([
                hash,
                auth.account,
                auth.session,
                auth.attempt,
                auth.revision
            ])
            .to_string()
            .as_bytes(),
        ),
    })
}

pub struct ArchiveCopy {
    root: PathBuf,
    made: Vec<PathBuf>,
}
impl ArchiveCopy {
    pub fn discard(self) {
        for path in self.made {
            let _ = fs::remove_file(path);
        }
        files::remove_empty(&self.root);
    }
}

impl CaptureStore {
    /// Opens a private app-owned archive; concurrent open is rejected, not silently shared.
    pub fn open(root: PathBuf, config: Config) -> Result<Self> {
        if config.save_directories.len() + config.journal_directories.len() > 8
            || config.max_archive_bytes == 0
            || config.max_archive_bytes > i64::MAX as u64
            || config.max_save_bytes == 0
            || config.max_save_bytes > config.max_archive_bytes
            || config.stable_for_ms < 1
        {
            return Err(Error::InvalidConfiguration);
        }
        fs::create_dir_all(&root)?;
        let root = fs::canonicalize(root)?;
        let lock = files::lock(&root)?;
        fs::create_dir_all(root.join("blobs"))?;
        fs::create_dir_all(root.join("staging"))?;
        fs::create_dir_all(root.join("packs"))?;
        let database_path = root.join("capture.sqlite3");
        if fs::metadata(&database_path).is_ok_and(|m| m.len() > 1024 * 1024 * 1024) {
            return Err(Error::StorageFull);
        }
        let db = Connection::open(database_path)?;
        if db.query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0))? != 4096 {
            return Err(Error::InvalidConfiguration);
        }
        if db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? > 2 {
            return Err(Error::InvalidConfiguration);
        }
        db.busy_timeout(std::time::Duration::from_millis(100))?;
        // A database made anew beside saves is a lost one, noted until it has been rebuilt.
        let indexed = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='artifacts')",
            [],
            |r| r.get::<_, bool>(0),
        )?;
        if !indexed {
            db.execute_batch("BEGIN; CREATE TABLE IF NOT EXISTS metrics(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
                INSERT OR IGNORE INTO metrics VALUES('rebuild_pending',1); COMMIT;")?;
        }
        db.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA max_page_count=262144;
            CREATE TABLE IF NOT EXISTS move_source(folder TEXT PRIMARY KEY, db_id TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS removed_saves(hash TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS removed_logs(hash TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS moved_logs(path TEXT PRIMARY KEY,bytes INTEGER NOT NULL,hash TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS approved_copy(id INTEGER PRIMARY KEY CHECK(id=1),folder TEXT,lock_id TEXT,manifest TEXT);
            CREATE TABLE IF NOT EXISTS artifacts(hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, captured INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'save', modified INTEGER);
            CREATE TABLE IF NOT EXISTS candidates(path TEXT PRIMARY KEY, stamp TEXT NOT NULL, size INTEGER NOT NULL, seen INTEGER NOT NULL, captured TEXT, association TEXT);
            CREATE TABLE IF NOT EXISTS copies(path TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS uploads(id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL REFERENCES artifacts(hash) ON DELETE CASCADE,
                account TEXT NOT NULL, session TEXT NOT NULL, attempt TEXT NOT NULL, revision INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
                next_retry INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, UNIQUE(hash,account,session,attempt,revision));
            CREATE TABLE IF NOT EXISTS cursors(path TEXT PRIMARY KEY, offset INTEGER NOT NULL, tail TEXT NOT NULL, stream TEXT, last_seq INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0, skipping INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS observations(stream TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY(stream,seq));
            CREATE TABLE IF NOT EXISTS stream_metadata(stream TEXT NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(stream,kind));
            CREATE TABLE IF NOT EXISTS gaps(stream TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY(stream,first,last));
            CREATE TABLE IF NOT EXISTS metrics(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS notices(id INTEGER PRIMARY KEY, kind TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS doomed(path TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS source_identities(path TEXT PRIMARY KEY, stamp TEXT NOT NULL, captured TEXT, association TEXT);
            CREATE TABLE IF NOT EXISTS quality(source TEXT NOT NULL, generation INTEGER NOT NULL, stream TEXT, invalid INTEGER NOT NULL DEFAULT 0, conflicts INTEGER NOT NULL DEFAULT 0, resets INTEGER NOT NULL DEFAULT 0, oversize INTEGER NOT NULL DEFAULT 0, producer_loss INTEGER NOT NULL DEFAULT 0, missing INTEGER NOT NULL DEFAULT 0, unread_lost INTEGER NOT NULL DEFAULT 0, read_errors INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(source,generation));
            INSERT INTO metrics(key,value) SELECT 'observation_count',COUNT(*) FROM observations WHERE true ON CONFLICT(key) DO UPDATE SET value=excluded.value;
            CREATE TRIGGER IF NOT EXISTS observation_count_add AFTER INSERT ON observations BEGIN UPDATE metrics SET value=value+1 WHERE key='observation_count'; END;
            CREATE TRIGGER IF NOT EXISTS observation_count_remove AFTER DELETE ON observations BEGIN UPDATE metrics SET value=value-1 WHERE key='observation_count'; END;")?;
        // Migrate development v1 without trusting reusable row IDs as receipts.
        let sql: String = db.query_row(
            "SELECT sql FROM sqlite_master WHERE name='uploads'",
            [],
            |r| r.get(0),
        )?;
        if !sql.contains("AUTOINCREMENT") {
            db.execute_batch("BEGIN IMMEDIATE; ALTER TABLE uploads RENAME TO uploads_v1;
                CREATE TABLE uploads(id INTEGER PRIMARY KEY AUTOINCREMENT,hash TEXT NOT NULL REFERENCES artifacts(hash) ON DELETE CASCADE,account TEXT NOT NULL,session TEXT NOT NULL,attempt TEXT NOT NULL,revision INTEGER NOT NULL,failures INTEGER NOT NULL DEFAULT 0,next_retry INTEGER NOT NULL DEFAULT 0,done INTEGER NOT NULL DEFAULT 0,UNIQUE(hash,account,session,attempt,revision));
                INSERT INTO uploads SELECT * FROM uploads_v1; DROP TABLE uploads_v1; COMMIT;")?;
        }
        let has_size = db
            .prepare("PRAGMA table_info(cursors)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .any(|v| v.is_ok_and(|s| s == "seen_bytes"));
        if !has_size {
            db.execute_batch(
                "ALTER TABLE cursors ADD COLUMN seen_bytes INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        let has_identity = db
            .prepare("PRAGMA table_info(cursors)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .any(|v| v.is_ok_and(|s| s == "identity"));
        if !has_identity {
            db.execute_batch("ALTER TABLE cursors ADD COLUMN identity TEXT NOT NULL DEFAULT '';")?;
        }
        let has_modified = db
            .prepare("PRAGMA table_info(artifacts)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .any(|v| v.is_ok_and(|s| s == "modified"));
        if !has_modified {
            db.execute("ALTER TABLE artifacts ADD COLUMN modified INTEGER", [])?;
        }
        db.execute_batch("INSERT OR IGNORE INTO source_identities SELECT path,stamp,captured,association FROM candidates; PRAGMA user_version=2;")?;
        games::open(&db)?;
        db.execute_batch(pack::SCHEMA)?;
        db.execute_batch(
            "CREATE INDEX IF NOT EXISTS source_identities_captured ON source_identities(captured)",
        )?;
        // At most one stage per bounded candidate. A process restart discards partial
        // copies and hashes them afresh; no serialized SHA state or partial blob is trusted.
        for entry in fs::read_dir(root.join("staging"))?.take(MAX_PENDING + 1) {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let ours = name
                .strip_suffix(".part")
                .is_some_and(|stem| stem.starts_with("civup-") || valid_hash(stem));
            if ours && entry.file_type()?.is_file() {
                fs::remove_file(entry.path())?;
            }
        }
        db.execute("DELETE FROM copies", [])?;
        // Civ moves a game's autosaves into `prev` when the next one starts.
        let saves = config.save_directories.iter().flat_map(|folder| {
            let auto = folder
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("auto"));
            [
                Some((folder.clone(), false, false)),
                auto.then(|| (folder.join("prev"), false, true)),
            ]
        });
        let scanners = saves
            .flatten()
            .chain(
                config
                    .journal_directories
                    .iter()
                    .map(|folder| (folder.clone(), true, false)),
            )
            .map(|(directory, journal, optional)| Scanner {
                entries: None,
                handle: source::directory(&directory).ok(),
                directory,
                journal,
                optional,
                primed: false,
                done: false,
            })
            .collect();
        let blob_directory = source::directory(&root.join("blobs"))?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS pack_retry(hash TEXT PRIMARY KEY REFERENCES artifacts(hash) ON DELETE CASCADE)")?;
        let retried = db
            .prepare("SELECT hash FROM pack_retry")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut store = Self {
            retried,
            db,
            root,
            blob_directory,
            extra: 0,
            _lock: lock,
            config,
            recording: false,
            association: None,
            scanners,
            jobs: VecDeque::new(),
            cursor_prune_after: String::new(),
            candidate_prune_after: String::new(),
            maintenance_tick: 0,
            pack_later: HashSet::new(),
            refused: HashMap::new(),
            forget_at: SEEN_LIMIT,
            disk_retry_ms: 0,
            changes: 0,
            unread: true,
            #[cfg(test)]
            other_compressor: false,
            #[cfg(test)]
            write_error: None,
        };
        if store.metric("rebuild_pending")? {
            store.rebuild_index()?;
        }
        store.finish_removals()?;
        store.measure();
        Ok(store)
    }
    /// Takes a save from elsewhere, dated when it was written. Recording never sees it as new.
    pub fn import_save(&mut self, bytes: &[u8], at_ms: u64) -> Result<String> {
        let hash = digest(bytes);
        let mut staged = tempfile::Builder::new()
            .prefix("civup-")
            .suffix(".part")
            .tempfile_in(self.root.join("staging"))?;
        staged.write_all(bytes)?;
        staged.as_file().sync_all()?;
        let staged = staged
            .into_temp_path()
            .keep()
            .map_err(|e| Error::Io(e.error))?;
        self.keep_save(&hash, &staged)?;
        self.db.execute(
            "INSERT OR IGNORE INTO artifacts(hash,bytes,captured,modified) VALUES(?1,?2,?3,?3)",
            params![hash, bytes.len() as i64, at_ms as i64],
        )?;
        Ok(hash)
    }
    pub fn set_auto_upload(&mut self, enabled: bool) {
        self.config.auto_upload = enabled;
    }
    /// Takes a new size limit without opening the store again.
    pub fn set_limit(&mut self, bytes: u64) {
        self.config.max_archive_bytes = bytes;
        self.config.max_save_bytes = self.config.max_save_bytes.min(bytes);
        self.refused.clear();
    }
    /// Whether no save is being copied and none was left unread.
    pub(crate) fn idle(&self) -> bool {
        self.jobs.is_empty() && !self.unread
    }
    pub(crate) fn measure(&mut self) {
        self.extra =
            files::size(&self.root.join("logs")) + files::size(&self.root.join("analysis"));
    }
    pub fn start(&mut self) {
        if self.recording {
            return;
        }
        self.recording = true;
        for s in &mut self.scanners {
            s.entries = None;
            s.primed = false;
            s.done = false;
        }
    }
    pub fn stop(&mut self) {
        self.recording = false;
    }
    pub fn is_recording(&self) -> bool {
        self.recording
    }
    pub fn associate(&mut self, association: Option<ServerAssociation>) {
        let changed = self
            .association
            .as_ref()
            .map(|a| (&a.account, &a.session, &a.attempt, a.revision))
            != association
                .as_ref()
                .map(|a| (&a.account, &a.session, &a.attempt, a.revision));
        self.association = association;
        if changed {
            for s in &mut self.scanners {
                s.entries = None;
                s.primed = false;
                s.done = false;
            }
        }
    }
    pub fn journal_status(&self) -> Result<serde_json::Value> {
        journal::summary(&self.db)
    }
    pub fn list_journal_streams(
        &self,
        after_stream: &str,
        limit: usize,
    ) -> Result<Vec<serde_json::Value>> {
        let mut q = self.db.prepare("SELECT stream,COUNT(*),MAX(seq) FROM observations WHERE stream>? GROUP BY stream ORDER BY stream LIMIT ?")?;
        let rows = q.query_map(params![after_stream, limit.min(100) as i64], |r| Ok(serde_json::json!({"stream":r.get::<_,String>(0)?,"records":r.get::<_,i64>(1)?,"last_sequence":r.get::<_,i64>(2)?})))?.collect::<std::result::Result<Vec<_>,_>>()?;
        Ok(rows)
    }
    pub fn delete_journal_stream(&mut self, stream: &str) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute("DELETE FROM observations WHERE stream=?", [stream])?;
        tx.execute("DELETE FROM stream_metadata WHERE stream=?", [stream])?;
        tx.execute("DELETE FROM gaps WHERE stream=?", [stream])?;
        tx.execute("DELETE FROM quality WHERE stream=?", [stream])?;
        tx.commit()?;
        Ok(())
    }
    pub fn export_journal(&self, stream: &str, destination: &Path) -> Result<()> {
        if self.recording {
            return Err(Error::ExportWhileRecording);
        }
        let mut output = tempfile::NamedTempFile::new_in(
            destination.parent().ok_or(Error::InvalidConfiguration)?,
        )?;
        self.write_journal(stream, &mut output)?;
        output.as_file().sync_all()?;
        output
            .persist_noclobber(destination)
            .map_err(|e| Error::Io(e.error))?;
        Ok(())
    }
    fn write_journal(&self, stream: &str, output: &mut dyn Write) -> Result<()> {
        if !self.db.query_row("SELECT EXISTS(SELECT 1 FROM observations WHERE stream=?1 UNION ALL SELECT 1 FROM stream_metadata WHERE stream=?1 UNION ALL SELECT 1 FROM quality WHERE stream=?1)", [stream], |r| r.get::<_,bool>(0))? { return Err(Error::NotFound); }
        let manifest = journal::manifest(&self.db, stream)?.to_string();
        if manifest.len() > 32 * 1024 {
            return Err(Error::StorageFull);
        }
        writeln!(output, "{manifest}")?;
        let mut q = self.db.prepare("SELECT json FROM (SELECT 0 AS rank,0 AS seq,json FROM stream_metadata WHERE stream=?1 AND kind='capabilities' UNION ALL SELECT 1,seq,json FROM observations WHERE stream=?1 UNION ALL SELECT 2,0,json FROM stream_metadata WHERE stream=?1 AND kind='status') ORDER BY rank,seq")?;
        let mut rows = q.query([stream])?;
        while let Some(row) = rows.next()? {
            writeln!(output, "{}", row.get::<_, String>(0)?)?;
        }
        Ok(())
    }
    /// Immutable quality metadata embedded in a sealed journal's hashed bytes.
    pub fn artifact_quality(&self, hash: &str) -> Result<Option<serde_json::Value>> {
        if !valid_hash(hash) {
            return Err(Error::NotFound);
        }
        let kind: Option<String> = self
            .db
            .query_row("SELECT kind FROM artifacts WHERE hash=?", [hash], |r| {
                r.get(0)
            })
            .optional()?;
        if kind.as_deref() != Some("combat_journal") {
            return Ok(None);
        }
        let file = File::open(self.root.join("blobs").join(hash))?;
        let mut bytes = Vec::new();
        use std::io::BufRead;
        std::io::BufReader::new(file.take(32 * 1024 + 1)).read_until(b'\n', &mut bytes)?;
        if bytes.len() > 32 * 1024 || bytes.last() != Some(&b'\n') {
            return Err(Error::InvalidJournal);
        }
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| Error::InvalidJournal)?;
        if value["capture_format"] != 1 || value["kind"] != "capture_quality" {
            return Err(Error::InvalidJournal);
        }
        Ok(Some(value))
    }
    /// Snapshot one explicitly selected observer into an uploadable local artifact.
    /// Call after capture stops; it does not associate epochs or enqueue uploads.
    pub fn seal_journal(&mut self, stream: &str, now_ms: u64) -> Result<Artifact> {
        if self.recording {
            return Err(Error::ExportWhileRecording);
        }
        if now_ms > i64::MAX as u64 {
            return Err(Error::InvalidConfiguration);
        }
        let status = self.status()?;
        let reserved: u64 = self.jobs.iter().map(|j| j.size).sum();
        let remaining = self
            .config
            .max_archive_bytes
            .saturating_sub(status.archive_bytes)
            .saturating_sub(reserved);
        let mut stage = tempfile::Builder::new()
            .prefix("journal-")
            .suffix(".part")
            .tempfile_in(self.root.join("staging"))?;
        let mut sink = HashSink {
            writer: &mut stage,
            hash: Sha256::new(),
            bytes: 0,
            limit: remaining,
        };
        self.write_journal(stream, &mut sink).map_err(|e| match e {
            Error::Io(e) if e.kind() == std::io::ErrorKind::StorageFull => Error::StorageFull,
            other => other,
        })?;
        if sink.bytes == 0 {
            return Err(Error::NotFound);
        }
        let bytes = sink.bytes;
        let hash = format!("{:x}", sink.hash.clone().finalize());
        stage.as_file().sync_all()?;
        stage
            .persist(self.root.join("blobs").join(&hash))
            .map_err(|e| Error::Io(e.error))?;
        self.db.execute("INSERT OR IGNORE INTO artifacts(hash,bytes,captured,kind) VALUES(?,?,?,'combat_journal')", params![hash, bytes as i64, now_ms as i64])?;
        Ok(Artifact {
            sha256: hash,
            bytes,
            captured_at_ms: now_ms,
            kind: "combat_journal".into(),
            available: true,
        })
    }
    pub fn status(&self) -> Result<Status> {
        // What is on disk: saves not packed, the packs, and what was last measured beside them.
        let (bytes, count) = self.db.query_row(
            "SELECT (SELECT COALESCE(SUM(bytes),0) FROM artifacts a
                     WHERE NOT EXISTS(SELECT 1 FROM packed p WHERE p.hash=a.hash AND p.pack IS NOT NULL))
                  + (SELECT COALESCE(SUM(bytes),0) FROM packs),
                    (SELECT COUNT(*) FROM artifacts)",
            [],
            |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as usize)),
        )?;
        Ok(Status {
            recording: self.recording,
            archive_bytes: bytes + self.extra,
            database_bytes: fs::metadata(self.root.join("capture.sqlite3"))?.len(),
            artifacts: count,
            pending_uploads: self.db.query_row(
                &format!(
                    "SELECT COUNT(*) FROM uploads WHERE done=0 AND {}",
                    ours("account")
                ),
                [tag(&self.config.server)],
                |r| r.get::<_, i64>(0),
            )? as usize,
            pending_copies: self.jobs.len(),
            staging_bytes: self.jobs.iter().map(|j| j.offset).sum(),
            reserved_bytes: self.jobs.iter().map(|j| j.size).sum(),
        })
    }
    pub fn list(&self, after_hash: &str, limit: usize) -> Result<Vec<Artifact>> {
        let mut s = self.db.prepare(
            "SELECT hash,bytes,captured,kind FROM artifacts WHERE hash>? ORDER BY hash LIMIT ?",
        )?;
        let mut rows = s
            .query_map(params![after_hash, limit.min(100) as i64], |r| {
                Ok(Artifact {
                    sha256: r.get(0)?,
                    bytes: r.get::<_, i64>(1)? as u64,
                    captured_at_ms: r.get::<_, i64>(2)? as u64,
                    kind: r.get(3)?,
                    available: false,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        for a in &mut rows {
            a.available = self
                .place(&a.sha256)?
                .is_some_and(|(pack, _)| pack.is_file())
                || fs::metadata(self.root.join("blobs").join(&a.sha256))
                    .is_ok_and(|m| m.is_file() && m.len() == a.bytes);
        }
        Ok(rows)
    }
    /// Export a selected save only. This neither uploads nor publishes anything.
    pub fn export(&self, hash: &str, destination: &Path) -> Result<()> {
        self.open_export(hash)?.copy_to(destination, |_| false)
    }
    /// Authorize a retained artifact under the store's catalog and pinned blob
    /// directory, then transfer only a read-only handle/metadata to a copy worker.
    /// No long copy or hash pass runs here. No durable database pin is created.
    pub fn open_export(&self, hash: &str) -> Result<crate::ExportLease> {
        if !valid_hash(hash) {
            return Err(Error::NotFound);
        }
        let artifact = self
            .db
            .query_row(
                "SELECT bytes,captured,kind FROM artifacts WHERE hash=?",
                [hash],
                |r| {
                    Ok(Artifact {
                        sha256: hash.into(),
                        bytes: r.get::<_, i64>(0)? as u64,
                        captured_at_ms: r.get::<_, i64>(1)? as u64,
                        kind: r.get(2)?,
                        available: true,
                    })
                },
            )
            .optional()?
            .ok_or(Error::NotFound)?;
        let source = source::Source {
            directory: self.blob_directory.clone(),
            name: hash.into(),
            path: self.root.join("blobs").join(hash),
        };
        // With the pack gone, a copy of the save may still be beside it.
        if let Some((pack, position)) = self.place(hash)? {
            match File::open(pack) {
                Ok(file) => {
                    let packed = Some((position, self.root.join("staging")));
                    return crate::ExportLease::new(file, artifact, source.path, packed);
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound && !source.path.is_file() => {
                    return Err(e.into())
                }
                Err(_) => {}
            }
        }
        let file = source.open_export_read()?;
        crate::ExportLease::new(file, artifact, source.path, None)
    }
    pub fn delete(&mut self, hash: &str) -> Result<()> {
        if !valid_hash(hash) {
            return Err(Error::NotFound);
        }
        self.remove(&[hash], &[])
    }
    /// The one way a save or a game leaves. What goes is written down with the rows it takes,
    /// so that a removal cut short is finished when the store is next opened.
    pub(crate) fn remove(&mut self, hashes: &[&str], games: &[i64]) -> Result<()> {
        if hashes.is_empty() && games.is_empty() {
            return Ok(());
        }
        let list = serde_json::to_string(hashes).map_err(std::io::Error::other)?;
        let mut gone = self
            .db
            .prepare(
                "SELECT DISTINCT game FROM game_saves s WHERE hash IN (SELECT value FROM json_each(?1))
                 AND NOT EXISTS(SELECT 1 FROM game_saves o WHERE o.game=s.game
                                AND o.hash NOT IN (SELECT value FROM json_each(?1)))",
            )?
            .query_map([&list], |r| r.get::<_, i64>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        gone.extend(games);
        let mut doomed: Vec<String> = hashes.iter().map(|hash| format!("blobs/{hash}")).collect();
        for game in &gone {
            doomed.push(format!("logs/{game}"));
            for id in self.game_analyses(*game)? {
                doomed.push(format!("analysis/{id}.json"));
                doomed.push(format!("analysis/{id}.opening"));
            }
        }
        // A pack goes only when this takes the last save listed in it.
        let packs = self
            .db
            .prepare(
                "SELECT DISTINCT pack FROM packed
                  WHERE pack IS NOT NULL AND hash IN (SELECT value FROM json_each(?))",
            )?
            .query_map([&list], |r| r.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let moved = self
            .db
            .query_row("SELECT EXISTS(SELECT 1 FROM move_source)", [], |r| {
                r.get::<_, bool>(0)
            })?;
        let mut removed_logs = HashSet::new();
        if moved {
            let mut original = self
                .db
                .prepare("SELECT bytes,hash FROM moved_logs WHERE path=?")?;
            for game in &gone {
                let folder = self.root.join("logs").join(game.to_string());
                let Ok(names) = files::log_names(&folder) else {
                    continue;
                };
                for name in names {
                    let Ok(bytes) = files::read_log(&folder.join(&name)) else {
                        continue;
                    };
                    removed_logs.insert(digest(&bytes));
                    if let Some((length, hash)) = original
                        .query_row([format!("{game}/{name}")], |r| {
                            Ok((r.get::<_, i64>(0)? as usize, r.get::<_, String>(1)?))
                        })
                        .optional()?
                    {
                        if files::starts_as(&bytes, length, &hash) {
                            removed_logs.insert(hash);
                        }
                    }
                }
            }
        }
        let tx = self.db.transaction()?;
        if moved {
            tx.execute(
                "INSERT OR IGNORE INTO removed_saves SELECT hash FROM artifacts
                 WHERE hash IN (SELECT value FROM json_each(?))",
                [&list],
            )?;
            for hash in removed_logs {
                tx.execute("INSERT OR IGNORE INTO removed_logs VALUES(?)", [hash])?;
            }
        }
        for path in &doomed {
            tx.execute("INSERT OR IGNORE INTO doomed VALUES(?)", [path])?;
        }
        for game in &gone {
            tx.execute("DELETE FROM analyses WHERE game=?", [game])?;
            tx.execute("DELETE FROM game_names WHERE game=?", [game])?;
        }
        tx.execute(
            "DELETE FROM artifacts WHERE hash IN (SELECT value FROM json_each(?))",
            [list],
        )?;
        for pack in &packs {
            for sql in [
                "INSERT OR IGNORE INTO doomed SELECT 'packs/'||name FROM packs
                  WHERE name=?1 AND NOT EXISTS(SELECT 1 FROM packed WHERE pack=?1)",
                "DELETE FROM packs WHERE name=?1
                  AND NOT EXISTS(SELECT 1 FROM packed WHERE pack=?1)",
            ] {
                tx.execute(sql, [pack])?;
            }
        }
        games::prune(&tx)?;
        tx.commit()?;
        for hash in hashes {
            self.pack_later.remove(*hash);
            self.retried.remove(*hash);
        }
        self.refused.clear();
        self.changes += 1;
        self.finish_removals()?;
        self.measure();
        Ok(())
    }
    /// Deletes the files written down as removed, unless something holds them again.
    fn finish_removals(&mut self) -> Result<()> {
        let doomed = self
            .db
            .prepare("SELECT path FROM doomed")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut gone = Vec::new();
        for path in &doomed {
            let Some((folder, name)) = path.split_once('/') else {
                continue;
            };
            let held = |sql: &str, key: &str| {
                self.db
                    .query_row(&format!("SELECT EXISTS({sql})"), [key], |r| r.get(0))
            };
            let wanted: bool = match folder {
                // A save still listed goes only once its pack reads back as it.
                "blobs" => {
                    held("SELECT 1 FROM artifacts WHERE hash=?", name)? && !self.pack_holds(name)
                }
                "packs" => held("SELECT 1 FROM packs WHERE name=?", name)?,
                "logs" => held("SELECT 1 FROM games WHERE id=?", name)?,
                "analysis" => held(
                    "SELECT 1 FROM analyses WHERE id=?",
                    name.split('.').next().unwrap_or_default(),
                )?,
                _ => true,
            };
            let file = self.root.join(folder).join(name);
            let removed = if wanted {
                Ok(())
            } else if folder == "logs" {
                crate::files::remove_logs(&file)
            } else {
                fs::remove_file(file).map_err(Error::from)
            };
            // What cannot be removed now is tried again.
            let missing =
                |e: Error| matches!(e, Error::Io(e) if e.kind() == std::io::ErrorKind::NotFound);
            if removed.map_or_else(missing, |()| true) {
                gone.push(path);
            }
        }
        self.db.execute(
            "DELETE FROM doomed WHERE path IN (SELECT value FROM json_each(?))",
            [serde_json::to_string(&gone).map_err(std::io::Error::other)?],
        )?;
        Ok(())
    }
    /// Whether a save reads back from its pack as itself.
    fn pack_holds(&self, hash: &str) -> bool {
        let Ok(Some((pack, position))) = self.place(hash) else {
            return false;
        };
        File::open(pack)
            .ok()
            .and_then(|file| pack::rebuild(&file, position).ok())
            .is_some_and(|save| digest(&save) == hash)
    }
    /// Takes over a staged save, unless a good copy of it is already held.
    fn keep_save(&self, hash: &str, staged: &Path) -> Result<()> {
        let blob = self.root.join("blobs").join(hash);
        if fs::read(&blob).is_ok_and(|held| digest(&held) == hash) || self.pack_holds(hash) {
            return Ok(fs::remove_file(staged)?);
        }
        if blob.exists() {
            files::aside(&blob)?;
        }
        Ok(fs::rename(staged, blob)?)
    }
    pub(crate) fn metric(&self, key: &str) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM metrics WHERE key=?)",
            [key],
            |r| r.get(0),
        )?)
    }
    /// Whether some save is in no game yet, so that no game is known to be whole.
    pub(crate) fn unsorted(&self) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM artifacts a WHERE a.kind='save'
             AND NOT EXISTS(SELECT 1 FROM game_saves s WHERE s.hash=a.hash))",
            [],
            |r| r.get(0),
        )?)
    }
    /// Keeps a whole game while the result lives.
    pub fn hold_game(&self, game: i64) -> crate::GameHold {
        let logs = self.root.join("logs").join(game.to_string());
        crate::GameHold(crate::export::keep_open(logs))
    }
    /// The games retention may drop, stale ones last and then the oldest, each with its size on
    /// disk. One save that is still needed keeps its whole game, and none may go while some
    /// save is in no game yet.
    pub(crate) fn droppable(&self, keep: &Keep) -> Result<Vec<Droppable>> {
        if self.unsorted()? {
            return Ok(Vec::new());
        }
        let unfinished = self
            .db
            .prepare(
                "SELECT hash FROM uploads WHERE (account,session,attempt,revision) IN
                 (SELECT account,session,attempt,revision FROM uploads WHERE done=0)",
            )?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<std::result::Result<HashSet<_>, _>>()?;
        let linked = self
            .db
            .prepare("SELECT hash,session FROM uploads")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<std::result::Result<HashMap<_, _>, _>>()?;
        let mut query = self.db.prepare(
            "SELECT a.hash,a.bytes,a.captured,a.modified,s.game,p.pack,k.bytes FROM artifacts a
             LEFT JOIN game_saves s ON s.hash=a.hash LEFT JOIN packed p ON p.hash=a.hash
             LEFT JOIN packs k ON k.name=p.pack ORDER BY a.captured DESC,a.hash DESC",
        )?;
        let rows = query
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)? as u64,
                    r.get::<_, i64>(2)? as u64,
                    r.get::<_, Option<i64>>(3)?.map(|ms| ms as u64),
                    r.get::<_, Option<i64>>(4)?,
                    r.get::<_, Option<String>>(5)?
                        .zip(r.get::<_, Option<i64>>(6)?),
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut newest = HashMap::<&str, u64>::new();
        // Rows come newest first.
        for (hash, _, captured, ..) in &rows {
            if let Some(session) = linked.get(hash) {
                newest.entry(session).or_insert(*captured);
            }
        }
        let started = self.association.as_ref().and_then(|a| a.save_after_ms);
        let read = crate::export::being_read();
        let blobs = self.root.join("blobs");
        let mut games = HashMap::<(Option<i64>, &str), Droppable>::new();
        let mut packs = HashSet::new();
        for (hash, bytes, captured, modified, game, pack) in &rows {
            let session = linked.get(hash).map(String::as_str);
            let queued = unfinished.contains(hash);
            let stale = queued && session.is_some_and(|s| newest[s] < keep.stale_before);
            let held = (queued && !stale)
                || keep.pending_hashes.contains(hash)
                || session.is_some_and(|s| keep.pending_sessions.contains(s))
                || started.is_some_and(|start| modified.is_some_and(|at| at > start))
                || session.is_some_and(|s| keep.sessions.contains(s))
                || keep.hashes.contains(hash)
                || (!read.is_empty()
                    && (read.contains(&blobs.join(hash))
                        || game.is_some_and(|g| {
                            read.contains(&self.root.join("logs").join(g.to_string()))
                        })));
            let name = match game {
                Some(game) => (Some(*game), ""),
                None => (None, session.unwrap_or(hash)),
            };
            let entry = games.entry(name).or_default();
            entry.game = *game;
            entry.hashes.push(hash.clone());
            entry.bytes += match pack {
                Some((name, size)) if packs.insert(name) => *size as u64,
                Some(_) => 0,
                None => *bytes,
            };
            entry.newest = entry.newest.max(*captured);
            entry.held |= held;
            entry.stale |= stale;
        }
        let mut games: Vec<_> = games.into_iter().filter(|(_, game)| !game.held).collect();
        games.sort_by_key(|(name, game)| (game.stale, game.newest, *name));
        Ok(games.into_iter().map(|(_, game)| game).collect())
    }
    /// The bytes of a game's logs and analyses.
    fn made_from(&self, game: i64) -> Result<u64> {
        let analyses = self.root.join("analysis");
        let read: u64 = self
            .game_analyses(game)?
            .iter()
            .flat_map(|id| ["json", "opening"].map(|ext| analyses.join(format!("{id}.{ext}"))))
            .filter_map(|path| fs::metadata(path).ok())
            .map(|file| file.len())
            .sum();
        Ok(read + files::size(&self.root.join("logs").join(game.to_string())))
    }
    /// Drops games last saved before `oldest_ms`, except what is still needed.
    /// A game is finished once started, so a few more than `limit` saves may go.
    pub fn retain_after(&mut self, oldest_ms: u64, limit: usize, keep: &Keep) -> Result<usize> {
        self.measure();
        let games = self.expired(oldest_ms, limit.min(100), keep)?;
        let hashes: Vec<_> = games
            .iter()
            .flat_map(|g| g.hashes.iter().map(String::as_str))
            .collect();
        let bare: Vec<_> = games
            .iter()
            .filter(|g| g.hashes.is_empty())
            .filter_map(|g| g.game)
            .collect();
        self.remove(&hashes, &bare)?;
        Ok(hashes.len())
    }

    fn expired(&self, oldest_ms: u64, limit: usize, keep: &Keep) -> Result<Vec<Droppable>> {
        if self.unsorted()? {
            return Ok(Vec::new());
        }
        let read = crate::export::being_read();
        // An imported game with nothing but its logs.
        let mut bare = self
            .db
            .prepare(
                "SELECT game FROM game_names n
                  WHERE NOT EXISTS(SELECT 1 FROM game_saves s WHERE s.game=n.game)
                  GROUP BY game HAVING MAX(at)<?",
            )?
            .query_map([oldest_ms.min(i64::MAX as u64) as i64], |r| {
                r.get::<_, i64>(0)
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        bare.retain(|game| !read.contains(&self.root.join("logs").join(game.to_string())));
        let old = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM artifacts WHERE captured<?)",
            [oldest_ms.min(i64::MAX as u64) as i64],
            |r| r.get::<_, bool>(0),
        )?;
        let games = if old {
            self.droppable(keep)?
        } else {
            Vec::new()
        };
        let mut selected: Vec<_> = bare
            .into_iter()
            .map(|id| Droppable {
                game: Some(id),
                ..Default::default()
            })
            .collect();
        let mut count = 0;
        for game in games.into_iter().filter(|game| game.newest < oldest_ms) {
            if count >= limit {
                break;
            }
            count += game.hashes.len();
            selected.push(game);
        }
        Ok(selected)
    }

    pub(crate) fn missing_blob(&self, hash: &str) -> bool {
        matches!(fs::metadata(self.root.join("blobs").join(hash)),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
    }
    fn unpacked(&self) -> Result<HashSet<String>> {
        Ok(self
            .db
            .prepare(
                "SELECT hash FROM artifacts a WHERE a.kind='save'
             AND NOT EXISTS(SELECT 1 FROM packed p WHERE p.hash=a.hash)",
            )?
            .query_map([], |r| r.get::<_, String>(0))?
            .filter(|row| !row.as_ref().is_ok_and(|hash| self.missing_blob(hash)))
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn check_limits(&self, size: bool) -> Result<()> {
        if self.unsorted()?
            || size && !self.metric("settled")? && !self.unpacked()?.is_subset(&self.pack_later)
        {
            return Err(Error::ArchiveNotReady);
        }
        Ok(())
    }

    pub fn preview(
        &mut self,
        oldest: Option<u64>,
        size: Option<u64>,
        keep: &Keep,
    ) -> Result<(usize, u64)> {
        self.check_limits(size.is_some())?;
        self.measure();
        let mut selected = match oldest {
            Some(at) => self.expired(at, usize::MAX, keep)?,
            None => Vec::new(),
        };
        for game in &mut selected {
            if let Some(id) = game.game {
                game.bytes += self.made_from(id)?;
            }
        }
        if let Some(max) = size {
            let more = self.over_budget(keep, max, &selected, true)?;
            selected.extend(more);
        }
        Ok((selected.len(), selected.iter().map(|game| game.bytes).sum()))
    }
    /// Notes a game found to be damaged, which is then never removed to make room.
    pub fn mark_damaged(&mut self, game: i64) -> Result<()> {
        self.db
            .execute("INSERT OR IGNORE INTO damaged_games VALUES(?)", [game])?;
        Ok(())
    }
    /// Copies the games into an empty folder while this store holds its own, and reads them back
    /// there. On any failure, only what this call made is removed.
    pub fn copy_to(&self, to: &Path, stop: &dyn Fn() -> bool) -> Result<ArchiveCopy> {
        self.copy_tracked(to, stop, None)
    }

    pub fn copy_tracked(
        &self,
        to: &Path,
        stop: &dyn Fn() -> bool,
        mut journal: Option<File>,
    ) -> Result<ArchiveCopy> {
        let mut copy = ArchiveCopy {
            root: to.to_owned(),
            made: Vec::new(),
        };
        if let Err(e) = self.copy_into(to, stop, &mut copy.made, &mut journal) {
            copy.discard();
            return Err(e);
        }
        Ok(copy)
    }
    fn copy_into(
        &self,
        to: &Path,
        stop: &dyn Fn() -> bool,
        made: &mut Vec<PathBuf>,
        journal: &mut Option<File>,
    ) -> Result<()> {
        let unless = || match stop() {
            true => Err(Error::ExportCancelled),
            false => Ok(()),
        };
        let database = self.root.join("capture.sqlite3");
        let found = files::games_files(&self.root)?;
        let mut needed = fs::metadata(&database)?.len() + 64 * 1024 * 1024;
        for path in &found {
            needed += fs::metadata(path)?.len();
        }
        if fs2::available_space(to)? < needed {
            return Err(Error::StorageFull);
        }
        for path in found {
            unless()?;
            let relative = path
                .strip_prefix(&self.root)
                .map_err(std::io::Error::other)?;
            files::copy_checked(&path, &to.join(relative), made, journal)?;
        }
        unless()?;
        let target = to.join("capture.sqlite3");
        for path in [&target, &to.join("capture.lock")] {
            let file = File::create_new(path)?;
            made.push(path.clone());
            files::track(journal, path, &file)?;
        }
        if let Some(log) = journal {
            log.sync_all()?;
        }
        let mut copy = Connection::open(&target)?;
        rusqlite::backup::Backup::new(&self.db, &mut copy)?.run_to_completion(
            256,
            std::time::Duration::ZERO,
            None,
        )?;
        copy.execute_batch(
            "DELETE FROM removed_saves; DELETE FROM removed_logs; DELETE FROM moved_logs; DELETE FROM approved_copy; DELETE FROM move_source;",
        )?;
        copy.execute(
            "INSERT INTO move_source VALUES(?,?)",
            params![key(&self.root)?, source::identity(&File::open(database)?)?],
        )?;
        let logs = to.join("logs");
        let tx = copy.transaction()?;
        for name in files::log_names(&logs)? {
            unless()?;
            if let Some((length, hash)) = files::seal(&logs.join(&name)) {
                tx.execute(
                    "INSERT INTO moved_logs VALUES(?,?,?)",
                    params![name, length as i64, hash],
                )?;
            }
        }
        tx.commit()?;
        drop(copy);
        let listed = |store: &CaptureStore| -> Result<Vec<(i64, u64, u64)>> {
            let games = store.games(usize::MAX, None)?.0;
            Ok(games.iter().map(|g| (g.id, g.at, g.saves)).collect())
        };
        if listed(&CaptureStore::open(to.to_owned(), self.config.clone())?)? != listed(self)? {
            return Err(Error::ExportSourceChanged);
        }
        unless()
    }
    /// Whether a save was refused for lack of room in the budget.
    pub fn is_full(&self) -> bool {
        !self.refused.is_empty()
    }
    /// The save files the budget had no room for.
    pub fn refused_files(&self) -> impl Iterator<Item = &Path> {
        self.refused.keys().map(PathBuf::as_path)
    }
    /// Drops the oldest saves, a game at a time, until a refused save fits with a twentieth
    /// to spare. Drops nothing when that cannot make one fit. Returns how many saves went.
    pub fn make_room(&mut self, keep: &Keep) -> Result<usize> {
        self.refused.retain(|path, (version, _)| {
            File::open(path).is_ok_and(|file| stamp(&file).is_ok_and(|now| now == *version))
        });
        if self.refused.is_empty() {
            return Ok(0);
        }
        self.measure();
        let games = self.over_budget(keep, self.config.max_archive_bytes, &[], false)?;
        let dropped: Vec<_> = games
            .iter()
            .flat_map(|g| g.hashes.iter().map(String::as_str))
            .collect();
        self.remove(&dropped, &[])?;
        Ok(dropped.len())
    }

    fn over_budget(
        &self,
        keep: &Keep,
        max_bytes: u64,
        expired: &[Droppable],
        preview: bool,
    ) -> Result<Vec<Droppable>> {
        let mut bytes = self
            .status()?
            .archive_bytes
            .saturating_sub(expired.iter().map(|g| g.bytes).sum());
        let reserved: u64 = self.jobs.iter().map(|j| j.size).sum();
        let gone: HashSet<_> = expired.iter().flat_map(|g| &g.hashes).collect();
        let damaged = self
            .db
            .prepare("SELECT game FROM damaged_games")?
            .query_map([], |r| r.get::<_, i64>(0))?
            .collect::<std::result::Result<HashSet<_>, _>>()?;
        let mut games = self.droppable(keep)?;
        games.retain(|game| {
            !game.hashes.iter().any(|h| gone.contains(h))
                && game.game.is_none_or(|id| !damaged.contains(&id))
        });
        // The limit is applied to packed sizes: a store packed for the first time loses
        // nothing that would have fitted afterwards.
        if !preview && !self.metric("settled")? {
            let unpacked = self.unpacked()?;
            if self
                .pack_later
                .difference(&self.retried)
                .any(|h| unpacked.contains(h))
            {
                let reserve = (64u64 << 20).saturating_add(
                    self.refused
                        .values()
                        .map(|(_, size)| *size)
                        .max()
                        .unwrap_or(0),
                );
                if !fs2::available_space(&self.root).is_ok_and(|free| free < reserve) {
                    return Ok(Vec::new());
                }
            }
            if games.iter().any(|game| {
                game.hashes
                    .iter()
                    .any(|hash| unpacked.contains(hash) && !self.pack_later.contains(hash))
            }) {
                return Ok(Vec::new());
            }
        }
        for game in &mut games {
            if let Some(id) = game.game {
                game.bytes += self.made_from(id)?;
            }
        }
        let droppable = games.iter().map(|game| game.bytes).sum::<u64>();
        let held = bytes.saturating_sub(droppable).saturating_add(reserved);
        let fits = |size: &u64| held.saturating_add(*size) <= max_bytes;
        let incoming = self
            .refused
            .values()
            .map(|(_, size)| *size)
            .filter(fits)
            .max()
            .or_else(|| {
                (preview && bytes.saturating_add(reserved) > max_bytes && held <= max_bytes)
                    .then_some(0)
            });
        let Some(incoming) = incoming else {
            return Ok(Vec::new());
        };
        if preview && bytes.saturating_add(reserved).saturating_add(incoming) <= max_bytes {
            return Ok(Vec::new());
        }
        let target = (max_bytes - max_bytes / 20)
            .saturating_sub(reserved)
            .min(max_bytes - reserved.saturating_add(incoming));
        let mut count = 0;
        for game in &games {
            if bytes <= target {
                break;
            }
            bytes = bytes.saturating_sub(game.bytes);
            count += 1;
        }
        games.truncate(count);
        Ok(games)
    }
    pub fn eligible_uploads(
        &self,
        auth: &ServerAssociation,
        now_ms: u64,
        limit: usize,
    ) -> Result<Vec<Upload>> {
        if auth.expires_at_ms <= now_ms {
            return Err(Error::NotAuthorized);
        }
        let mut q = self.db.prepare("SELECT u.id,u.hash,a.bytes,u.session,u.attempt,u.revision,u.failures,a.kind FROM uploads u JOIN artifacts a ON a.hash=u.hash WHERE u.done=0 AND u.next_retry<=? AND u.account=? AND u.session=? AND u.attempt=? AND u.revision=? ORDER BY u.id LIMIT ?")?;
        let rows = q.query_map(
            params![
                now_ms as i64,
                auth.account,
                auth.session,
                auth.attempt,
                auth.revision as i64,
                limit.min(32) as i64
            ],
            |r| upload_ticket(r, auth),
        )?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }
    /// Complete point-in-time ticket snapshot for one exact authenticated attempt,
    /// including retained acknowledged rows and retries that are not yet due,
    /// in queue order. Only existing associations are enumerated; this does not
    /// associate local/practice artifacts retroactively.
    pub fn attempt_upload_snapshot(
        &self,
        auth: &ServerAssociation,
        now_ms: u64,
    ) -> Result<Vec<Upload>> {
        if auth.expires_at_ms <= now_ms {
            return Err(Error::NotAuthorized);
        }
        let mut q=self.db.prepare("SELECT u.id,u.hash,a.bytes,u.session,u.attempt,u.revision,u.failures,a.kind FROM uploads u JOIN artifacts a ON a.hash=u.hash WHERE u.account=? AND u.session=? AND u.attempt=? AND u.revision=? ORDER BY u.id")?;
        let rows = q.query_map(
            params![
                auth.account,
                auth.session,
                auth.attempt,
                auth.revision as i64
            ],
            |r| upload_ticket(r, auth),
        )?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }
    pub fn finish_upload(
        &mut self,
        ticket: &Upload,
        auth: &ServerAssociation,
        now_ms: u64,
        succeeded: bool,
    ) -> Result<()> {
        if auth.expires_at_ms <= now_ms {
            return Err(Error::NotAuthorized);
        }
        self.check_ticket(ticket, auth)?;
        self.db.execute("UPDATE uploads SET done=?, failures=MIN(failures+?,30), next_retry=? + MIN(3600000, 1000 * (1 << MIN(failures,12))) WHERE id=? AND hash=? AND done=0 AND account=? AND session=? AND attempt=? AND revision=?", params![succeeded, !succeeded, now_ms as i64, ticket.id, ticket.sha256, auth.account, auth.session, auth.attempt, auth.revision as i64])?;
        Ok(())
    }
    pub fn queue_manual_upload(
        &mut self,
        hash: &str,
        auth: &ServerAssociation,
        now_ms: u64,
    ) -> Result<()> {
        if auth.expires_at_ms <= now_ms || !valid_hash(hash) {
            return Err(Error::NotAuthorized);
        }
        if !self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM artifacts WHERE hash=?)",
            [hash],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(Error::NotFound);
        }
        if self
            .db
            .query_row("SELECT COUNT(*) FROM uploads", [], |r| r.get::<_, i64>(0))?
            >= MAX_UPLOADS
        {
            return Err(Error::StorageFull);
        }
        self.db.execute("INSERT OR IGNORE INTO uploads(hash,account,session,attempt,revision) SELECT hash,?,?,?,? FROM artifacts WHERE hash=?", params![auth.account, auth.session, auth.attempt, auth.revision as i64, hash])?;
        Ok(())
    }

    /// Only stable local saves whose source changed during this draft's game.
    /// A save already associated with any attempt is never reconsidered.
    pub fn recent_unlinked_saves(
        &self,
        after_ms: u64,
        before_ms: u64,
    ) -> Result<Vec<(String, u64)>> {
        let mut query = self.db.prepare(
            "SELECT a.hash,a.modified FROM artifacts a WHERE a.kind='save'
             AND a.modified>? AND a.modified<=? AND NOT EXISTS(SELECT 1 FROM uploads u WHERE u.hash=a.hash)
             ORDER BY a.modified DESC,a.hash",
        )?;
        let rows = query.query_map(params![after_ms as i64, before_ms as i64], |r| {
            Ok((r.get(0)?, r.get::<_, i64>(1)? as u64))
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Includes acknowledged uploads, so reopening a linked save still respects match privacy.
    pub fn linked_attempts(&self, hashes: &[String]) -> Result<Vec<String>> {
        let mut query = self.db.prepare(
            "SELECT DISTINCT attempt FROM uploads WHERE hash IN (SELECT value FROM json_each(?))",
        )?;
        let hashes = serde_json::to_string(hashes).map_err(std::io::Error::other)?;
        let rows = query.query_map([hashes], |row| row.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn latest_match_save(&self, auth: &ServerAssociation) -> Result<Option<u64>> {
        let latest = self.db.query_row(
            "SELECT MAX(a.modified) FROM artifacts a WHERE a.kind='save' AND
             (EXISTS(SELECT 1 FROM uploads u WHERE u.hash=a.hash AND u.account=? AND u.session=? AND u.attempt=? AND u.revision=?)
               OR (? AND a.modified>? AND NOT EXISTS(SELECT 1 FROM uploads u WHERE u.hash=a.hash)))",
            params![auth.account,auth.session,auth.attempt,auth.revision as i64,!self.config.auto_upload,auth.save_after_ms.map(|x|x as i64)],
            |row|row.get::<_,Option<i64>>(0))?;
        Ok(latest.map(|t| t as u64))
    }

    /// Saves that are free to join this attempt or already queued for it, as
    /// hash, time written and place in the queue.
    pub fn attempt_saves(
        &self,
        auth: &ServerAssociation,
        before_ms: u64,
    ) -> Result<Vec<(String, u64, Option<u64>)>> {
        let after_ms = auth.save_after_ms.unwrap_or(before_ms);
        let mut query = self.db.prepare(
            "SELECT a.hash,a.modified,u.id FROM artifacts a LEFT JOIN uploads u
             ON u.hash=a.hash AND u.account=?1 AND u.session=?2 AND u.attempt=?3 AND u.revision=?4
             WHERE a.kind='save' AND (u.id IS NOT NULL OR (a.modified>?5 AND a.modified<=?6
             AND NOT EXISTS(SELECT 1 FROM uploads o WHERE o.hash=a.hash AND o.session<>?2)))",
        )?;
        let rows = query.query_map(
            params![
                auth.account,
                auth.session,
                auth.attempt,
                auth.revision as i64,
                after_ms as i64,
                before_ms as i64
            ],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get::<_, Option<i64>>(1)?.unwrap_or(0) as u64,
                    r.get::<_, Option<i64>>(2)?.map(|id| id as u64),
                ))
            },
        )?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Saves written since then, newest first, whether or not they are queued.
    pub fn saves_since(&self, after_ms: u64) -> Result<Vec<String>> {
        let mut query = self.db.prepare(
            "SELECT hash FROM artifacts WHERE kind='save' AND modified>? ORDER BY modified DESC LIMIT 32",
        )?;
        let rows = query.query_map([after_ms as i64], |row| row.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Frees saves still waiting to upload for a link of this match that was replaced.
    pub fn release_replaced(&mut self, auth: &ServerAssociation) -> Result<()> {
        self.db.execute(
            &format!(
                "DELETE FROM uploads WHERE done=0 AND session=?2 AND attempt<>?3 AND {}",
                ours("account")
            ),
            params![tag(&self.config.server), auth.session, auth.attempt],
        )?;
        Ok(())
    }

    /// Queues saves for this attempt in order, and unlinks ones that belong to another game.
    pub fn sort_uploads(
        &mut self,
        auth: &ServerAssociation,
        now_ms: u64,
        queue: &[String],
        unlink: &[String],
    ) -> Result<()> {
        if auth.expires_at_ms <= now_ms {
            return Err(Error::NotAuthorized);
        }
        let tx = self.db.transaction()?;
        for hash in unlink {
            tx.execute(
                "DELETE FROM uploads WHERE hash=? AND account=? AND session=? AND attempt=? AND revision=?",
                params![hash, auth.account, auth.session, auth.attempt, auth.revision as i64],
            )?;
        }
        if self.config.auto_upload {
            let mut count =
                tx.query_row("SELECT COUNT(*) FROM uploads", [], |r| r.get::<_, i64>(0))?;
            for hash in queue {
                if count >= MAX_UPLOADS {
                    break;
                }
                count += tx.execute(
                    "INSERT OR IGNORE INTO uploads(hash,account,session,attempt,revision)
                     SELECT hash,?,?,?,? FROM artifacts WHERE hash=?",
                    params![
                        auth.account,
                        auth.session,
                        auth.attempt,
                        auth.revision as i64,
                        hash
                    ],
                )? as i64;
            }
        }
        tx.commit()?;
        Ok(())
    }
    fn check_ticket(&self, ticket: &Upload, auth: &ServerAssociation) -> Result<()> {
        let expected = digest(
            serde_json::json!([
                ticket.sha256,
                auth.account,
                auth.session,
                auth.attempt,
                auth.revision
            ])
            .to_string()
            .as_bytes(),
        );
        if !valid_hash(&ticket.sha256)
            || ticket.session != auth.session
            || ticket.attempt != auth.attempt
            || ticket.revision != auth.revision
            || ticket.idempotency_key != expected
        {
            return Err(Error::NotAuthorized);
        }
        if !self.db.query_row("SELECT EXISTS(SELECT 1 FROM uploads u JOIN artifacts a ON a.hash=u.hash WHERE u.id=? AND u.hash=? AND a.bytes=? AND a.kind=? AND u.account=? AND u.session=? AND u.attempt=? AND u.revision=?)", params![ticket.id,ticket.sha256,ticket.bytes as i64,ticket.kind,auth.account,auth.session,auth.attempt,auth.revision as i64], |r| r.get::<_,bool>(0))? { return Err(Error::NotFound); }
        Ok(())
    }
    /// Read-only handle for a complete ticket returned by `eligible_uploads`.
    /// Only the authenticated native uploader may use it; never return a webview path.
    pub fn open_upload(
        &self,
        ticket: &Upload,
        auth: &ServerAssociation,
        now_ms: u64,
    ) -> Result<crate::ExportLease> {
        self.open_upload_ticket(ticket, auth, now_ms, false)
    }
    /// Exact-ticket reader for cumulative attempt ZIPs, including acknowledged
    /// tickets from `attempt_upload_snapshot`. Fresh matching native authentication
    /// is required on every open. Never expose this as an arbitrary webview path.
    pub fn open_attempt_upload(
        &self,
        ticket: &Upload,
        auth: &ServerAssociation,
        now_ms: u64,
    ) -> Result<crate::ExportLease> {
        self.open_upload_ticket(ticket, auth, now_ms, true)
    }
    fn open_upload_ticket(
        &self,
        ticket: &Upload,
        auth: &ServerAssociation,
        now_ms: u64,
        include_done: bool,
    ) -> Result<crate::ExportLease> {
        if auth.expires_at_ms <= now_ms {
            return Err(Error::NotAuthorized);
        }
        self.check_ticket(ticket, auth)?;
        let row: Option<(String,i64)> = self.db.query_row("SELECT u.hash,a.bytes FROM uploads u JOIN artifacts a ON a.hash=u.hash WHERE u.id=? AND u.hash=? AND (? OR u.done=0) AND u.account=? AND u.session=? AND u.attempt=? AND u.revision=?", params![ticket.id,ticket.sha256,include_done,auth.account,auth.session,auth.attempt,auth.revision as i64], |r| Ok((r.get(0)?,r.get(1)?))).optional()?;
        let (hash, bytes) = row.ok_or(Error::NotFound)?;
        if !valid_hash(&hash) {
            return Err(Error::NotFound);
        }
        let lease = self.open_export(&hash).map_err(|e| match e {
            Error::Io(e) if e.kind() == std::io::ErrorKind::NotFound => Error::NotFound,
            Error::ExportSourceChanged => Error::NotFound,
            other => other,
        })?;
        if lease.artifact().bytes != bytes as u64 {
            return Err(Error::NotFound);
        }
        Ok(lease)
    }
    /// Call with a monotonic/nondecreasing wall-clock millisecond value on a worker.
    /// One invocation has bounded directory entries, source bytes and journal lines.
    pub fn scan_step(&mut self, now_ms: u64, budget: Budget) -> Result<StepReport> {
        if !self.recording {
            return Err(Error::NotRecording);
        }
        if !budget.valid() || now_ms > i64::MAX as u64 {
            return Err(Error::InvalidConfiguration);
        }
        let mut report = StepReport::default();
        // Losing a candidate slot must not lose its first-observation identity or
        // turn a later rediscovery into permission to auto-upload a practice save.
        let tick = self.maintenance_tick;
        self.maintenance_tick = (tick + 1) % 8;
        let candidate_limit = if budget.entries >= 8 {
            (budget.entries / 8).min(8)
        } else {
            usize::from(tick == 0)
        };
        if candidate_limit > 0 {
            let paths = {
                let mut q = self.db.prepare("SELECT path FROM candidates c WHERE captured IS NULL AND path>? AND NOT EXISTS(SELECT 1 FROM copies j WHERE j.path=c.path) ORDER BY path LIMIT ?")?;
                let rows = q
                    .query_map(
                        params![self.candidate_prune_after, candidate_limit as i64],
                        |r| r.get::<_, String>(0),
                    )?
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                rows
            };
            if paths.is_empty() {
                self.candidate_prune_after.clear();
            }
            for path in paths {
                report.entries_checked += 1;
                let source_path = Path::new(&path);
                let scanner = self
                    .scanners
                    .iter()
                    .find(|s| !s.journal && source_path.parent() == Some(s.directory.as_path()));
                let unavailable = match scanner {
                    None => true,
                    Some(s) => match s.handle.as_ref().zip(source_path.file_name()) {
                        Some((dir, name)) => match dir.symlink_metadata(name) {
                            Ok(m) => !m.is_file(),
                            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
                        },
                        None => fs::symlink_metadata(source_path)
                            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound),
                    },
                };
                if unavailable {
                    let tx = self.db.transaction()?;
                    let removed = tx.execute(
                        "DELETE FROM candidates WHERE path=? AND captured IS NULL",
                        [&path],
                    )?;
                    if removed > 0 {
                        tx.execute("INSERT INTO metrics(key,value) VALUES('uncopied_saves_lost',1) ON CONFLICT(key) DO UPDATE SET value=value+1", [])?;
                    }
                    tx.commit()?;
                    if removed > 0 {
                        report.issues.push(Issue::UncopiedSaveUnavailable);
                    }
                }
                self.candidate_prune_after = path;
            }
        }
        // Forget only cursors whose source files are definitely gone, never their
        // retained observations. Keep the metadata checks in the entry budget.
        let prune_limit = if budget.entries >= 8 {
            (budget.entries / 8).min(8)
        } else {
            usize::from(tick == 4)
        };
        if prune_limit > 0 {
            let paths = {
                let mut q = self
                    .db
                    .prepare("SELECT path FROM cursors WHERE path>? ORDER BY path LIMIT ?")?;
                let rows = q
                    .query_map(params![self.cursor_prune_after, prune_limit as i64], |r| {
                        r.get::<_, String>(0)
                    })?
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                rows
            };
            if paths.is_empty() {
                self.cursor_prune_after.clear();
            }
            for path in paths {
                report.entries_checked += 1;
                let source_path = Path::new(&path);
                let metadata = self
                    .scanners
                    .iter()
                    .find(|s| s.journal && source_path.parent() == Some(s.directory.as_path()))
                    .and_then(|s| s.handle.as_ref().zip(source_path.file_name()))
                    .map(|(dir, name)| dir.symlink_metadata(name).map(|_| ()))
                    .unwrap_or_else(|| fs::symlink_metadata(source_path).map(|_| ()));
                if metadata.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
                    journal::retire_missing(&mut self.db, &path, &mut report)?;
                }
                self.cursor_prune_after = path;
            }
        }
        // Reserve half the byte budget for save copies so busy journals cannot starve saves.
        self.copy_step(now_ms, budget.bytes / 2, &mut report)?;
        while report.entries_checked < budget.entries && self.scanners.iter().any(|s| !s.done) {
            let mut scanner = self.scanners.pop_front().unwrap();
            if scanner.done {
                self.scanners.push_back(scanner);
                continue;
            }
            if scanner.optional && !scanner.directory.is_dir() {
                scanner.handle = None;
                scanner.entries = None;
                scanner.done = true;
                self.scanners.push_back(scanner);
                continue;
            }
            let outcome = (|| -> Result<()> {
                if scanner.handle.is_none() {
                    scanner.handle = Some(source::directory(&scanner.directory)?);
                }
                if scanner.entries.is_none() {
                    scanner.entries = Some(scanner.handle.as_ref().unwrap().entries()?);
                }
                let entry = scanner.entries.as_mut().and_then(Iterator::next);
                match entry {
                    Some(Ok(entry)) => {
                        report.entries_checked += 1;
                        if entry.file_type()?.is_file() {
                            let name = entry.file_name();
                            let path = scanner.directory.join(&name);
                            let source = source::Source {
                                directory: scanner.handle.as_ref().unwrap().clone(),
                                name,
                                path: path.clone(),
                            };
                            if scanner.journal && path.extension().is_some_and(|e| e == "jsonl") {
                                journal::consume(&mut self.db, &source, budget, &mut report)?;
                            } else if !scanner.journal
                                && path.extension().is_some_and(|e| {
                                    e.to_string_lossy().eq_ignore_ascii_case("Civ6Save")
                                })
                            {
                                let may_associate = scanner.primed && !scanner.optional;
                                match self.observe_save(source, now_ms, may_associate) {
                                    Ok(()) => {}
                                    Err(Error::StorageFull) => {
                                        report.issues.push(Issue::StorageFull)
                                    }
                                    Err(Error::CaptureQueueFull) => {
                                        report.issues.push(Issue::QueueFull)
                                    }
                                    Err(Error::SaveTooLarge) => {
                                        report.issues.push(Issue::SourceTooLarge)
                                    }
                                    Err(e) => return Err(e),
                                }
                            }
                        }
                    }
                    Some(Err(e)) => return Err(e.into()),
                    None => {
                        scanner.primed = true;
                        scanner.entries = None;
                        scanner.done = true;
                        if scanner.optional {
                            scanner.handle = None;
                        }
                    }
                }
                Ok(())
            })();
            // Even an I/O/SQLite error must return the scanner to the actor. Retry
            // the directory from the beginning rather than skipping its failed leaf.
            if outcome.is_err() {
                scanner.entries = None;
                scanner.primed = false;
                scanner.done = matches!(outcome, Err(Error::Io(_) | Error::SourceRejected));
            }
            self.scanners.push_back(scanner);
            if let Err(e) = outcome {
                if matches!(e, Error::Io(_) | Error::SourceRejected) {
                    report.issues.push(Issue::SourceUnavailable);
                } else {
                    return Err(e);
                }
            }
        }
        let mut saved = std::collections::HashSet::new();
        for issue in &report.issues {
            let name = format!("{issue:?}");
            if saved.insert(name.clone()) {
                // One of each kind. A full disk must not turn the report itself into an error.
                let noted = self.db.execute(
                    "INSERT INTO notices(kind) SELECT ?1 WHERE NOT EXISTS(SELECT 1 FROM notices WHERE kind=?1)",
                    [name],
                );
                match noted.map_err(Error::from) {
                    Err(Error::StorageFull) | Ok(_) => {}
                    Err(e) => return Err(e),
                }
            }
        }
        self.db.execute("DELETE FROM notices WHERE id NOT IN (SELECT id FROM notices ORDER BY id DESC LIMIT 512)", [])?;
        let unfinished = self.scanners.iter().any(|s| !s.done);
        if !unfinished {
            self.scanners.iter_mut().for_each(|s| s.done = false);
        }
        report.more_work |= !self.jobs.is_empty() || unfinished;
        Ok(report)
    }
    fn observe_save(
        &mut self,
        source: source::Source,
        now: u64,
        may_associate: bool,
    ) -> Result<()> {
        let file = source.open()?;
        let meta = file.metadata()?;
        if meta.len() > self.config.max_save_bytes {
            return Err(Error::SaveTooLarge);
        }
        if meta.len() == 0 {
            return Ok(());
        }
        let single = source.path.ancestors().skip(1).take(3).any(|p| {
            p.file_name()
                .is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case("Single"))
        });
        let path_key = key(&source.path)?;
        let current = stamp(&file)?;
        let modified_ms = modified_ms(&current).ok_or(Error::InvalidConfiguration)?;
        let previous: Option<(String, u64, Option<String>, Option<String>)> = self
            .db
            .query_row(
                "SELECT stamp,seen,captured,association FROM candidates WHERE path=?",
                [path_key],
                |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let has_candidate = previous.is_some();
        if let Some((old, seen, captured, pinned)) = previous {
            // A file seen "later than now" means the clock was set back, so its wait starts again.
            if old == current && seen <= now {
                if captured.as_deref() != Some(&current)
                    && now.saturating_sub(seen) >= self.config.stable_for_ms
                    && !self.jobs.iter().any(|j| j.source.path == source.path)
                    && self.jobs.len() < MAX_PENDING
                    // A retry time further off than one wait means the clock was set back.
                    && (now >= self.disk_retry_ms || self.disk_retry_ms - now > DISK_RETRY_MS)
                {
                    let association = pinned
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
                        .and_then(|v| {
                            Some(ServerAssociation {
                                account: v["account"].as_str()?.into(),
                                session: v["session"].as_str()?.into(),
                                attempt: v["attempt"].as_str()?.into(),
                                revision: v["revision"].as_u64()?,
                                expires_at_ms: v["expires_at_ms"].as_u64()?,
                                save_after_ms: v["save_after_ms"].as_u64(),
                            })
                        });
                    let status = self.status()?;
                    let reserved: u64 = self.jobs.iter().map(|j| j.size).sum();
                    if status
                        .archive_bytes
                        .saturating_add(reserved)
                        .saturating_add(meta.len())
                        > self.config.max_archive_bytes
                    {
                        // Reported once for each version of the file.
                        let refused = (current, meta.len());
                        if self.refused.get(&source.path) != Some(&refused) {
                            self.refused.insert(source.path, refused);
                            return Err(Error::StorageFull);
                        }
                        return Ok(());
                    }
                    self.refused.remove(&source.path);
                    self.db
                        .execute("INSERT OR IGNORE INTO copies(path) VALUES(?)", [path_key])?;
                    self.jobs.push_back(CopyJob {
                        source,
                        size: meta.len(),
                        stamp: current,
                        linkable_modified_ms: (!single).then_some(modified_ms),
                        offset: 0,
                        hash: Sha256::new(),
                        // Turned off since the file was first seen means it is not queued.
                        association: association.filter(|_| !single && self.config.auto_upload),
                    });
                }
                return Ok(());
            }
        }
        // The bounded candidate cache is not the baseline identity catalog. Never
        // reclassify an unchanged version merely because its cache row was evicted.
        let identity: Option<(String, Option<String>, Option<String>)> = self
            .db
            .query_row(
                "SELECT stamp,captured,association FROM source_identities WHERE path=?",
                [path_key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if identity.is_none() {
            self.forget_gone()?;
        }
        let unchanged = identity.as_ref().is_some_and(|i| i.0 == current);
        // The same file under another name is one Civ has moved, not a new save.
        let moved = |db: &Connection| {
            db.query_row(
                "SELECT association FROM source_identities WHERE captured=? LIMIT 1",
                [&current],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
        };
        let (captured, pinned) = if let Some((_, captured, association)) =
            identity.filter(|i| i.0 == current)
        {
            (captured, association)
        } else if let Some(association) = moved(&self.db)? {
            (Some(current.clone()), association)
        } else {
            (None, self.association.as_ref().filter(|a| !single && may_associate && self.config.auto_upload && a.expires_at_ms > now
                && a.save_after_ms.is_none_or(|after| modified_ms > after && modified_ms <= now))
                .map(|a| serde_json::json!({"account":a.account,"session":a.session,"attempt":a.attempt,"revision":a.revision,"expires_at_ms":a.expires_at_ms,"save_after_ms":a.save_after_ms}).to_string()))
        };
        if captured.as_deref() == Some(&current) {
            return Ok(());
        }
        // Persist first-observation consent even when no candidate slot is free.
        // Otherwise the next scan could mistake an overflow baseline for a new save.
        if !unchanged {
            self.db.execute("INSERT INTO source_identities(path,stamp,captured,association) VALUES(?,?,?,?) ON CONFLICT(path) DO UPDATE SET stamp=excluded.stamp,captured=excluded.captured,association=excluded.association", params![path_key,current,captured,pinned])?;
        }
        let tx = self.db.transaction()?;
        if !has_candidate
            && tx.query_row("SELECT COUNT(*) FROM candidates", [], |r| {
                r.get::<_, i64>(0)
            })? >= MAX_PENDING as i64
        {
            tx.execute("DELETE FROM candidates WHERE path=(SELECT path FROM candidates WHERE captured IS NOT NULL ORDER BY seen LIMIT 1)", [])?;
            if tx.query_row("SELECT COUNT(*) FROM candidates", [], |r| {
                r.get::<_, i64>(0)
            })? >= MAX_PENDING as i64
            {
                return Err(Error::CaptureQueueFull);
            }
        }
        tx.execute("INSERT INTO candidates(path,stamp,size,seen,captured,association) VALUES(?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET stamp=excluded.stamp,size=excluded.size,seen=excluded.seen,captured=excluded.captured,association=excluded.association", params![path_key, current, meta.len() as i64, now as i64, captured, pinned])?;
        tx.commit()?;
        Ok(())
    }
    /// Keeps the list of seen files short. A file that is still there stays on it, so none is
    /// recorded twice.
    fn forget_gone(&mut self) -> Result<()> {
        let count = self
            .db
            .query_row("SELECT COUNT(*) FROM source_identities", [], |r| {
                r.get::<_, i64>(0)
            })?;
        if count < self.forget_at {
            return Ok(());
        }
        let gone = self
            .db
            .prepare("SELECT path FROM source_identities")?
            .query_map([], |r| r.get::<_, String>(0))?
            .filter(|path| path.as_ref().map_or(true, |path| gone(Path::new(path))))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        self.db.execute(
            "DELETE FROM source_identities WHERE path IN (SELECT value FROM json_each(?))",
            [serde_json::to_string(&gone).map_err(std::io::Error::other)?],
        )?;
        self.forget_at = count - gone.len() as i64 + SEEN_STEP;
        Ok(())
    }
    fn copy_step(&mut self, now: u64, max_bytes: usize, report: &mut StepReport) -> Result<()> {
        let Some(mut job) = self.jobs.pop_front() else {
            return Ok(());
        };
        let stage = self.root.join("staging").join(format!(
            "{}.part",
            digest(key(&job.source.path)?.as_bytes())
        ));
        let mut over_budget = false;
        let result = (|| -> Result<bool> {
            let mut source = job.source.open()?;
            if stamp(&source)? != job.stamp {
                return Err(Error::ChangedDuringCopy);
            }
            let mut output = OpenOptions::new()
                .create(true)
                .truncate(job.offset == 0)
                .write(true)
                .open(&stage)?;
            source.seek(SeekFrom::Start(job.offset))?;
            output.seek(SeekFrom::Start(job.offset))?;
            let mut buffer = [0u8; COPY_CHUNK];
            let allowed = max_bytes.min((job.size - job.offset) as usize);
            let mut copied = 0;
            while copied < allowed {
                let count = source.read(&mut buffer[..COPY_CHUNK.min(allowed - copied)])?;
                if count == 0 {
                    return Err(Error::ChangedDuringCopy);
                }
                output.write_all(&buffer[..count])?;
                job.hash.update(&buffer[..count]);
                copied += count;
                job.offset += count as u64;
                report.bytes_read += count;
            }
            #[cfg(test)]
            if let Some(error) = self.write_error {
                return Err(error());
            }
            if job.offset != job.size {
                return Ok(false);
            }
            if stamp(&source)? != job.stamp || stamp(&job.source.open()?)? != job.stamp {
                return Err(Error::ChangedDuringCopy);
            }
            output.sync_all()?;
            drop(output);
            let hash = format!("{:x}", job.hash.clone().finalize());
            let exists = self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM artifacts WHERE hash=?)",
                [&hash],
                |r| r.get::<_, bool>(0),
            )?;
            let status = self.status()?;
            if !exists
                && status.archive_bytes.saturating_add(job.size) > self.config.max_archive_bytes
            {
                over_budget = true;
                return Err(Error::StorageFull);
            }
            self.keep_save(&hash, &stage)?;
            let tx = self.db.transaction()?;
            tx.execute(
                "INSERT OR IGNORE INTO artifacts(hash,bytes,captured,modified) VALUES(?,?,?,?)",
                params![
                    hash,
                    job.size as i64,
                    now as i64,
                    job.linkable_modified_ms.map(|ms| ms as i64)
                ],
            )?;
            if let Some(a) = &job.association {
                if tx.query_row("SELECT COUNT(*) FROM uploads", [], |r| r.get::<_, i64>(0))?
                    < MAX_UPLOADS
                {
                    tx.execute("INSERT OR IGNORE INTO uploads(hash,account,session,attempt,revision) VALUES(?,?,?,?,?)", params![hash, a.account, a.session, a.attempt, a.revision as i64])?;
                } else {
                    report.issues.push(Issue::QueueFull);
                }
            }
            tx.execute(
                "UPDATE candidates SET captured=? WHERE path=? AND stamp=?",
                params![job.stamp, key(&job.source.path)?, job.stamp],
            )?;
            tx.execute(
                "UPDATE source_identities SET captured=? WHERE path=? AND stamp=?",
                params![job.stamp, key(&job.source.path)?, job.stamp],
            )?;
            tx.execute("DELETE FROM copies WHERE path=?", [key(&job.source.path)?])?;
            tx.commit()?;
            self.unread |= !exists;
            report.saves_added += usize::from(!exists);
            Ok(true)
        })();
        match result {
            Ok(false) => self.jobs.push_back(job),
            Ok(true) => {}
            Err(e) => {
                if stage.exists() {
                    fs::remove_file(stage)?;
                }
                // A full disk is not a full budget: wait, and delete nothing.
                if over_budget {
                    let refused = (job.stamp.clone(), job.size);
                    self.refused.insert(job.source.path.clone(), refused);
                } else if disk_full(&e) {
                    self.disk_retry_ms = now.saturating_add(DISK_RETRY_MS);
                }
                report.issues.push(match e {
                    Error::StorageFull => Issue::StorageFull,
                    _ if disk_full(&e) => Issue::StorageFull,
                    Error::ChangedDuringCopy => Issue::SourceChanged,
                    _ => Issue::SourceUnavailable,
                });
                // The database may not take this write either. Opening the store clears it.
                let _ = self
                    .db
                    .execute("DELETE FROM copies WHERE path=?", [key(&job.source.path)?]);
            }
        }
        Ok(())
    }
}

struct HashSink<'a, W> {
    writer: &'a mut W,
    hash: Sha256,
    bytes: u64,
    limit: u64,
}
impl<W: Write> Write for HashSink<'_, W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.bytes.saturating_add(bytes.len() as u64) > self.limit {
            return Err(std::io::Error::from(std::io::ErrorKind::StorageFull));
        }
        let n = self.writer.write(bytes)?;
        self.hash.update(&bytes[..n]);
        self.bytes += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.writer.flush()
    }
}
