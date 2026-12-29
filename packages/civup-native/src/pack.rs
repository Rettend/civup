//! Saves of finished games are stored with Civ's compression undone and each against the one
//! before, up to ten to a file.
use crate::store::{digest, valid_hash};
use crate::{CaptureStore, Error, Keep, Result};
use libz_sys as z;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::mem;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use zstd::zstd_safe::{self, CCtx, CParameter, DCtx, DParameter};

const PER_FILE: usize = 10;
const CHUNK: usize = 64 * 1024;
const LARGEST_SAVE: u64 = 64 * 1024 * 1024;
/// How far back the compressor looks, as a power of two.
const WINDOW: u32 = 27;
/// Ends a pack, after what it holds and the length of that.
const MAGIC: &[u8; 8] = b"CIVUPPK1";

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS packs(name TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS packed(hash TEXT PRIMARY KEY REFERENCES artifacts(hash) ON DELETE CASCADE, pack TEXT, position INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS packed_pack ON packed(pack);
";

/// Saves to pack and logs to compress, all of one game. `run` needs no store.
pub struct PackJob {
    saves: Vec<(String, PathBuf)>,
    about: Trailer,
    logs: PathBuf,
    staging: PathBuf,
    packs: PathBuf,
}

/// What a job wrote, for the store to take over.
pub struct Packed {
    game: i64,
    /// A save no longer matched its hash.
    damaged: bool,
    /// The pack's name and the hash of the file that was checked.
    name: Option<(String, String)>,
    stored: Vec<String>,
    /// Saves that would not come back byte for byte, which stay as they are.
    kept: Vec<String>,
    unreadable: Vec<String>,
}

/// What a pack says about its saves, so that a lost database can be rebuilt from it.
#[derive(Serialize, Deserialize)]
struct Trailer {
    game: i64,
    seeds: Option<String>,
    players: String,
    names: Vec<(String, i64)>,
    saves: Vec<Entry>,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    hash: String,
    bytes: i64,
    captured: i64,
    modified: Option<i64>,
    turn: Option<i64>,
}

fn trailer(path: &Path) -> Option<Trailer> {
    let mut file = File::open(path).ok()?;
    let end = file.seek(SeekFrom::End(-12)).ok()?;
    let mut last = [0u8; 12];
    file.read_exact(&mut last).ok()?;
    if &last[4..] != MAGIC {
        return None;
    }
    let length = u64::from(u32::from_le_bytes(last[..4].try_into().ok()?));
    file.seek(SeekFrom::Start(end.checked_sub(length)?)).ok()?;
    let mut text = Vec::new();
    file.take(length).read_to_end(&mut text).ok()?;
    serde_json::from_slice(&text).ok()
}

pub(crate) fn verified_hashes(path: &Path, ready: &dyn Fn() -> Result<()>) -> Result<Vec<String>> {
    let about = trailer(path).ok_or(Error::ExportSourceChanged)?;
    let hashes: Vec<_> = about.saves.into_iter().map(|s| s.hash).collect();
    if hashes.is_empty() || hashes.len() > PER_FILE {
        return Err(Error::ExportSourceChanged);
    }
    proven(path, &hashes, ready)?;
    Ok(hashes)
}

/// The hash of a finished pack, once every save in it has been read back from the file.
fn proven(path: &Path, hashes: &[String], ready: &dyn Fn() -> Result<()>) -> Result<String> {
    let mut file = File::open(path)?;
    let mut previous: Option<Vec<u8>> = None;
    for hash in hashes {
        ready()?;
        let body = next(&mut file, previous.as_deref())?;
        if close_up(&body).map(|save| digest(&save)).as_ref() != Some(hash) {
            return Err(Error::ExportSourceChanged);
        }
        previous = Some(body);
    }
    file_digest(path)
}

fn file_digest(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    std::io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

impl PackJob {
    /// Stops between saves once `stop` is set, keeping what it has packed.
    pub fn run(self, stop: &std::sync::atomic::AtomicBool) -> Result<Packed> {
        let _quiet = Quiet::start();
        crate::files::compress_until(&self.logs, stop)?;
        let mut done = Packed {
            game: self.about.game,
            damaged: false,
            name: None,
            stored: Vec::new(),
            kept: Vec::new(),
            unreadable: Vec::new(),
        };
        if self.saves.is_empty() {
            return Ok(done);
        }
        let mut output = tempfile::Builder::new()
            .prefix("civup-pack-")
            .suffix(".part")
            .tempfile_in(&self.staging)?;
        let mut previous: Option<Vec<u8>> = None;
        for (hash, blob) in &self.saves {
            if stop.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            let Ok(meta) = fs::metadata(blob) else {
                done.unreadable.push(hash.clone());
                continue;
            };
            if !meta.is_file() {
                done.unreadable.push(hash.clone());
                continue;
            }
            if meta.len() > LARGEST_SAVE {
                done.kept.push(hash.clone());
                continue;
            }
            let Ok(save) = fs::read(blob) else {
                done.unreadable.push(hash.clone());
                continue;
            };
            let body = open_up(&save);
            let file = output.as_file_mut();
            let start = file.stream_position()?;
            let frame = squeeze(&body, previous.as_deref())?;
            file.write_all(&(frame.len() as u32).to_le_bytes())?;
            file.write_all(&frame)?;
            file.sync_data()?;
            drop(frame);
            // Only what can be read back from the file as the same save counts.
            file.seek(SeekFrom::Start(start))?;
            let read = next(file, previous.as_deref())?;
            if close_up(&read).is_some_and(|rebuilt| rebuilt == save) && digest(&save) == *hash {
                done.stored.push(hash.clone());
                previous = Some(body);
            } else {
                file.set_len(start)?;
                file.seek(SeekFrom::Start(start))?;
                done.damaged |= digest(&save) != *hash;
                done.kept.push(hash.clone());
            }
        }
        if !done.stored.is_empty() {
            let mut random = [0u8; 16];
            getrandom::fill(&mut random).map_err(std::io::Error::other)?;
            let name: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
            let mut about = self.about;
            about.saves.retain(|save| done.stored.contains(&save.hash));
            about
                .saves
                .sort_by_key(|save| done.stored.iter().position(|hash| *hash == save.hash));
            let text = serde_json::to_vec(&about).map_err(std::io::Error::other)?;
            let file = output.as_file_mut();
            file.write_all(&text)?;
            file.write_all(&(text.len() as u32).to_le_bytes())?;
            file.write_all(MAGIC)?;
            file.sync_all()?;
            let path = self.packs.join(&name);
            drop(
                output
                    .persist_noclobber(&path)
                    .map_err(|e| Error::Io(e.error))?,
            );
            match proven(&path, &done.stored, &|| Ok(())) {
                Ok(hash) => done.name = Some((name, hash)),
                Err(error) => {
                    fs::remove_file(path)?;
                    return Err(error);
                }
            }
        }
        Ok(done)
    }
}

/// The save at `position` in a pack, rebuilt.
pub(crate) fn rebuild(mut pack: &File, position: u32) -> Result<Vec<u8>> {
    pack.seek(SeekFrom::Start(0))?;
    let mut body = next(&mut pack, None)?;
    for _ in 0..position {
        body = next(&mut pack, Some(&body))?;
    }
    close_up(&body).ok_or(Error::ExportSourceChanged)
}

fn next(pack: &mut impl Read, previous: Option<&[u8]>) -> Result<Vec<u8>> {
    let mut length = [0u8; 4];
    pack.read_exact(&mut length).map_err(|e| match e.kind() {
        std::io::ErrorKind::UnexpectedEof => Error::ExportSourceChanged,
        _ => Error::Io(e),
    })?;
    let length = u64::from(u32::from_le_bytes(length));
    let mut frame = Vec::new();
    pack.take(length).read_to_end(&mut frame)?;
    let damaged = |_| Error::ExportSourceChanged;
    let size = zstd_safe::get_frame_content_size(&frame)
        .ok()
        .flatten()
        .filter(|&size| frame.len() as u64 == length && size <= 1 << 30)
        .ok_or(Error::ExportSourceChanged)?;
    let mut context = DCtx::create();
    context
        .set_parameter(DParameter::WindowLogMax(WINDOW))
        .map_err(damaged)?;
    if let Some(previous) = previous {
        context.ref_prefix(previous).map_err(damaged)?;
    }
    let mut body = Vec::with_capacity(size as usize);
    context.decompress(&mut body, &frame).map_err(damaged)?;
    Ok(body)
}

fn squeeze(body: &[u8], previous: Option<&[u8]>) -> Result<Vec<u8>> {
    let failed = |code| std::io::Error::other(zstd_safe::get_error_name(code));
    let mut context = CCtx::create();
    for setting in [
        CParameter::CompressionLevel(9),
        CParameter::EnableLongDistanceMatching(true),
        CParameter::WindowLog(WINDOW),
        CParameter::ChecksumFlag(true),
    ] {
        context.set_parameter(setting).map_err(failed)?;
    }
    if let Some(previous) = previous {
        context.ref_prefix(previous).map_err(failed)?;
    }
    let mut frame = Vec::with_capacity(zstd_safe::compress_bound(body.len()));
    context.compress2(&mut frame, body).map_err(failed)?;
    Ok(frame)
}

fn number(bytes: &[u8], at: usize) -> Option<usize> {
    let bytes = bytes.get(at..at.checked_add(4)?)?;
    Some(u32::from_le_bytes(bytes.try_into().ok()?) as usize)
}

/// Where each compressed stream in a save starts, and how long its chunks are.
fn streams(save: &[u8]) -> Vec<(usize, Vec<usize>)> {
    let mut found = Vec::new();
    let mut i = 4;
    while i + 2 <= save.len() {
        if save[i] == 0x78 && matches!(save[i + 1], 1 | 0x5e | 0x9c | 0xda) {
            let (mut end, mut chunks) = (i - 4, Vec::new());
            while let Some(length) = number(save, end) {
                if length == 0 || length > CHUNK || end + 4 + length > save.len() {
                    break;
                }
                chunks.push(length);
                end += 4 + length;
                if length < CHUNK {
                    break;
                }
            }
            if chunks.iter().sum::<usize>() > 512 && save[..end].ends_with(&[0, 0, 0xff, 0xff]) {
                found.push((i - 4, chunks));
                i = end;
                continue;
            }
        }
        i += 1;
    }
    found
}

/// A save with its streams unpacked: how many there are and how many bytes lie outside them,
/// where each was and its unpacked length, the bytes outside, then the unpacked data.
fn open_up(save: &[u8]) -> Vec<u8> {
    let (mut table, mut outside, mut plain) = (Vec::new(), Vec::new(), Vec::new());
    let (mut count, mut end) = (0u32, 0);
    for (start, chunks) in streams(save) {
        let mut data = Vec::new();
        let mut at = start;
        for length in chunks {
            data.extend_from_slice(&save[at + 4..at + 4 + length]);
            at += 4 + length;
        }
        let Some(text) = zlib(&data, false) else {
            continue;
        };
        outside.extend_from_slice(&save[end..start]);
        end = at;
        count += 1;
        table.extend((start as u32).to_le_bytes());
        table.extend((text.len() as u32).to_le_bytes());
        plain.extend(text);
    }
    outside.extend_from_slice(&save[end..]);
    let mut body = Vec::with_capacity(8 + table.len() + outside.len() + plain.len());
    body.extend(count.to_le_bytes());
    body.extend((outside.len() as u32).to_le_bytes());
    body.extend(table);
    body.extend(outside);
    body.extend(plain);
    body
}

fn close_up(body: &[u8]) -> Option<Vec<u8>> {
    let count = number(body, 0)?;
    let table = 8usize.checked_add(count.checked_mul(8)?)?;
    let plain = table.checked_add(number(body, 4)?)?;
    let mut outside = body.get(table..plain)?;
    let mut plain = body.get(plain..)?;
    let mut save = Vec::new();
    for stream in 0..count {
        let start = number(body, 8 + stream * 8)?;
        let length = number(body, 12 + stream * 8)?;
        let before = start.checked_sub(save.len())?;
        save.extend_from_slice(outside.get(..before)?);
        outside = &outside[before..];
        for chunk in zlib(plain.get(..length)?, true)?.chunks(CHUNK) {
            save.extend((chunk.len() as u32).to_le_bytes());
            save.extend_from_slice(chunk);
        }
        plain = &plain[length..];
    }
    save.extend_from_slice(outside);
    Some(save)
}

extern "C" {
    fn malloc(bytes: usize) -> *mut std::ffi::c_void;
    fn free(pointer: *mut std::ffi::c_void);
}
unsafe extern "C" fn allocate(
    _: *mut std::ffi::c_void,
    items: u32,
    size: u32,
) -> *mut std::ffi::c_void {
    malloc(items as usize * size as usize)
}
unsafe extern "C" fn release(_: *mut std::ffi::c_void, pointer: *mut std::ffi::c_void) {
    free(pointer)
}

/// Civ's compressor: stock zlib at level 6, ended with a sync flush. Its exact version is pinned,
/// because another compressor would not give the same bytes back.
pub(crate) fn zlib(input: &[u8], compress: bool) -> Option<Vec<u8>> {
    // SAFETY: the stream is initialised before use, and every pointer outlives the calls.
    unsafe {
        let mut stream = mem::MaybeUninit::<z::z_stream>::zeroed();
        let p = stream.as_mut_ptr();
        std::ptr::addr_of_mut!((*p).zalloc)
            .cast::<usize>()
            .write(allocate as *const () as usize);
        std::ptr::addr_of_mut!((*p).zfree)
            .cast::<usize>()
            .write(release as *const () as usize);
        let size = mem::size_of::<z::z_stream>() as i32;
        let started = if compress {
            z::deflateInit2_(p, 6, 8, 15, 8, 0, z::zlibVersion(), size)
        } else {
            z::inflateInit_(p, z::zlibVersion(), size)
        };
        if started != z::Z_OK {
            return None;
        }
        let ratio = if compress { 1 } else { 14 };
        let mut output = Vec::with_capacity(input.len().saturating_mul(ratio) + 4096);
        (*p).next_in = input.as_ptr() as *mut u8;
        (*p).avail_in = u32::try_from(input.len()).ok()?;
        let whole = loop {
            output.reserve(CHUNK);
            let room = output.spare_capacity_mut();
            (*p).next_out = room.as_mut_ptr().cast();
            (*p).avail_out = room.len().min(1 << 30) as u32;
            let before = (*p).total_out;
            let code = if compress {
                z::deflate(p, z::Z_SYNC_FLUSH)
            } else {
                z::inflate(p, z::Z_SYNC_FLUSH)
            };
            output.set_len(output.len() + ((*p).total_out - before) as usize);
            if (code != z::Z_OK && code != z::Z_BUF_ERROR) || output.len() > 1 << 30 {
                break false;
            }
            if (*p).avail_out != 0 {
                break (*p).avail_in == 0;
            }
        };
        if compress {
            z::deflateEnd(p);
        } else {
            z::inflateEnd(p);
        }
        whole.then_some(output)
    }
}

/// Whether the compressor still gives the bytes it always gave, checked once per start.
pub(crate) fn compressor_unchanged() -> bool {
    static SAME: OnceLock<bool> = OnceLock::new();
    *SAME.get_or_init(|| {
        let input: Vec<u8> = (0..100_000u64).map(|i| (i * i % 251) as u8).collect();
        zlib(&input, true).is_some_and(|output| {
            digest(&output) == "39828c318ed04f7f267592a61affdef0fb19ba1b5e64cf9b902225d01232583f"
        })
    })
}

/// Lowers this thread's processor, disk and memory priority while it lives.
pub(crate) struct Quiet;
impl Quiet {
    pub(crate) fn start() -> Self {
        priority(0x0001_0000);
        Self
    }
}
impl Drop for Quiet {
    fn drop(&mut self) {
        priority(0x0002_0000);
    }
}
fn priority(mode: i32) {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentThread() -> isize;
            fn SetThreadPriority(thread: isize, priority: i32) -> i32;
        }
        // SAFETY: the pseudo handle always names this thread.
        unsafe { SetThreadPriority(GetCurrentThread(), mode) };
    }
    #[cfg(not(windows))]
    let _ = mode;
}

impl CaptureStore {
    /// The next thing to pack: up to ten saves of a game nothing needs, or its logs.
    pub fn pack_job(&mut self, keep: &Keep) -> Result<Option<PackJob>> {
        if !self.idle() {
            return Ok(None);
        }
        // Another compressor would not give packed saves back.
        let other = !compressor_unchanged();
        #[cfg(test)]
        let other = other || self.other_compressor;
        if other || self.unsorted()? {
            return Ok(None);
        }
        let games = self.droppable(keep)?;
        let mut unpacked = self.db.prepare(
            "SELECT a.hash,a.bytes,a.captured,a.modified,s.turn FROM game_saves s
             JOIN artifacts a ON a.hash=s.hash
             WHERE s.game=? AND a.kind='save' AND NOT EXISTS(SELECT 1 FROM packed p WHERE p.hash=a.hash)
             ORDER BY COALESCE(a.modified,a.captured),a.hash",
        )?;
        for game in games.iter().rev().filter_map(|games| games.game) {
            let blobs = self.root.join("blobs");
            let mut saves = unpacked
                .query_map([game], |r| {
                    Ok(Entry {
                        hash: r.get(0)?,
                        bytes: r.get(1)?,
                        captured: r.get(2)?,
                        modified: r.get(3)?,
                        turn: r.get(4)?,
                    })
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            saves.retain(|save| {
                !self.pack_later.contains(&save.hash) && !self.missing_blob(&save.hash)
            });
            saves.truncate(PER_FILE);
            let logs = self.root.join("logs").join(game.to_string());
            if saves.is_empty() && !crate::has_plain_logs(&logs) {
                continue;
            }
            let (seeds, players) =
                self.db
                    .query_row("SELECT seeds,players FROM games WHERE id=?", [game], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })?;
            let names = self
                .db
                .prepare("SELECT name,at FROM game_names WHERE game=?")?
                .query_map([game], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            return Ok(Some(PackJob {
                saves: saves
                    .iter()
                    .map(|save| (save.hash.clone(), blobs.join(&save.hash)))
                    .collect(),
                about: Trailer {
                    game,
                    seeds,
                    players,
                    names,
                    saves,
                },
                logs,
                staging: self.root.join("staging"),
                packs: self.root.join("packs"),
            }));
        }
        if self.pack_later.is_subset(&self.retried) {
            self.db
                .execute("INSERT OR IGNORE INTO metrics VALUES('settled',1)", [])?;
        }
        Ok(None)
    }

    /// Records a finished job, then removes the copies it replaces.
    pub fn packed(&mut self, done: Packed) -> Result<()> {
        // Only the very file that was read back counts, as it is now.
        let written = done.name.as_ref().and_then(|(name, checked)| {
            let path = self.root.join("packs").join(name);
            let bytes = fs::metadata(&path).ok()?.len();
            (file_digest(&path).ok()? == *checked).then_some((name, bytes))
        });
        let tx = self.db.transaction()?;
        if let Some((name, bytes)) = written {
            tx.execute(
                "INSERT INTO packs(name,bytes) VALUES(?,?)",
                params![name, bytes as i64],
            )?;
            for (position, hash) in done.stored.iter().enumerate() {
                tx.execute(
                    "INSERT OR IGNORE INTO packed(hash,pack,position) SELECT hash,?,? FROM artifacts WHERE hash=?",
                    params![name, position as i64, hash],
                )?;
                tx.execute("INSERT OR IGNORE INTO doomed VALUES('blobs/'||?)", [hash])?;
            }
        }
        for hash in &done.kept {
            tx.execute(
                "INSERT OR IGNORE INTO packed(hash) SELECT hash FROM artifacts WHERE hash=?",
                [hash],
            )?;
        }
        for hash in &done.unreadable {
            tx.execute(
                "INSERT OR IGNORE INTO pack_retry SELECT hash FROM artifacts WHERE hash=?",
                [hash],
            )?;
        }
        for hash in done.stored.iter().chain(&done.kept) {
            tx.execute("DELETE FROM pack_retry WHERE hash=?", [hash])?;
        }
        tx.commit()?;
        self.pack_later.extend(done.unreadable);
        if done.damaged {
            self.mark_damaged(done.game)?;
        }
        if written.is_some() {
            for hash in &done.stored {
                if self.is_packed(hash)? {
                    remove_if_there(&self.root.join("blobs").join(hash))?;
                }
                self.db
                    .execute("DELETE FROM doomed WHERE path='blobs/'||?", [hash])?;
            }
        }
        self.refused.clear();
        self.measure();
        Ok(())
    }

    pub(crate) fn is_packed(&self, hash: &str) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM packed WHERE hash=? AND pack IS NOT NULL)",
            [hash],
            |r| r.get(0),
        )?)
    }

    /// The pack holding a save and its place in it.
    pub(crate) fn place(&self, hash: &str) -> Result<Option<(PathBuf, u32)>> {
        if !valid_hash(hash) {
            return Err(Error::NotFound);
        }
        Ok(self
            .db
            .query_row(
                "SELECT pack,position FROM packed WHERE hash=? AND pack IS NOT NULL",
                [hash],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)),
            )
            .optional()?
            .map(|(name, position)| (self.root.join("packs").join(name), position)))
    }

    /// Rebuilds a lost database from what the packs say about themselves and from the loose
    /// saves. Deletes nothing.
    pub(crate) fn rebuild_index(&mut self) -> Result<()> {
        let tx = self.db.transaction()?;
        let (mut found, mut highest) = (false, 0i64);
        for entry in fs::read_dir(self.root.join("logs")).into_iter().flatten() {
            if let Ok(game) = entry?.file_name().to_string_lossy().parse::<i64>() {
                highest = highest.max(game);
                found = true;
            }
        }
        for entry in fs::read_dir(self.root.join("packs"))? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.len() != 32 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            found = true;
            let Some(about) = trailer(&entry.path()) else {
                continue;
            };
            highest = highest.max(about.game);
            let at = about
                .saves
                .iter()
                .map(|s| s.modified.unwrap_or(s.captured))
                .max();
            tx.execute(
                "INSERT OR IGNORE INTO games(id,seeds,players,players_at) VALUES(?,?,?,?)",
                params![about.game, about.seeds, about.players, at.unwrap_or(0)],
            )?;
            tx.execute(
                "INSERT INTO packs(name,bytes) VALUES(?,?)",
                params![name, entry.metadata()?.len() as i64],
            )?;
            for (position, save) in about.saves.iter().enumerate() {
                if !valid_hash(&save.hash) {
                    continue;
                }
                tx.execute(
                    "INSERT OR IGNORE INTO artifacts(hash,bytes,captured,modified) VALUES(?,?,?,?)",
                    params![save.hash, save.bytes, save.captured, save.modified],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO packed(hash,pack,position) VALUES(?,?,?)",
                    params![save.hash, name, position as i64],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO game_saves(hash,game,turn) VALUES(?,?,?)",
                    params![save.hash, about.game, save.turn],
                )?;
            }
            for (name, at) in &about.names {
                tx.execute(
                    "INSERT OR IGNORE INTO game_names(game,name,at) VALUES(?,?,?)",
                    params![about.game, name, at],
                )?;
            }
        }
        for entry in fs::read_dir(self.root.join("blobs"))? {
            let entry = entry?;
            let hash = entry.file_name().to_string_lossy().into_owned();
            if !valid_hash(&hash) || !entry.file_type()?.is_file() {
                continue;
            }
            let mut magic = [0u8; 4];
            if File::open(entry.path())?.read_exact(&mut magic).is_err() || &magic != b"CIV6" {
                continue;
            }
            found = true;
            let metadata = entry.metadata()?;
            let at = metadata
                .modified()?
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |since| since.as_millis() as i64);
            tx.execute(
                "INSERT OR IGNORE INTO artifacts(hash,bytes,captured,modified) VALUES(?1,?2,?3,?3)",
                params![hash, metadata.len() as i64, at],
            )?;
        }
        // A new game must not take the number, and so the logs, of an old one.
        if highest > 0 {
            tx.execute(
                "INSERT INTO sqlite_sequence(name,seq) SELECT 'games',0
                 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='games')",
                [],
            )?;
            tx.execute(
                "UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='games'",
                [highest],
            )?;
        }
        if found {
            tx.execute("INSERT OR IGNORE INTO metrics VALUES('rebuilt',1)", [])?;
        }
        tx.execute("DELETE FROM metrics WHERE key='rebuild_pending'", [])?;
        tx.commit()?;
        Ok(())
    }
    /// Whether the database was lost and rebuilt, and the player has not been asked about it.
    pub fn rebuilt(&self) -> Result<bool> {
        self.metric("rebuilt")
    }
    pub fn rebuilt_noted(&mut self) -> Result<()> {
        self.db
            .execute("DELETE FROM metrics WHERE key='rebuilt'", [])?;
        Ok(())
    }
}

pub(crate) fn remove_if_there(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}
