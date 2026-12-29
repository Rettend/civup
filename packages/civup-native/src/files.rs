//! The archive's folder apart from the database: its size, the games' logs, and moving it.
mod old_copy;
use crate::{Error, Result};
use fs2::FileExt;
pub use old_copy::{old_folder_bytes, OldCopy};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

const FOLDERS: [&str; 4] = ["blobs", "packs", "logs", "analysis"];
/// Kept beside the folders, and copied last because it says what they hold.
/// Every file below a folder. Links are not followed.
fn walk(folder: &Path, found: &mut Vec<PathBuf>) -> Result<()> {
    let entries = match fs::read_dir(folder) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        entries => entries?,
    };
    for entry in entries {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            walk(&entry.path(), found)?;
        } else if kind.is_file() {
            found.push(entry.path());
        }
    }
    Ok(())
}

/// The bytes of the files below a folder, as far as they can be read.
pub(crate) fn size(folder: &Path) -> u64 {
    let mut found = Vec::new();
    let _ = walk(folder, &mut found);
    found
        .iter()
        .filter_map(|path| fs::metadata(path).ok())
        .map(|file| file.len())
        .sum()
}

/// Ends a compressed log: a skippable frame holding the log's hash.
const HASHED: [u8; 8] = [0x50, 0x2a, 0x4d, 0x18, 32, 0, 0, 0];

/// Holds a folder of games against another CivUp while the file lives.
pub(crate) fn lock(root: &Path) -> Result<File> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join("capture.lock"))?;
    lock.try_lock_exclusive().map_err(|e| {
        if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() {
            Error::AlreadyOpen
        } else {
            Error::Io(e)
        }
    })?;
    Ok(lock)
}

fn beside(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

/// Gives a damaged file another name, so that nothing is written over it.
pub(crate) fn aside(path: &Path) -> Result<()> {
    Ok(fs::rename(path, damaged_name(path)?)?)
}

fn damaged_name(path: &Path) -> Result<PathBuf> {
    for n in 1.. {
        let free = beside(path, &format!(".damaged{n}"));
        if !free.try_exists()? {
            return Ok(free);
        }
    }
    Err(Error::NotFound)
}

/// Whether a file in a game's logs is one of its logs, plain or compressed.
fn is_log(path: &Path) -> bool {
    path.file_name().is_some_and(|name| name != "state.json")
        && path.extension().is_none_or(|e| {
            let e = e.to_string_lossy();
            e != "part" && e != "sha256" && !e.starts_with("damaged")
        })
}

fn plain(folder: &Path) -> Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    walk(folder, &mut found)?;
    found.retain(|path| is_log(path) && path.extension().is_none_or(|e| e != "zst"));
    Ok(found)
}

/// Puts `more` after `held`, what the plain log is known to hold, and records the hash of it
/// all. Cut short anywhere, the log still reads back as `held`.
pub fn extend_log(path: &Path, held: &[u8], more: &[u8]) -> Result<()> {
    let appends = read_plain(path).is_some_and(|read| read.is_ok_and(|(there, _)| there == held));
    let target = if appends {
        path.to_owned()
    } else {
        beside(path, ".part")
    };
    let mut output = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&target)?;
    let from = if appends { held.len() } else { 0 };
    output.set_len(from as u64)?;
    output.seek(SeekFrom::Start(from as u64))?;
    output.write_all(&held[from..])?;
    output.write_all(more)?;
    output.sync_all()?;
    drop(output);
    let mut hash = Sha256::new();
    hash.update(held);
    hash.update(more);
    let seal = beside(path, ".sha256.part");
    fs::write(
        &seal,
        format!("{} {:x}", held.len() + more.len(), hash.finalize()),
    )?;
    fs::rename(seal, beside(path, ".sha256"))?;
    if !appends {
        fs::rename(target, path)?;
    }
    Ok(())
}

/// The sealed part of a plain log, and whether that is the whole file.
fn read_plain(path: &Path) -> Option<Result<(Vec<u8>, bool)>> {
    let mut bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => return Some(Err(e.into())),
    };
    Some(match seal(path) {
        Some((length, hash)) if starts_as(&bytes, length, &hash) => {
            let whole = length == bytes.len();
            bytes.truncate(length);
            Ok((bytes, whole))
        }
        _ => Err(Error::ExportSourceChanged),
    })
}

/// The length and hash recorded for a plain log.
pub(crate) fn seal(path: &Path) -> Option<(usize, String)> {
    let seal = fs::read_to_string(beside(path, ".sha256")).ok()?;
    let (length, hash) = seal.split_once(' ')?;
    Some((length.parse().ok()?, hash.to_owned()))
}

