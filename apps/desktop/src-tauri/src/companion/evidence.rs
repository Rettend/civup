//! Private, typed bridge evidence, not original producer journal bytes.
//!
//! `directory` must be a dedicated child of Game's authenticated owner/executable
//! directory. Keep its sole owner on the same worker as the locked BridgeClient.
//! Neither account selection nor process-liveness authority comes from these files.
//! Persist every batch member here before ACKing its opaque native receipt.
use super::game::PendingOutcome;
use super::model::{Failure, Result};
use civup_native::bridge::{
    BridgeQuality, BridgeRecord, CommandOutcome, CompletedCommand, RetainedBridgeStream,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAX_BYTES: u64 = 64 * 1024 * 1024;
// Counts streams as well as observations/commands, allowing well over 128 streams.
const MAX_ENTRIES: usize = 4096;
const CHUNK: usize = 64 * 1024;
const FORMAT: &str = "civup-typed-bridge-evidence-v1";

pub(super) struct Evidence {
    directory: PathBuf,
    scope: String,
    max_bytes: u64,
    max_entries: usize,
    inventory: Inventory,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum EvidenceState {
    Retained,
    ForgetPending,
    Ended,
}

/// Safe for ordinary UI state: no native stream names, roster, IDs or payloads.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EvidenceMetadata {
    pub id: String,
    pub state: EvidenceState,
    pub observations: usize,
    pub commands: usize,
    pub typed_outcomes: usize,
    pub bytes: u64,
    pub report_pinned: bool,
    pub known_unread_bytes: Option<u64>,
    // A consumed cursor does not prove that a final producer tail was read.
    pub journal_tail_complete: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Envelope {
    format: String,
    scope: String,
    sha256: String,
    payload: Value,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamEvidence {
    stream: String,
    state: EvidenceState,
    report_pinned: bool,
    journal_tail_complete: bool,
    retained: Option<RetainedMetadata>,
    quality: Option<BridgeQuality>,
    observations: BTreeMap<u64, Observation>,
    commands: BTreeMap<u32, SavedCommand>,
}

// RetainedBridgeStream and CommandTicket deliberately implement Serialize only.
// These private disk shapes retain every field without manufacturing native tickets.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetainedMetadata {
    stream: String,
    cursor_offset: u64,
    seen_bytes: u64,
    last_sequence: u64,
    skipping_oversized_line: bool,
    inbox_records: u32,
    completed_commands: u32,
    pending_command_seq: Option<u32>,
    pending_ambiguous: bool,
    selected: bool,
}
impl From<&RetainedBridgeStream> for RetainedMetadata {
    fn from(value: &RetainedBridgeStream) -> Self {
        Self {
            stream: value.stream.clone(),
            cursor_offset: value.cursor_offset,
            seen_bytes: value.seen_bytes,
            last_sequence: value.last_sequence,
            skipping_oversized_line: value.skipping_oversized_line,
            inbox_records: value.inbox_records,
            completed_commands: value.completed_commands,
            pending_command_seq: value.pending_command_seq,
            pending_ambiguous: value.pending_ambiguous,
            selected: value.selected,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Observation {
    received_at_ms: u64,
    record: BridgeRecord,
    pending: Option<PendingOutcome>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct SavedTicket {
    store_id: String,
    id: i64,
    stream: String,
    seq: u32,
    sha256: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SavedCommand {
    received_at_ms: u64,
    ticket: SavedTicket,
    outcome: CommandOutcome,
}

struct Entry {
    body: StreamEvidence,
    bytes: u64,
    sha256: String,
}
#[derive(Default)]
struct Inventory {
    entries: BTreeMap<String, Entry>,
    bytes: u64,
    items: usize,
}

/// An open, immutable source snapshot. File is Send; no worker/client is borrowed.
/// Replacing/removing the archive path cannot redirect this snapshot to another file.
pub(super) struct EvidenceExport {
    file: File,
    directory: PathBuf,
    bytes: u64,
    sha256: String,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn invalid() -> Failure {
    Failure::new("evidence_invalid")
}
fn io(error: impl std::fmt::Debug) -> Failure {
    Failure::diagnostic("storage_failed", error)
}
fn json<T: Serialize>(value: &T) -> Result<Value> {
    serde_json::to_value(value).map_err(io)
}
/// Whether everything saved is still understood. Newer builds may add fields of their own.
fn keeps(current: &Value, saved: &Value) -> bool {
    match (current, saved) {
        (Value::Object(current), Value::Object(saved)) => saved
            .iter()
            .all(|(key, value)| current.get(key).is_some_and(|now| keeps(now, value))),
        (Value::Array(current), Value::Array(saved)) => {
            current.len() == saved.len() && current.iter().zip(saved).all(|(a, b)| keeps(a, b))
        }
        _ => current == saved,
    }
}
fn regular(path: &Path) -> Result<fs::Metadata> {
    let metadata = fs::symlink_metadata(path).map_err(io)?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err(invalid());
    }
    Ok(metadata)
}
/// Open the file itself, never the target of a reparse point/symlink. On Windows
/// deny in-place writers while permitting atomic replacement and snapshot removal.
fn open_regular(path: &Path) -> Result<File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000).share_mode(0x1 | 0x4);
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(0x2_0000); // O_NOFOLLOW
    }
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(0x100); // O_NOFOLLOW
    }
    #[cfg(not(any(
        windows,
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd"
    )))]
    return Err(invalid());
    let file = options.open(path).map_err(io)?;
    let metadata = file.metadata().map_err(io)?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err(invalid());
    }
    Ok(file)
}
#[cfg(windows)]
fn replace_open_snapshot(source: &Path, destination: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn ReplaceFileW(
            replaced: *const u16,
            replacement: *const u16,
            backup: *const u16,
            flags: u32,
            exclude: *mut std::ffi::c_void,
            reserved: *mut std::ffi::c_void,
        ) -> i32;
        fn SetFileAttributesW(path: *const u16, attributes: u32) -> i32;
    }
    let source = source
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let destination = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    // MoveFileEx(REPLACE_EXISTING), used by tempfile::persist, refuses our open
    // read-only snapshots. ReplaceFile preserves those handles with DELETE sharing.
    let success = unsafe {
        SetFileAttributesW(source.as_ptr(), 0x80) != 0
            && ReplaceFileW(
                destination.as_ptr(),
                source.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ) != 0
    };
    if !success {
        return Err(io(std::io::Error::last_os_error()));
    }
    Ok(())
}
fn is_link(metadata: &fs::Metadata) -> bool {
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
fn valid_stream(stream: &str) -> bool {
    stream.split_once('-').is_some_and(|(pid, nonce)| {
        pid.parse::<u32>()
            .is_ok_and(|number| number > 0 && number.to_string() == pid)
            && nonce.len() == 32
            && nonce.bytes().all(|b| b.is_ascii_hexdigit())
    })
}

impl StreamEvidence {
    fn new(stream: &str) -> Result<Self> {
        if !valid_stream(stream) {
            return Err(invalid());
        }
        Ok(Self {
            stream: stream.into(),
            state: EvidenceState::Retained,
            report_pinned: false,
            journal_tail_complete: false,
            retained: None,
            quality: None,
            observations: BTreeMap::new(),
            commands: BTreeMap::new(),
        })
    }
    fn items(&self) -> usize {
        1 + self.observations.len() + self.commands.len()
    }
    fn drained(&self) -> bool {
        self.retained.as_ref().is_some_and(|r| {
            r.inbox_records == 0
                && r.completed_commands == 0
                && r.pending_command_seq.is_none()
                && !r.pending_ambiguous
        })
    }
    fn validate(&self) -> Result<()> {
        if !valid_stream(&self.stream)
            || self.journal_tail_complete
            || self.retained.is_some() != self.quality.is_some()
            || self
                .retained
                .as_ref()
                .is_some_and(|r| r.stream != self.stream)
            || (self.state != EvidenceState::Retained && !self.drained())
        {
            return Err(invalid());
        }
        for (seq, observation) in &self.observations {
            if *seq == 0
                || observation.record.protocol != 1
                || observation.record.stream != self.stream
                || observation.record.seq != *seq
                || observation.pending.as_ref().is_some_and(|p| {
                    p.record != observation.record || p.received_at_ms != observation.received_at_ms
                })
            {
                return Err(invalid());
            }
        }
        for (seq, command) in &self.commands {
            if *seq == 0
                || command.ticket.seq != *seq
                || command.ticket.stream != self.stream
                || command.ticket.id <= 0
                || command.ticket.store_id.is_empty()
                || command.ticket.sha256.len() != 64
                || !command.ticket.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(invalid());
            }
        }
        Ok(())
    }
}

