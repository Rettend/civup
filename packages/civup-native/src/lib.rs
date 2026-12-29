//! Local-only capture. Run all methods on a blocking worker, never the UI thread.
//! `CaptureStore` has no game discovery/control or network sink. The separate,
//! opt-in `bridge` module adds a typed local game connection; authentication and
//! network uploads remain the native host's responsibility.
//!
//! # Hosting in Tauri
//! Keep a single `CaptureStore` on a blocking worker. Confirm source folders with
//! the player, call `start` only after opting in, and schedule `scan_step` roughly
//! once per second when idle. While `more_work` is true, yield then schedule the
//! next bounded step promptly (for example after 16 ms) so large saves finish
//! before rotation where possible. `stop` pauses scans and pending copies; reopening
//! always starts stopped. Do not create one scanner per webview route. A scan is
//! bounded by directory entries, source bytes and journal lines, not wall time:
//! filesystem calls, SQLite FULL sync and antivirus may still stall a worker.
//!
//! Default work: 64 directory entries, 512 KiB read, 256 journal lines per step;
//! byte budgets must be at least 16 KiB; maximum accepted budgets are 256 entries,
//! 4 MiB and 2048 lines. There are at most eight confirmed source directories,
//! 4096 durable save-path identities, 128 save candidates/copies, 128
//! journal cursors and 50,000 retained observations. SQLite has a separate 64 MiB
//! page ceiling (rollback-journal space is additional); save bytes/count limits
//! include reservations for pending copies. Default archive limit is 2 GiB.
//! No recursive directory walk, permanent service, game call or network listener.
//!
//! # Durability and incomplete writes
//! A save version must keep the same opened-file identity, size and modified time
//! across the configured debounce interval. Confirmed directories are pinned by
//! handle; leaf reads reject symbolic links and Windows reparse points. Replacing
//! a directory pathname cannot redirect a running scanner. Copies are SHA-256
//! hashed in bounded chunks; opened-file identity and metadata are checked before
//! each chunk pass and after copying. Only a synced, renamed
//! blob is entered in SQLite. This captures stable file versions, not proof that
//! Civ finished a semantically valid save: parse validation remains a separate
//! job, and sufficiently long pauses in a writer can still look stable. Game
//! rotation between scans can lose a version; a changed/disappeared source is
//! reported rather than attributed to another match. No source file is modified.
//!
//! Interrupted copies restart from zero, never from an untrusted saved hash state.
//! A removal is written down with the rows it takes, so that opening the store finishes it.
//! Files the store does not know are left alone, and a lost database is rebuilt from the
//! packs and saves. SQLite commits journal observations, cursor
//! offsets and durable quality counters together. Removing a journal cursor first
//! records the missing source and its known unread bytes. Complete newline-terminated
//! records only are consumed. File identity and a bounded tail fingerprint detect replacement;
//! it is not tamper-proof and cannot detect all rewrites with identical boundaries.
//! Power-loss durability still depends on the filesystem. Retention skips pending
//! uploads; explicit `delete` also removes their queue entries. Exports use a
//! temporary sibling and no-clobber persistence, not a partially written final file.
//!
//! # Identity, privacy and uploads
//! Local paths, save names, timestamps, stream IDs and epochs are never canonical
//! match identities. `ServerAssociation` is a placeholder boundary for the native
//! authenticated server client; its constructor does NOT verify authentication.
//! Never expose that constructor as a webview command accepting arbitrary IDs.
//! Supply it only after validating the server's draft/session/attempt/revision
//! response and expiry. No token or credential belongs in this database.
//!
//! Save auto-upload is off by default and is pinned at first observation of that
//! file version, never retroactively enabled for practice captures. A local-only
//! baseline is taken each time capture/context starts, so old saves discovered
//! on startup are not silently assigned to the selected match. Only subsequent
//! versions/files observed in that explicit context are eligible. Candidate eviction
//! does not discard that identity or consent. At the identity-catalog limit, unknown
//! paths are rejected rather than reassigned.
//! Unavailable uncopied candidates are pruned in bounded maintenance without
//! deleting their baseline identities. The `uncopied_saves_lost` metric retains
//! the loss count even after rolling notices disappear.
//! Queue draining requires a fresh server association matching account/session/attempt/revision.
//! A local queue item/idempotency key is not server authorization; the eventual
//! uploader must revalidate permission at the real endpoint and only call
//! `finish_upload(&ticket, &auth, now_ms, true)` after its acknowledged success.
//! Retain the complete `Upload` from `eligible_uploads` for both `open_upload` and
//! `finish_upload`; its content hash, size, kind, scope and idempotency key are
//! checked against the queue. Deleted queue IDs are never reused. There is no fake sink.
//! Manual upload is a separate explicit queue action. `seal_journal` snapshots one
//! explicitly selected observer after recording stops; it does not associate or
//! automatically upload that observer. Upload transport integration is separate.
//! The eventual transport must build a bounded whole-game ZIP and revalidate the
//! server attempt before sending parts; isolated artifacts are not complete analysis.
//! `attempt_upload_snapshot` returns the complete retained ticket set for a fresh
//! exact attempt, including already-acknowledged saves and not-yet-due retries,
//! and never just a prefix of it. `open_attempt_upload` reads those
//! exact tickets, including done rows, for cumulative ZIP construction. Legacy
//! `eligible_uploads` remains the due-pending scheduler; `open_upload` stays pending-only.
//!
//! Journal exports and sealed artifacts start with a `capture_quality` JSONL header
//! (`capture_format: 1`, separate from producer protocol 1), then sanitized producer
//! records. The header includes durable conflict, invalid/oversized-line, reset,
//! producer-loss, missing-source and read-error counters, known unread-byte loss,
//! and up to 128 observed gap ranges. It is included in the content hash.
//! `artifact_quality` reads that immutable header, not the rolling status notices.
//!
//! Status/list methods expose capture metadata and loss, not combat payloads or
//! live tactical analysis. Raw combat export/sealing requires recording stopped;
//! it is local evidence, not a game-completion/publication authorization. Public
//! post-game access and accepted reload lineage belong to the server/desktop
//! association flow. Never sum observer streams or treat an epoch as an attempt.
//! Applied HP remains unavailable; the raw retaliation and defense fields retain
//! their producer meaning. `interceptor`/`anti_air` mean non-nil raw ID presence
//! only, including placeholder/shared IDs; coverage code 5 means no shutdown hook.
//! The copied protocol fixture is synthetic; no proprietary save is distributed.
//! Persisted producer status describes that file's observations, not proof that
//! its process or hook is still running. Host process/capability discovery is separate.
//! Fixture provenance: Goaterino/Civ6-BetterGameExperience (BGE), protocol-1 telemetry
//! fixture, unchanged from commit 020cdef4c549282119cd08f99fec88a52367f0d8 through the
//! BGE 0.12 companion revision a57b8c8b51da19753cd7e973cd42aefeb37453f4 (MIT; see fixture LICENSE).
pub mod bridge;
mod export;
pub use export::{ExportLease, GameHold};
mod files;
pub use files::*;
mod games;
pub use games::*;
mod journal;
mod pack;
pub use pack::{PackJob, Packed};
mod source;
mod store;
pub use store::*;
#[cfg(test)]
mod tests;

