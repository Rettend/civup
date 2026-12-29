//! Open-handle export; no SQLite connection or source pathname leaves the actor.
use crate::{pack, Artifact, Error, Result};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
};

/// Short-lived OS handle pin, not a durable upload/retention pin. Send this to a
/// blocking copy worker after the store authorizes the artifact. Deleting its
/// catalog/blob pathname does not redirect this opened handle. Do not concurrently
/// read/seek cloned handles during `copy_to`; shared file offsets may interfere.
pub struct ExportLease {
    /// The save's own file, or the pack holding it.
    file: File,
    packed: Option<(u32, PathBuf)>,
    /// What has been checked against the hash: the save rebuilt, or the save's own file.
    checked: OnceLock<File>,
    artifact: Artifact,
    blob: Arc<PathBuf>,
}
/// Blobs with a lease still alive, and games held whole, in any store.
static READERS: Mutex<Vec<Weak<PathBuf>>> = Mutex::new(Vec::new());
pub(crate) fn keep_open(path: PathBuf) -> Arc<PathBuf> {
    let held = Arc::new(path);
    READERS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(Arc::downgrade(&held));
    held
}
/// Keeps a whole game, its logs too, while it lives.
pub struct GameHold(#[allow(dead_code)] pub(crate) Arc<PathBuf>);
pub(crate) fn being_read() -> HashSet<PathBuf> {
    let mut readers = READERS.lock().unwrap_or_else(|e| e.into_inner());
    readers.retain(|reader| reader.strong_count() > 0);
    readers
        .iter()
        .filter_map(Weak::upgrade)
        .map(|path| path.as_ref().clone())
        .collect()
}
impl ExportLease {
    /// `packed` is a save's place in the pack that `file` is, and where to rebuild it.
    pub(crate) fn new(
        file: File,
        artifact: Artifact,
        blob: PathBuf,
        packed: Option<(u32, PathBuf)>,
    ) -> Result<Self> {
        let metadata = file.metadata()?;
        if !metadata.is_file() || (packed.is_none() && metadata.len() != artifact.bytes) {
            return Err(Error::ExportSourceChanged);
        }
        Ok(Self {
            file,
            packed,
            checked: OnceLock::new(),
            artifact,
            blob: keep_open(blob),
        })
    }
    pub fn artifact(&self) -> &Artifact {
        &self.artifact
    }
    /// The save as it was, through a native read-only handle, checked against its hash the
    /// first time. A packed save is rebuilt then, which takes a moment, so call this away from
    /// the recorder.
    pub fn file(&self) -> Result<&File> {
        if self.checked.get().is_none() {
            let file = match &self.packed {
                None => self.verified(self.file.try_clone()?)?,
                Some((position, staging)) => match self.rebuilt(*position, staging) {
                    Ok(file) => file,
                    // A plain copy still beside a damaged pack is as good.
                    Err(error) => File::open(self.blob.as_ref())
                        .map_err(Error::from)
                        .and_then(|file| self.verified(file))
                        .map_err(|_| error)?,
                },
            };
            let _ = self.checked.set(file);
        }
        self.checked.get().ok_or(Error::NotFound)
    }
    fn verified(&self, mut file: File) -> Result<File> {
        file.rewind()?;
        let mut hash = Sha256::new();
        std::io::copy(&mut file, &mut hash)?;
        if format!("{:x}", hash.finalize()) != self.artifact.sha256 {
            return Err(Error::ExportSourceChanged);
        }
        file.rewind()?;
        Ok(file)
    }
    fn rebuilt(&self, position: u32, staging: &Path) -> Result<File> {
        let save = pack::rebuild(&self.file, position)?;
        if format!("{:x}", Sha256::digest(&save)) != self.artifact.sha256 {
            return Err(Error::ExportSourceChanged);
        }
        // The archive may have moved since this was opened.
        let mut file = tempfile::tempfile_in(staging).or_else(|_| tempfile::tempfile())?;
        file.write_all(&save)?;
        file.rewind()?;
        Ok(file)
    }
    /// Copies in at most 64 KiB reads/writes, hashing against the authorized
    /// artifact. Cancellation is checked before each chunk and final publication;
    /// its argument is bytes copied so far. Filesystem calls/sync can still block.
    /// A failed/cancelled copy removes its temporary sibling and never overwrites
    /// an existing destination. The final name appears only after size/hash checks
    /// and sync. The desktop worker owns shutdown admission and scheduling.
    pub fn copy_to(self, destination: &Path, mut cancelled: impl FnMut(u64) -> bool) -> Result<()> {
        if cancelled(0) {
            return Err(Error::ExportCancelled);
        }
        let mut output = tempfile::NamedTempFile::new_in(
            destination.parent().ok_or(Error::InvalidConfiguration)?,
        )?;
        let mut source = self.file()?;
        source.seek(SeekFrom::Start(0))?;
        let mut hash = Sha256::new();
        let mut copied = 0;
        let mut buffer = [0u8; 64 * 1024];
        while copied < self.artifact.bytes {
            if cancelled(copied) {
                return Err(Error::ExportCancelled);
            }
            let allowed = (self.artifact.bytes - copied).min(buffer.len() as u64) as usize;
            let n = source.read(&mut buffer[..allowed])?;
            if n == 0 {
                return Err(Error::ExportSourceChanged);
            }
            output.write_all(&buffer[..n])?;
            hash.update(&buffer[..n]);
            copied += n as u64;
        }
        if source.metadata()?.len() != self.artifact.bytes
            || format!("{:x}", hash.finalize()) != self.artifact.sha256
        {
            return Err(Error::ExportSourceChanged);
        }
        if cancelled(copied) {
            return Err(Error::ExportCancelled);
        }
        output.as_file().sync_all()?;
        if cancelled(copied) {
            return Err(Error::ExportCancelled);
        }
        output
            .persist_noclobber(destination)
            .map_err(|e| Error::Io(e.error))?;
        Ok(())
    }
}