impl Evidence {
    /// Validate other owner-scoped archives once on executable open. Never open
    /// another BridgeClient, follow a link, or adopt another account's evidence.
    pub(super) fn sibling_archives(root: &Path, key: &str) -> Result<Vec<PathBuf>> {
        let (owner, _) = key.split_once('-').ok_or_else(invalid)?;
        let prefix = format!("{owner}-");
        let mut archives = Vec::new();
        let mut scopes = 0;
        for entry in fs::read_dir(root).map_err(io)? {
            let entry = entry.map_err(io)?;
            let name = entry.file_name();
            let Some(name) = name
                .to_str()
                .filter(|n| n.starts_with(&prefix) && *n != key)
            else {
                continue;
            };
            let suffix = &name[prefix.len()..];
            let metadata = fs::symlink_metadata(entry.path()).map_err(io)?;
            scopes += 1;
            if scopes > 64
                || suffix.len() != 64
                || !suffix.bytes().all(|b| b.is_ascii_hexdigit())
                || !metadata.is_dir()
                || is_link(&metadata)
            {
                return Err(invalid());
            }
            let path = entry.path().join("evidence");
            match fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => archives.push(path),
                Ok(_) => return Err(invalid()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(io(error)),
            }
        }
        Ok(archives)
    }
    pub(super) fn open(directory: PathBuf) -> Result<Self> {
        fs::create_dir_all(&directory).map_err(io)?;
        let metadata = fs::symlink_metadata(&directory).map_err(io)?;
        if !metadata.is_dir() || is_link(&metadata) {
            return Err(invalid());
        }
        let directory = directory.canonicalize().map_err(io)?;
        let scope = digest(directory.as_os_str().to_string_lossy().as_bytes());
        let mut archive = Self {
            directory,
            scope,
            max_bytes: MAX_BYTES,
            max_entries: MAX_ENTRIES,
            inventory: Inventory::default(),
        };
        // One bounded validation pass. This object's sole owner shares the native
        // bridge lock; external additions are never adopted without reopening.
        archive.inventory = archive.scan()?;
        Ok(archive)
    }