pub(crate) fn starts_as(bytes: &[u8], length: usize, hash: &str) -> bool {
    bytes
        .get(..length)
        .is_some_and(|start| format!("{:x}", Sha256::digest(start)) == hash)
}

/// Whether a compressed log holds all that was recorded in a plain log that no longer reads.
fn covers(path: &Path, packed: &[u8]) -> bool {
    match seal(path) {
        Some((length, hash)) => starts_as(packed, length, &hash),
        None => fs::read(path).is_ok_and(|there| packed.starts_with(&there)),
    }
}

fn read_packed(path: &Path) -> Option<Result<Vec<u8>>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => return Some(Err(e.into())),
    };
    let read = bytes.len().checked_sub(40).and_then(|end| {
        let tail = bytes[end..].strip_prefix(&HASHED)?;
        let log = zstd::decode_all(&bytes[..end]).ok()?;
        (Sha256::digest(&log)[..] == *tail).then_some(log)
    });
    Some(read.ok_or(Error::ExportSourceChanged))
}

/// Writes a compressed log and reads it back before it counts.
fn store_packed(target: &Path, log: &[u8]) -> Result<()> {
    let part = beside(target, ".part");
    let mut output = zstd::Encoder::new(File::create(&part)?, 9)?;
    output.include_checksum(true)?;
    output.write_all(log)?;
    let mut output = output.finish()?;
    output.write_all(&HASHED)?;
    output.write_all(&Sha256::digest(log))?;
    output.sync_all()?;
    drop(output);
    fs::rename(part, target)?;
    match read_packed(target) {
        Some(Ok(read)) if read == log => Ok(()),
        _ => Err(Error::ExportSourceChanged),
    }
}

/// A log as it was, from whichever form still matches its hash.
pub fn read_log(path: &Path) -> Result<Vec<u8>> {
    match (read_plain(path), read_packed(&beside(path, ".zst"))) {
        (Some(Ok((plain, _))), Some(Ok(packed))) => Ok(if packed.starts_with(&plain) {
            packed
        } else {
            plain
        }),
        (Some(Ok((log, _))), _) | (None, Some(Ok(log))) => Ok(log),
        (Some(Err(_)), Some(Ok(log))) if covers(path, &log) => Ok(log),
        (None, None) => Err(Error::NotFound),
        (Some(Err(Error::Io(e))), _) | (_, Some(Err(Error::Io(e)))) => Err(Error::Io(e)),
        _ => Err(Error::ExportSourceChanged),
    }
}

/// [`read_log`] in a file that goes away once closed.
pub fn open_log(path: &Path) -> Result<File> {
    let mut output = tempfile::tempfile()?;
    output.write_all(&read_log(path)?)?;
    output.rewind()?;
    Ok(output)
}

/// Stores a whole log compressed. False when another log already has the name.
pub fn write_log(path: &Path, log: &[u8]) -> Result<bool> {
    if path.exists() || beside(path, ".zst").exists() {
        return Ok(read_log(path).is_ok_and(|there| there == log));
    }
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    store_packed(&beside(path, ".zst"), log)?;
    Ok(true)
}

/// Whether a game's logs have anything left to compress.
pub fn has_plain_logs(folder: &Path) -> bool {
    plain(folder).is_ok_and(|found| {
        found
            .iter()
            .any(|path| matches!(read_plain(path), Some(Ok((_, true)))))
    })
}

/// Compresses a game's logs. A plain log goes only once the compressed one holds all of it;
/// one that no longer matches its hash stays as it is.
pub fn compress_logs(folder: &Path) -> Result<()> {
    compress_until(folder, &AtomicBool::new(false))
}

pub(crate) fn compress_until(folder: &Path, stop: &AtomicBool) -> Result<()> {
    for path in plain(folder)? {
        if stop.load(Ordering::Acquire) {
            break;
        }
        let Some(Ok((log, true))) = read_plain(&path) else {
            continue;
        };
        let target = beside(&path, ".zst");
        match read_packed(&target) {
            Some(Ok(there)) if there.starts_with(&log) => {}
            // Another log already has the name, so this one is kept under a second one.
            Some(Ok(there)) if !log.starts_with(&there) => {
                let second = (2..)
                    .map(|n| beside(&path, &format!(".{n}")))
                    .find(|other| !other.exists() && !beside(other, ".zst").exists())
                    .ok_or(Error::NotFound)?;
                store_packed(&beside(&second, ".zst"), &log)?;
            }
            found => {
                if matches!(found, Some(Err(_))) {
                    aside(&target)?;
                }
                store_packed(&target, &log)?;
            }
        }
        // It may have grown while it was being compressed.
        if matches!(read_plain(&path), Some(Ok((now, true))) if now == log) {
            fs::remove_file(&path)?;
            crate::pack::remove_if_there(&beside(&path, ".sha256"))?;
        }
    }
    Ok(())
}

