//! Journal-only crash residue. Staging bytes are never authoritative records.
use super::super::model::{Failure, Result};
use serde::Serialize;
use std::{fs, io::Write, path::Path};

pub(super) const NAME: &str = ".civup-report-write.stage";
pub(super) const MAX_LEGACY: usize = 32;
const MAX_LEGACY_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Budget {
    count: usize,
    bytes: u64,
}
fn error() -> Failure {
    Failure::new("automatic_result_recovery")
}
fn io(e: impl std::fmt::Debug) -> Failure {
    Failure::diagnostic("automatic_result_recovery", e)
}
pub(super) fn legacy(name: &str) -> bool {
    name.strip_prefix(".tmp")
        .is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
}
fn regular(path: &Path, maximum: u64) -> Result<()> {
    let m = fs::symlink_metadata(path).map_err(io)?;
    #[cfg(windows)]
    let link = {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let link = m.file_type().is_symlink();
    if !m.is_file() || link || m.len() > maximum {
        return Err(error());
    }
    Ok(())
}
pub(super) fn validate_anchor_stage(anchor: &Path) -> Result<()> {
    let owner = anchor
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(error)?;
    let stage = anchor.with_file_name(format!(".{owner}.stage"));
    match fs::symlink_metadata(&stage) {
        Ok(_) => regular(&stage, 512),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io(e)),
    }
}
pub(super) fn classify(entry: &fs::DirEntry, maximum: u64, budget: &mut Budget) -> Result<bool> {
    let name = entry.file_name();
    let name = name.to_str().ok_or_else(error)?;
    if name != NAME && !legacy(name) {
        return Ok(false);
    }
    regular(&entry.path(), maximum)?;
    if legacy(name) {
        budget.count += 1;
        budget.bytes = budget
            .bytes
            .saturating_add(fs::symlink_metadata(entry.path()).map_err(io)?.len());
        if budget.count > MAX_LEGACY || budget.bytes > MAX_LEGACY_BYTES {
            return Err(error());
        }
    }
    Ok(true)
}

struct Limited<'a> {
    file: &'a mut fs::File,
    remaining: u64,
}
impl Write for Limited<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() as u64 > self.remaining {
            return Err(std::io::Error::other("journal staging limit"));
        }
        let written = self.file.write(bytes)?;
        self.remaining -= written as u64;
        Ok(written)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

pub(super) fn persist(path: &Path, value: &impl Serialize) -> Result<()> {
    let parent = path.parent().ok_or_else(error)?;
    let target = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(error)?;
    let (maximum, name) = if target == "decisions.json" {
        (4 * 1024 * 1024, NAME.to_owned())
    } else if target == "identity.json" {
        (512, NAME.to_owned())
    } else if let Some(owner) = target
        .strip_prefix("result-owner-")
        .and_then(|s| s.strip_suffix(".json"))
    {
        if !super::super::receipt_store::valid_id(owner) {
            return Err(error());
        }
        (512, format!(".result-owner-{owner}.stage"))
    } else if target
        .strip_suffix(".json")
        .is_some_and(super::super::receipt_store::valid_id)
    {
        (64 * 1024, NAME.to_owned())
    } else {
        return Err(error());
    };
    let stage = parent.join(name);
    // Fixed slots bound repeated crashes. Never follow/truncate an existing entry.
    match fs::symlink_metadata(&stage) {
        Ok(_) => {
            // Root identity writes can encounter residue from a decisions write.
            let cap = if target == "identity.json" {
                4 * 1024 * 1024
            } else {
                maximum
            };
            regular(&stage, cap)?;
            fs::remove_file(&stage).map_err(io)?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(io(e)),
    }
    let overwrite = match fs::symlink_metadata(path) {
        Ok(_) => {
            regular(path, maximum)?;
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(io(e)),
    };
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0).custom_flags(0x0020_0000);
    }
    let mut file = options.open(&stage).map_err(io)?;
    serde_json::to_writer(
        Limited {
            file: &mut file,
            remaining: maximum,
        },
        value,
    )
    .map_err(io)?;
    file.flush().and_then(|_| file.sync_all()).map_err(io)?;
    drop(file); // No live source writer when Windows performs the atomic move.
    publish(&stage, path, overwrite)?;
    Ok(())
}
fn publish(source: &Path, destination: &Path, overwrite: bool) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn MoveFileExW(source: *const u16, destination: *const u16, flags: u32) -> i32;
        }
        let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        // Journal readers close before writes; no exported journal snapshots exist.
        // Never fall back to deleting a published original on a sharing/IO error.
        if unsafe {
            MoveFileExW(
                source.as_ptr(),
                destination.as_ptr(),
                8 | u32::from(overwrite),
            )
        } == 0
        {
            return Err(io(std::io::Error::last_os_error()));
        }
    }
    #[cfg(not(windows))]
    {
        if overwrite {
            fs::rename(source, destination).map_err(io)?;
        } else {
            fs::hard_link(source, destination).map_err(io)?;
            fs::remove_file(source).map_err(io)?;
        }
    }
    Ok(())
}