    fn id(&self, stream: &str) -> String {
        digest(format!("{}\0{stream}", self.scope).as_bytes())
    }
    fn path(&self, id: &str) -> Result<PathBuf> {
        if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Failure::new("evidence_missing"));
        }
        Ok(self.directory.join(format!("{id}.json")))
    }
    fn decode(&self, id: &str, bytes: &[u8]) -> Result<StreamEvidence> {
        let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| invalid())?;
        if envelope.format != FORMAT
            || envelope.scope != self.scope
            || digest(&serde_json::to_vec(&envelope.payload).map_err(io)?) != envelope.sha256
        {
            return Err(invalid());
        }
        let body: StreamEvidence =
            serde_json::from_value(envelope.payload.clone()).map_err(|_| invalid())?;
        body.validate()?;
        // Refuse fields a different version understands instead of dropping them on save.
        if self.id(&body.stream) != id || !keeps(&json(&body)?, &envelope.payload) {
            return Err(invalid());
        }
        Ok(body)
    }
    fn read(&self, id: &str) -> Result<(StreamEvidence, File, Vec<u8>)> {
        let path = self.path(id)?;
        if regular(&path)?.len() > self.max_bytes {
            return Err(Failure::new("storage_full"));
        }
        let mut file = open_regular(&path)?;
        let mut bytes = Vec::new();
        (&mut file)
            .take(self.max_bytes + 1)
            .read_to_end(&mut bytes)
            .map_err(io)?;
        if bytes.len() as u64 > self.max_bytes {
            return Err(Failure::new("storage_full"));
        }
        Ok((self.decode(id, &bytes)?, file, bytes))
    }
    fn scan(&self) -> Result<Inventory> {
        let mut inventory = Inventory {
            entries: BTreeMap::new(),
            bytes: 0,
            items: 0,
        };
        for entry in fs::read_dir(&self.directory).map_err(io)? {
            let entry = entry.map_err(io)?;
            if entry.file_name() == "reports" {
                let metadata = fs::symlink_metadata(entry.path()).map_err(io)?;
                if !metadata.is_dir() || is_link(&metadata) {
                    return Err(invalid());
                }
                continue;
            }
            // Unknown and legacy files are preserved, never interpreted as empty state.
            let name = entry.file_name().into_string().map_err(|_| invalid())?;
            if name.starts_with(".pending-") {
                // A save that stopped before its rename: the previous record is still whole.
                regular(&entry.path())?;
                fs::remove_file(entry.path()).map_err(io)?;
                continue;
            }
            let id = name.strip_suffix(".json").ok_or_else(invalid)?;
            self.path(id)?;
            let size = regular(&entry.path())?.len();
            inventory.bytes = inventory.bytes.checked_add(size).ok_or_else(invalid)?;
            if inventory.bytes > self.max_bytes || inventory.entries.len() >= self.max_entries {
                return Err(Failure::new("storage_full"));
            }
            let (body, _, bytes) = self.read(id)?;
            if bytes.len() as u64 != size {
                return Err(Failure::new("evidence_conflict"));
            }
            inventory.items = inventory
                .items
                .checked_add(body.items())
                .ok_or_else(invalid)?;
            if inventory.items > self.max_entries {
                return Err(Failure::new("storage_full"));
            }
            inventory.entries.insert(
                id.into(),
                Entry {
                    body,
                    bytes: size,
                    sha256: digest(&bytes),
                },
            );
        }
        Ok(inventory)
    }
    fn save(&mut self, body: StreamEvidence, adding_evidence: bool) -> Result<()> {
        body.validate()?;
        let id = self.id(&body.stream);
        let old = self.inventory.entries.get(&id);
        let old_bytes = old.map_or(0, |e| e.bytes);
        let old_items = old.map_or(0, |e| e.body.items());
        let replacing = old.is_some();
        // Keep the verified immutable old handle through replacement. Never refresh
        // expected hashes from changed files, and never inspect unrelated streams.
        let _original = if replacing {
            Some(self.verified_source(&id)?)
        } else {
            None
        };
        let payload = json(&body)?;
        let bytes = serde_json::to_vec(&Envelope {
            format: FORMAT.into(),
            scope: self.scope.clone(),
            sha256: digest(&serde_json::to_vec(&payload).map_err(io)?),
            payload,
        })
        .map_err(io)?;
        // Include temporary replacement space. New records also reserve the largest
        // stream's replacement and 1/16 of the quota for final metadata/state changes.
        // Otherwise a full archive could not mark an ended stream removable.
        let final_bytes = self.inventory.bytes - old_bytes + bytes.len() as u64;
        let largest = self
            .inventory
            .entries
            .iter()
            .filter(|(existing_id, _)| *existing_id != &id)
            .map(|(_, entry)| entry.bytes)
            .chain(std::iter::once(bytes.len() as u64))
            .max()
            .unwrap_or(0);
        let final_items = self.inventory.items - old_items + body.items();
        if self.inventory.bytes.saturating_add(bytes.len() as u64) > self.max_bytes
            || (adding_evidence
                && final_bytes
                    .saturating_add(largest)
                    .saturating_add(self.max_bytes / 16)
                    > self.max_bytes)
            || final_items > self.max_entries
        {
            return Err(Failure::new("storage_full"));
        }
        let mut temporary = tempfile::Builder::new()
            .prefix(".pending-")
            .tempfile_in(&self.directory)
            .map_err(io)?;
        temporary.write_all(&bytes).map_err(io)?;
        temporary.flush().map_err(io)?;
        temporary.as_file().sync_all().map_err(io)?;
        let path = self.path(&id)?;
        let file = if replacing {
            #[cfg(windows)]
            {
                // ReplaceFile opens its replacement without WRITE sharing. Close
                // tempfile's writer first while retaining its cleanup path guard.
                let source = temporary.into_temp_path();
                replace_open_snapshot(&source, &path)?;
                fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(path)
                    .map_err(io)?
            }
            #[cfg(not(windows))]
            {
                temporary.persist(path).map_err(io)?
            }
        } else {
            temporary.persist_noclobber(path).map_err(io)?
        };
        file.sync_all().map_err(io)?;
        // No cache mutation before every persistence step succeeds. A failed final
        // sync may require reopen; it never silently trusts new on-disk contents.
        self.inventory.entries.insert(
            id,
            Entry {
                body,
                bytes: bytes.len() as u64,
                sha256: digest(&bytes),
            },
        );
        self.inventory.bytes = final_bytes;
        self.inventory.items = final_items;
        Ok(())
    }
    fn existing(&self, id: &str) -> Result<&StreamEvidence> {
        self.path(id)?;
        self.inventory
            .entries
            .get(id)
            .map(|e| &e.body)
            .ok_or_else(|| Failure::new("evidence_missing"))
    }

    fn source(&self, id: &str) -> Result<File> {
        self.existing(id)?;
        let entry = &self.inventory.entries[id];
        let file = open_regular(&self.path(id)?)?;
        if file.metadata().map_err(io)?.len() != entry.bytes {
            return Err(Failure::new("evidence_conflict"));
        }
        Ok(file)
    }

    /// Validate only the touched stream against its original cached bytes. No JSON
    /// decoding or inventory refresh. Export defers this hash to its copy worker.
    fn verified_source(&self, id: &str) -> Result<File> {
        let mut file = self.source(id)?;
        let expected = &self.inventory.entries[id];
        let mut bytes = 0u64;
        let mut hasher = Sha256::new();
        let mut buffer = [0u8; CHUNK];
        loop {
            let count = file.read(&mut buffer).map_err(io)?;
            if count == 0 {
                break;
            }
            bytes = bytes.checked_add(count as u64).ok_or_else(invalid)?;
            if bytes > expected.bytes {
                return Err(Failure::new("evidence_conflict"));
            }
            hasher.update(&buffer[..count]);
        }
        if bytes != expected.bytes || format!("{:x}", hasher.finalize()) != expected.sha256 {
            return Err(Failure::new("evidence_conflict"));
        }
        Ok(file)
    }

    /// Replay returns the ORIGINAL pin (including None), never a fresh match binding.
    pub(super) fn preserve_observation(
        &mut self,
        record: &BridgeRecord,
        pending: &Option<PendingOutcome>,
        now: u64,
    ) -> Result<Option<PendingOutcome>> {
        if pending.as_ref().is_some_and(|p| p.record != *record) {
            return Err(Failure::new("evidence_conflict"));
        }
        let id = self.id(&record.stream);
        if let Some(entry) = self.inventory.entries.get(&id) {
            if let Some(old) = entry.body.observations.get(&record.seq) {
                if old.record != *record {
                    return Err(Failure::new("evidence_conflict"));
                }
                self.verified_source(&id)?;
                return Ok(old.pending.clone());
            }
        }
        let mut body = match self.inventory.entries.get(&id) {
            Some(entry) => entry.body.clone(),
            None => StreamEvidence::new(&record.stream)?,
        };
        if body.state == EvidenceState::Ended {
            return Err(Failure::new("evidence_busy"));
        }
        body.state = EvidenceState::Retained;
        let mut pending = pending.clone();
        if let Some(pending) = &mut pending {
            pending.received_at_ms = now;
        }
        body.observations.insert(
            record.seq,
            Observation {
                received_at_ms: now,
                record: record.clone(),
                pending: pending.clone(),
            },
        );
        self.save(body, true)?;
        Ok(pending)
    }

    /// Only ACK completed.ticket after this succeeds. Full native outcome is retained.
    pub(super) fn preserve_command(
        &mut self,
        completed: &CompletedCommand,
        now: u64,
    ) -> Result<()> {
        let stream = completed.ticket.stream();
        let id = self.id(stream);
        let ticket: SavedTicket = serde_json::from_value(json(&completed.ticket)?).map_err(io)?;
        if let Some(old) = self
            .inventory
            .entries
            .get(&id)
            .and_then(|entry| entry.body.commands.get(&ticket.seq))
        {
            return if old.ticket == ticket && old.outcome == completed.outcome {
                self.verified_source(&id)?;
                Ok(())
            } else {
                Err(Failure::new("evidence_conflict"))
            };
        }
        let mut body = match self.inventory.entries.get(&id) {
            Some(entry) => entry.body.clone(),
            None => StreamEvidence::new(stream)?,
        };
        if body.state == EvidenceState::Ended {
            return Err(Failure::new("evidence_busy"));
        }
        body.state = EvidenceState::Retained;
        body.commands.insert(
            ticket.seq,
            SavedCommand {
                received_at_ms: now,
                ticket,
                outcome: completed.outcome.clone(),
            },
        );
        self.save(body, true)
    }

    /// Persist final metadata/quality after draining ACKs, before forgetting natively.
    /// These are retained counters, NOT liveness proof. Final journal tail stays unknown.
    pub(super) fn preserve_stream(
        &mut self,
        retained: &RetainedBridgeStream,
        quality: &BridgeQuality,
    ) -> Result<String> {
        self.stream_metadata(retained, quality, EvidenceState::Retained)
    }
    /// Native forget already succeeded. A crash before this one final write may
    /// leave an export-only retained archive; absence is never ended proof.
    pub(super) fn finish_stream(
        &mut self,
        retained: &RetainedBridgeStream,
        quality: &BridgeQuality,
    ) -> Result<String> {
        self.stream_metadata(retained, quality, EvidenceState::Ended)
    }
    fn stream_metadata(
        &mut self,
        retained: &RetainedBridgeStream,
        quality: &BridgeQuality,
        state: EvidenceState,
    ) -> Result<String> {
        let id = self.id(&retained.stream);
        let metadata = RetainedMetadata::from(retained);
        if let Some(entry) = self.inventory.entries.get(&id) {
            if entry.body.state == state
                && entry.body.retained.as_ref() == Some(&metadata)
                && entry.body.quality.as_ref() == Some(quality)
            {
                return Ok(id);
            }
        }
        let mut body = match self.inventory.entries.get(&id) {
            Some(entry) => entry.body.clone(),
            None => StreamEvidence::new(&retained.stream)?,
        };
        if body.state == EvidenceState::Ended {
            return Err(Failure::new("evidence_conflict"));
        }
        if let Some(old) = &body.quality {
            let old = json(old)?;
            let new = json(quality)?;
            if old
                .as_object()
                .ok_or_else(invalid)?
                .iter()
                .any(|(key, value)| new.get(key).and_then(Value::as_u64) < value.as_u64())
            {
                return Err(Failure::new("evidence_conflict"));
            }
        }
        body.state = state;
        body.retained = Some(metadata);
        body.quality = Some(quality.clone());
        let adding = !self.inventory.entries.contains_key(&id);
        self.save(body, adding)?;
        Ok(id)
    }

    /// Legacy fixture support. Production no longer writes an intent for a probe.
    #[cfg(test)]
    pub(super) fn mark_forget_pending(&mut self, id: &str) -> Result<()> {
        let body = self.existing(id)?;
        if body.state == EvidenceState::Ended {
            return Err(Failure::new("evidence_busy"));
        }
        if !body.drained() {
            return Err(Failure::new("bridge_pending"));
        }
        if body.state == EvidenceState::ForgetPending {
            return Ok(());
        }
        let mut body = body.clone();
        body.state = EvidenceState::ForgetPending;
        self.save(body, false)
    }

    /// Legacy fixture support. Production finalizes through finish_stream only
    /// after native forget succeeded, never by interpreting absence.
    #[cfg(test)]
    pub(super) fn mark_ended(&mut self, id: &str) -> Result<()> {
        let body = self.existing(id)?;
        if body.state == EvidenceState::Ended {
            return Ok(());
        }
        if body.state != EvidenceState::ForgetPending {
            return Err(Failure::new("evidence_busy"));
        }
        let mut body = body.clone();
        body.state = EvidenceState::Ended;
        self.save(body, false)
    }

    /// Cached metadata only, not a live filesystem integrity claim. Payload reads,
    /// mutations and exports validate the selected source without refreshing hashes.
    pub(super) fn list(&self) -> Result<Vec<EvidenceMetadata>> {
        Ok(self
            .inventory
            .entries
            .iter()
            .map(|(id, entry)| EvidenceMetadata {
                id: id.clone(),
                state: entry.body.state,
                observations: entry.body.observations.len(),
                commands: entry.body.commands.len(),
                typed_outcomes: entry
                    .body
                    .observations
                    .values()
                    .filter(|o| o.pending.is_some())
                    .count(),
                bytes: entry.bytes,
                report_pinned: entry.body.report_pinned,
                known_unread_bytes: entry
                    .body
                    .retained
                    .as_ref()
                    .map(|r| r.seen_bytes.saturating_sub(r.cursor_offset)),
                journal_tail_complete: false,
            })
            .collect())
    }

    /// Native-worker use only; never serialize this value in ordinary UI metadata.
    pub(super) fn stream(&self, id: &str) -> Result<String> {
        Ok(self.existing(id)?.stream.clone())
    }

    /// Native-only inputs for a bounded result/report view. Original pins are never
    /// rebound to a fresh context; callers must revalidate them before reporting.
    pub(super) fn outcomes(&self, id: &str) -> Result<Vec<PendingOutcome>> {
        self.verified_source(id)?;
        Ok(self
            .existing(id)?
            .observations
            .values()
            .filter_map(|observation| observation.pending.clone())
            .collect())
    }

    pub(super) fn quality(&self, stream: &str) -> Option<&BridgeQuality> {
        let entry = self.inventory.entries.get(&self.id(stream))?;
        entry.body.quality.as_ref()
    }
    pub(super) fn records(&self) -> impl Iterator<Item = &BridgeRecord> {
        self.inventory
            .entries
            .values()
            .flat_map(|entry| entry.body.observations.values())
            .map(|observation| &observation.record)
    }

    /// The report consumer must pin BEFORE starting a request, and unpin only after
    /// resolving every accepted/uncertain receipt which depends on this evidence.
    pub(super) fn set_report_pin(&mut self, id: &str, pinned: bool) -> Result<()> {
        let body = self.existing(id)?;
        if body.report_pinned == pinned {
            self.verified_source(id)?;
            return Ok(());
        }
        let mut body = body.clone();
        body.report_pinned = pinned;
        self.save(body, false)
    }

    /// Conventional directory for UNRESOLVED report receipts/intents only. Any entry
    /// (including corrupt/unknown files) conservatively prevents evidence removal.
    /// A sibling reports/ is also checked for callers using owner-level report storage.
    pub(super) fn reports_directory(&self) -> PathBuf {
        self.directory.join("reports")
    }

    pub(super) fn export(&self, id: &str) -> Result<EvidenceExport> {
        let file = self.source(id)?;
        let entry = &self.inventory.entries[id];
        Ok(EvidenceExport {
            file,
            directory: self.directory.clone(),
            bytes: entry.bytes,
            sha256: entry.sha256.clone(),
        })
    }

    fn removal_allowed(&self, id: &str) -> Result<()> {
        let body = self.existing(id)?;
        if body.report_pinned {
            return Err(Failure::new("evidence_busy"));
        }
        for directory in [
            self.reports_directory(),
            self.directory.parent().ok_or_else(invalid)?.join("reports"),
        ] {
            match fs::symlink_metadata(&directory) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(io(e)),
                Ok(metadata) if !metadata.is_dir() || is_link(&metadata) => return Err(invalid()),
                Ok(_) => {}
            }
            if fs::read_dir(directory)
                .map_err(io)?
                .next()
                .transpose()
                .map_err(io)?
                .is_some()
            {
                return Err(Failure::new("evidence_busy"));
            }
        }
        Ok(())
    }
    /// Explicit local-only capacity recovery. Keep a retained stream marker and
    /// all native inbox/command data; this is not an ACK or ended-process claim.
    pub(super) fn discard_contents(&mut self, id: &str) -> Result<()> {
        self.removal_allowed(id)?;
        let body = self.existing(id)?;
        if body.state == EvidenceState::Ended {
            return Err(Failure::new("evidence_busy"));
        }
        let mut body = body.clone();
        body.observations.clear();
        body.commands.clear();
        body.state = EvidenceState::Retained;
        self.save(body, false)
    }
    #[cfg(test)]
    pub(super) fn set_test_quota(&mut self, items: usize) {
        self.max_entries = items;
    }

    pub(super) fn remove(&mut self, id: &str) -> Result<()> {
        self.removal_allowed(id)?;
        if self.existing(id)?.state != EvidenceState::Ended {
            return Err(Failure::new("evidence_busy"));
        }
        let _original = self.verified_source(id)?;
        fs::remove_file(self.path(id)?).map_err(io)?;
        if let Some(removed) = self.inventory.entries.remove(id) {
            self.inventory.bytes -= removed.bytes;
            self.inventory.items -= removed.body.items();
        }
        Ok(())
    }
}