/// Removes the logs CivUp wrote for a game, damaged or not. Anything else stays, and the folders
/// holding it.
pub(crate) fn remove_logs(folder: &Path) -> Result<()> {
    let mut found = Vec::new();
    walk(folder, &mut found)?;
    for path in &found {
        let sealed = beside(path, ".sha256");
        if sealed.is_file() {
            fs::remove_file(path)?;
            fs::remove_file(sealed)?;
        } else if path.to_string_lossy().contains(".zst.damaged") {
            fs::remove_file(path)?;
        } else if path.extension().is_some_and(|e| e == "zst") {
            let bytes = fs::read(path)?;
            if bytes.len() >= 40 && bytes[bytes.len() - 40..].starts_with(&HASHED) {
                fs::remove_file(path)?;
            }
        }
    }
    crate::pack::remove_if_there(&folder.join("state.json"))?;
    remove_empty(folder);
    Ok(())
}

/// A game's logs by their names inside its folder, however each is stored.
pub fn log_names(folder: &Path) -> Result<Vec<String>> {
    let mut found = Vec::new();
    walk(folder, &mut found)?;
    let mut names: Vec<String> = found
        .iter()
        .filter(|path| is_log(path))
        .filter_map(|path| {
            let relative = path.strip_prefix(folder).ok()?.to_str()?.replace('\\', "/");
            Some(
                relative
                    .strip_suffix(".zst")
                    .map(str::to_owned)
                    .unwrap_or(relative),
            )
        })
        .collect();
    names.sort();
    names.dedup();
    Ok(names)
}

/// Runs work at the processor, disk and memory priority of a background job.
pub fn quietly<T>(work: impl FnOnce() -> T) -> T {
    let _quiet = crate::pack::Quiet::start();
    work()
}

fn digest_of(path: &Path) -> Option<[u8; 32]> {
    digest_until(path, &|| false).ok()
}

fn digest_until(path: &Path, stop: &dyn Fn() -> bool) -> Result<[u8; 32]> {
    let mut input = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        if stop() {
            return Err(Error::ExportCancelled);
        }
        let count = input.read(&mut buffer)?;
        if count == 0 {
            return Ok(hash.finalize().into());
        }
        hash.update(&buffer[..count]);
    }
}

/// Ends the name of a file that is still being copied.
const COPYING: &str = ".civup-copy";

pub(crate) fn track(journal: &mut Option<File>, path: &Path, file: &File) -> Result<()> {
    if let Some(log) = journal {
        let entry = (path, crate::source::identity(file)?);
        serde_json::to_writer(&mut *log, &entry).map_err(std::io::Error::other)?;
        log.write_all(b"\n")?;
    }
    Ok(())
}
/// Copies a file to a name nothing has, and reads the copy back. `made` lists what was created.
pub(crate) fn copy_checked(
    from: &Path,
    to: &Path,
    made: &mut Vec<PathBuf>,
    journal: &mut Option<File>,
) -> Result<()> {
    if let Some(folder) = to.parent() {
        fs::create_dir_all(folder)?;
    }
    let part = beside(to, COPYING);
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part)?;
    made.push(part.clone());
    track(journal, &part, &output)?;
    track(journal, to, &output)?;
    std::io::copy(&mut File::open(from)?, &mut output)?;
    output.sync_all()?;
    drop(output);
    if digest_of(from).is_none_or(|hash| digest_of(&part) != Some(hash)) {
        return Err(Error::ExportSourceChanged);
    }
    fs::rename(part, to)?;
    made.push(to.to_owned());
    Ok(())
}

/// The files of a folder of games, apart from its database.
pub(crate) fn games_files(root: &Path) -> Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type()?.is_file()
            && (name == "quality.json"
                || name.starts_with("wanted-saves") && name.ends_with(".json"))
        {
            found.push(entry.path());
        }
    }
    for folder in FOLDERS {
        walk(&root.join(folder), &mut found)?;
    }
    Ok(found)
}

/// Clears an interrupted move without taking the recorder's store.
pub fn clear_copy_until(from: &Path, to: &Path, stop: &dyn Fn() -> bool) -> Result<()> {
    clear_tracked_copy(from, to, None, stop)
}