use serde::Serialize;

#[derive(Debug)]
pub enum Error {
    Io(std::io::Error),
    Database(rusqlite::Error),
    InvalidConfiguration,
    AlreadyOpen,
    NotRecording,
    StorageFull,
    NotAuthorized,
    NotFound,
    ChangedDuringCopy,
    ExportWhileRecording,
    InvalidJournal,
    SaveTooLarge,
    CaptureQueueFull,
    SourceRejected,
    ExportCancelled,
    ExportSourceChanged,
    InUse,
    ArchiveNotReady,
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Io(_) | Self::Database(_) => "The local recording could not be saved.",
            Self::InvalidConfiguration => "Check the recording folders and storage limits.",
            Self::AlreadyOpen => "This recording folder is already in use.",
            Self::NotRecording => "Start recording before scanning for saves.",
            Self::StorageFull => "Recording storage is full. Delete older recordings to make room.",
            Self::NotAuthorized => "Sign in and select an available match before uploading.",
            Self::NotFound => "This recording is no longer available.",
            Self::ChangedDuringCopy => "The save changed while it was being copied.",
            Self::ExportWhileRecording => "Stop recording before exporting combat records.",
            Self::InvalidJournal => "Some combat records could not be read.",
            Self::SaveTooLarge => "This save is larger than the recording limit.",
            Self::CaptureQueueFull => "The recording file limit has been reached.",
            Self::SourceRejected => "This recording file changed or could not be read.",
            Self::ExportCancelled => "The export was cancelled.",
            Self::ExportSourceChanged => "Part of this recording is damaged.",
            Self::ArchiveNotReady => "CivUp is still sorting your games. Try again in a moment.",
            Self::InUse => "This game is in use.",
        })
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        if matches!(&e, rusqlite::Error::SqliteFailure(code, _) if code.code == rusqlite::ErrorCode::DiskFull)
        {
            Self::StorageFull
        } else {
            Self::Database(e)
        }
    }
}
pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Default, Clone, Serialize)]
pub struct StepReport {
    pub more_work: bool,
    pub entries_checked: usize,
    pub bytes_read: usize,
    pub lines_read: usize,
    pub saves_added: usize,
    pub journal_records_added: usize,
    pub issues: Vec<Issue>,
}
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub enum Issue {
    UncopiedSaveUnavailable,
    SourceUnavailable,
    SourceChanged,
    SourceTooLarge,
    QueueFull,
    JournalInvalid,
    JournalReset,
    JournalSourceMissing,
    JournalLineTooLong,
    SequenceGap,
    ConflictingObservation,
    ProducerLoss,
    StorageFull,
}