impl EvidenceExport {
    /// `cancelled` must include the native owner's credential-generation check.
    /// It is checked at least once per 64 KiB and before atomic publication.
    /// Neither cancellation nor any failure replaces/deletes an existing destination.
    pub(super) fn copy_to(
        mut self,
        destination: &Path,
        mut cancelled: impl FnMut() -> bool,
    ) -> Result<()> {
        let check = |cancelled: &mut dyn FnMut() -> bool| {
            if cancelled() {
                Err(Failure::new("evidence_cancelled"))
            } else {
                Ok(())
            }
        };
        check(&mut cancelled)?;
        if !destination.is_absolute() {
            return Err(invalid());
        }
        let parent = destination
            .parent()
            .ok_or_else(invalid)?
            .canonicalize()
            .map_err(io)?;
        if parent.starts_with(&self.directory) {
            return Err(invalid());
        }
        let destination = parent.join(destination.file_name().ok_or_else(invalid)?);
        let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(io)?;
        let mut copied = 0u64;
        let mut hasher = Sha256::new();
        let mut buffer = [0u8; CHUNK];
        loop {
            check(&mut cancelled)?;
            let count = self.file.read(&mut buffer).map_err(io)?;
            if count == 0 {
                break;
            }
            copied = copied.checked_add(count as u64).ok_or_else(invalid)?;
            if copied > self.bytes {
                return Err(Failure::new("evidence_conflict"));
            }
            temporary.write_all(&buffer[..count]).map_err(io)?;
            hasher.update(&buffer[..count]);
        }
        if copied != self.bytes || format!("{:x}", hasher.finalize()) != self.sha256 {
            return Err(Failure::new("evidence_conflict"));
        }
        temporary.flush().map_err(io)?;
        temporary.as_file().sync_all().map_err(io)?;
        check(&mut cancelled)?;
        temporary
            .persist_noclobber(destination)
            .map_err(io)?
            .sync_all()
            .map_err(io)?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "evidence_tests.rs"]
mod tests;