pub fn clear_tracked_copy(
    from: &Path,
    to: &Path,
    journal: Option<&Path>,
    stop: &dyn Fn() -> bool,
) -> Result<()> {
    let mut tracked = std::collections::HashMap::new();
    if let Some(log) = journal {
        use std::io::BufRead;
        let reader = std::io::BufReader::new(File::open(log)?);
        for line in reader.lines() {
            if stop() {
                return Err(Error::ExportCancelled);
            }
            let Ok((path, id)) = serde_json::from_str::<(PathBuf, String)>(&line?) else {
                break;
            };
            tracked.insert(path, id);
        }
    }
    if !to.try_exists()? {
        return Ok(());
    }
    let src = from.canonicalize()?;
    let dst = to.canonicalize()?;
    if src.starts_with(&dst) || dst.starts_with(&src) {
        return Err(Error::ExportSourceChanged);
    }
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    old_copy::inventory(to, &mut files, &mut dirs, stop)?;
    let check = || {
        if stop() {
            Err(Error::ExportCancelled)
        } else {
            Ok(())
        }
    };
    let mut parents = std::collections::HashSet::new();
    for path in files {
        check()?;
        if journal.is_some() {
            let Some(id) = tracked.get(&path) else {
                continue;
            };
            if &crate::source::identity(&File::open(&path)?)? != id {
                continue;
            }
        }
        let relative = path.strip_prefix(to).map_err(std::io::Error::other)?;
        let name = relative.to_string_lossy();
        let base = name.strip_suffix(COPYING).unwrap_or(&name);
        if !FOLDERS.iter().any(|folder| relative.starts_with(folder))
            && base != "quality.json"
            && !(base.starts_with("wanted-saves")
                && base.ends_with(".json")
                && relative.components().count() == 1)
            && base != "capture.sqlite3"
            && base != "capture.lock"
        {
            continue;
        }
        let source = from.join(relative);
        let copied = journal.is_some() && matches!(base, "capture.sqlite3" | "capture.lock")
            || name.ends_with(COPYING)
            || source.is_file() && {
                let hash = digest_until(&path, stop)?;
                check()?;
                Some(hash) == digest_until(&source, stop).ok()
            };
        check()?;
        if copied {
            fs::remove_file(&path)?;
            parents.extend(
                path.ancestors()
                    .skip(1)
                    .take_while(|p| *p != to)
                    .map(Path::to_owned),
            );
        }
    }
    for dir in dirs {
        check()?;
        if parents.contains(&dir)
            || dir == to
            || ["staging", "blobs", "packs", "logs", "analysis"]
                .iter()
                .any(|name| dir == to.join(name))
        {
            let _ = fs::remove_dir(dir);
        }
    }
    Ok(())
}

pub fn clear_copy(from: &Path, to: &Path) {
    let _ = clear_copy_until(from, to, &|| false);
}
/// Moves a game's logs into another game's, into a folder of their own where a name is taken.
pub(crate) fn move_logs(from: &Path, to: &Path) -> Result<()> {
    let Some(game) = from.file_name() else {
        return Ok(());
    };
    let taken = log_names(to)?;
    let collision = log_names(from)?.iter().any(|name| {
        taken
            .iter()
            .any(|other| name.to_lowercase() == other.to_lowercase())
    });
    let to = if collision {
        let base = format!("game {}", game.to_string_lossy());
        let mut apart = to.join(&base);
        for n in 2.. {
            if !apart.try_exists()? {
                break;
            }
            apart = to.join(format!("{base} {n}"));
        }
        apart
    } else {
        to.to_owned()
    };
    let mut found = Vec::new();
    walk(from, &mut found)?;
    for path in found {
        let relative = path.strip_prefix(from).map_err(std::io::Error::other)?;
        if relative == Path::new("state.json") {
            continue;
        }
        let mut target = to.join(relative);
        if target.try_exists()?
            && target
                .extension()
                .and_then(|e| e.to_str())
                .and_then(|e| e.strip_prefix("damaged"))
                .is_some_and(|n| n.parse::<u32>().is_ok())
        {
            target = damaged_name(&target.with_extension(""))?;
        }
        if let Some(folder) = target.parent() {
            fs::create_dir_all(folder)?;
        }
        if target.try_exists()? {
            return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists).into());
        }
        fs::rename(&path, target)?;
    }
    Ok(())
}

/// Removes a folder and those in it that hold no file.
pub(crate) fn remove_empty(folder: &Path) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.filter_map(|entry| entry.ok()) {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            remove_empty(&entry.path());
        }
    }
    let _ = fs::remove_dir(folder);
}
