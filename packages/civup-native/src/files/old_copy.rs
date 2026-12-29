use super::*;
use crate::{
    store::{digest, valid_hash},
    CaptureStore,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::collections::{HashMap, HashSet};

pub(super) fn inventory(
    path: &Path,
    files: &mut Vec<PathBuf>,
    dirs: &mut Vec<PathBuf>,
    stop: &dyn Fn() -> bool,
) -> Result<u64> {
    if stop() {
        return Err(Error::ExportCancelled);
    }
    let meta = path.symlink_metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(Error::ExportSourceChanged);
        }
    }
    if meta.is_file() {
        files.push(path.to_owned());
        return Ok(meta.len());
    }
    if !meta.is_dir() {
        return Err(Error::ExportSourceChanged);
    }
    let mut bytes = 0;
    for entry in fs::read_dir(path)? {
        bytes += inventory(&entry?.path(), files, dirs, stop)?;
    }
    dirs.push(path.to_owned());
    Ok(bytes)
}

pub fn old_folder_bytes(old: &Path) -> Result<u64> {
    inventory(old, &mut Vec::new(), &mut Vec::new(), &|| false)
}

fn check(ok: bool) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(Error::ExportSourceChanged)
    }
}

fn pack_name(name: &str) -> bool {
    name.len() == 32 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

pub struct OldCopy {
    root: PathBuf,
    blobs: crate::source::Directory,
    old: PathBuf,
}

impl CaptureStore {
    pub fn old_copy_job(&self, old: &Path) -> Result<OldCopy> {
        if !self.idle()
            || crate::export::being_read()
                .iter()
                .any(|p| p.starts_with(&self.root) || p.starts_with(old))
        {
            return Err(Error::InUse);
        }
        Ok(OldCopy {
            root: self.root.clone(),
            blobs: self.blob_directory.clone(),
            old: old.to_owned(),
        })
    }

    pub fn delete_old_copy(&self, old: &Path, stop: impl Fn() -> bool) -> Result<()> {
        self.old_copy_job(old)?.run(stop)
    }
}

type Manifest = Vec<(PathBuf, [u8; 32])>;

impl OldCopy {
    pub fn run(self, stop: impl Fn() -> bool) -> Result<()> {
        let old = &self.old;
        let ready = || {
            if stop() {
                Err(Error::ExportCancelled)
            } else {
                Ok(())
            }
        };
        ready()?;
        let root = old.canonicalize()?;
        let live = self.root.canonicalize()?;
        check(!root.starts_with(&live) && !live.starts_with(&root))?;
        if crate::export::being_read()
            .iter()
            .any(|p| p.starts_with(&root))
        {
            return Err(Error::InUse);
        }
        let current = Connection::open_with_flags(
            live.join("capture.sqlite3"),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        current.busy_timeout(std::time::Duration::from_secs(2))?;
        current.execute_batch("PRAGMA synchronous=FULL")?;
        let mut files = Vec::new();
        let mut dirs = Vec::new();
        inventory(old, &mut files, &mut dirs, &stop)?;
        let database = old.join("capture.sqlite3");
        let lockfile = old.join("capture.lock");
        check(lockfile.is_file())?;
        let guard = lock(old)?;
        let id = crate::source::identity(&guard)?;
        let folder = root.to_str().ok_or(Error::ExportSourceChanged)?;
        let pending = current
            .query_row(
                "SELECT folder,lock_id,manifest FROM approved_copy",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?;
        let manifest: Manifest = if let Some((path, identity, text)) = pending {
            check(path == folder && identity == id)?;
            let manifest: Manifest = serde_json::from_str(&text).map_err(std::io::Error::other)?;
            let mut missing = HashSet::new();
            for (name, _) in &manifest {
                ready()?;
                check(
                    name.components()
                        .all(|c| matches!(c, std::path::Component::Normal(_))),
                )?;
                let path = old.join(name);
                if !path.try_exists()? {
                    missing.insert(path);
                }
            }
            self.verify(&current, &files, &database, &missing, &ready)?;
            manifest
        } else {
            let mut remove = self.verify(&current, &files, &database, &HashSet::new(), &ready)?;
            remove.push(database.clone());
            let mut manifest = Vec::new();
            for path in remove {
                ready()?;
                let relative = path.strip_prefix(old).map_err(std::io::Error::other)?;
                manifest.push((relative.to_owned(), digest_until(&path, &stop)?));
            }
            ready()?;
            current.execute(
                "INSERT INTO approved_copy VALUES(1,?,?,?)",
                rusqlite::params![
                    folder,
                    id,
                    serde_json::to_string(&manifest).map_err(std::io::Error::other)?
                ],
            )?;
            manifest
        };
        let mut parents = HashSet::new();
        let mut remaining = Vec::new();
        for (name, hash) in manifest {
            ready()?;
            check(
                name.components()
                    .all(|c| matches!(c, std::path::Component::Normal(_))),
            )?;
            let path = old.join(name);
            parents.extend(
                path.ancestors()
                    .skip(1)
                    .take_while(|p| *p != old)
                    .map(Path::to_owned),
            );
            if path.try_exists()? {
                check(digest_until(&path, &stop)? == hash)?;
                remaining.push(path);
            }
        }
        for path in remaining {
            ready()?;
            fs::remove_file(path)?;
        }
        drop(guard);
        if lockfile.metadata()?.len() == 0 {
            fs::remove_file(lockfile)?;
        }
        for dir in dirs {
            if parents.contains(&dir)
                || dir == *old
                || ["blobs", "packs", "analysis", "logs", "staging"]
                    .iter()
                    .any(|n| dir == old.join(n))
            {
                let _ = fs::remove_dir(dir);
            }
        }
        current.execute_batch("BEGIN; DELETE FROM approved_copy; DELETE FROM removed_saves; DELETE FROM removed_logs; DELETE FROM moved_logs; DELETE FROM move_source; COMMIT;")?;
        Ok(())
    }

    fn verify(
        &self,
        current: &Connection,
        files: &[PathBuf],
        database: &Path,
        missing: &HashSet<PathBuf>,
        ready: &dyn Fn() -> Result<()>,
    ) -> Result<Vec<PathBuf>> {
        let old = &self.old;
        let source = old.canonicalize()?;
        let identity = crate::source::identity(&File::open(database)?)?;
        let moved = current.query_row(
            "SELECT EXISTS(SELECT 1 FROM move_source WHERE folder=? AND db_id=?)",
            rusqlite::params![source.to_str(), identity],
            |r| r.get::<_, bool>(0),
        )?;
        let removals = |sql: &str| -> Result<HashSet<String>> {
            if !moved {
                return Ok(HashSet::new());
            }
            Ok(current
                .prepare(sql)?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        };
        let removed_saves = removals("SELECT hash FROM removed_saves")?;
        let removed_logs = removals("SELECT hash FROM removed_logs")?;
        let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        check(db.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))? == "ok")?;
        let strings = |sql: &str| -> Result<HashSet<String>> {
            Ok(db
                .prepare(sql)?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        };
        let mut expected = strings("SELECT hash FROM artifacts")?;
        let mut packs = strings("SELECT name FROM packs")?;
        // Only files already removed by the approved pass may be absent.
        for path in missing {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if path.parent() == Some(old.join("blobs").as_path()) {
                    expected.remove(name);
                } else if path.parent() == Some(old.join("packs").as_path()) && packs.remove(name) {
                    let mut entries = db.prepare("SELECT hash FROM packed WHERE pack=?")?;
                    for hash in entries.query_map([name], |r| r.get::<_, String>(0))? {
                        expected.remove(&hash?);
                    }
                }
            }
        }
        let analyses = strings("SELECT id FROM analyses")?;
        let mut hashes = HashSet::new();
        let mut logs = HashSet::new();
        let mut remove = Vec::new();

        for path in files {
            ready()?;
            let relative = path.strip_prefix(old).map_err(std::io::Error::other)?;
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let parent = relative.parent().unwrap_or(Path::new(""));
            if parent == Path::new("packs") && pack_name(name) {
                if !packs.remove(name) {
                    if crate::pack::verified_hashes(path, ready).is_ok() {
                        return Err(Error::ExportSourceChanged);
                    }
                    continue;
                }
                let entries = crate::pack::verified_hashes(path, ready)?;
                hashes.extend(entries);
            } else if parent == Path::new("blobs") && valid_hash(name) {
                if digest(&fs::read(path)?) != name {
                    check(!expected.contains(name))?;
                    continue;
                }
                hashes.insert(name.to_owned());
            } else if let Ok(log) = relative.strip_prefix("logs") {
                let Some(game) = log
                    .iter()
                    .next()
                    .and_then(|s| s.to_str())
                    .and_then(|s| s.parse::<i64>().ok())
                else {
                    continue;
                };
                if path.extension().is_some_and(|e| e == "zst") {
                    let data = fs::read(path)?;
                    if data.len() < 40 || !data[data.len() - 40..].starts_with(&HASHED) {
                        check(!data.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]))?;
                        continue;
                    }
                    let data = read_packed(path).ok_or(Error::ExportSourceChanged)??;
                    logs.insert((log.with_extension(""), data.len(), digest(&data)));
                } else if beside(path, ".sha256").is_file() {
                    let (data, whole) = read_plain(path).ok_or(Error::ExportSourceChanged)??;
                    check(whole)?;
                    logs.insert((log.to_owned(), data.len(), digest(&data)));
                    remove.push(beside(path, ".sha256"));
                } else if missing.contains(&beside(path, ".sha256")) {
                    // The manifest still authenticates the plain file after its seal went first.
                    let data = fs::read(path)?;
                    logs.insert((log.to_owned(), data.len(), digest(&data)));
                } else if log == Path::new(&game.to_string()).join("state.json") {
                    let state: serde_json::Value =
                        serde_json::from_slice(&fs::read(path)?).unwrap_or_default();
                    if !state["logs"].is_object() {
                        continue;
                    }
                } else {
                    continue;
                }
            } else if parent == Path::new("analysis")
                && path
                    .extension()
                    .is_some_and(|e| e == "json" || e == "opening")
                && path
                    .file_stem()
                    .and_then(|n| n.to_str())
                    .is_some_and(|id| analyses.contains(id))
            {
                if !digest_of(path).is_some_and(|h| digest_of(&self.root.join(relative)) == Some(h))
                {
                    continue;
                }
            } else if relative == Path::new("quality.json")
                || parent == Path::new("")
                    && (name == "wanted-saves.json"
                        || name
                            .strip_prefix("wanted-saves.")
                            .and_then(|n| n.strip_suffix(".json"))
                            .is_some_and(|n| {
                                n.len() == 16 && n.bytes().all(|b| b.is_ascii_hexdigit())
                            }))
            {
                if !digest_of(path).is_some_and(|h| digest_of(&self.root.join(relative)) == Some(h))
                {
                    continue;
                }
            } else {
                continue;
            }
            remove.push(path.clone());
        }
        check(packs.is_empty() && expected.is_subset(&hashes))?;
        let available = current
            .prepare("SELECT hash FROM artifacts")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        hashes.retain(|hash| available.contains(hash) || !removed_saves.contains(hash));
        let indexed = current
            .prepare("SELECT hash FROM game_saves JOIN games ON games.id=game_saves.game")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        for hash in strings("SELECT hash FROM game_saves")? {
            if hashes.contains(&hash) {
                check(indexed.contains(&hash))?;
            }
        }
        check(hashes.is_subset(&available))?;
        let mut checked = HashMap::new();
        for hash in hashes {
            ready()?;
            if let Some((name, position)) = current
                .query_row(
                    "SELECT pack,position FROM packed WHERE hash=? AND pack IS NOT NULL",
                    [&hash],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)),
                )
                .optional()?
            {
                let pack = self.root.join("packs").join(name);
                check(
                    pack.parent() == Some(self.root.join("packs").as_path())
                        && pack
                            .file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(pack_name),
                )?;
                if !checked.contains_key(&pack) {
                    checked.insert(pack.clone(), crate::pack::verified_hashes(&pack, ready)?);
                }
                check(checked[&pack].get(position as usize) == Some(&hash))?;
            } else {
                check(valid_hash(&hash))?;
                let source = crate::source::Source {
                    directory: self.blobs.clone(),
                    name: hash.clone().into(),
                    path: self.root.join("blobs").join(&hash),
                };
                let mut sha = Sha256::new();
                std::io::copy(&mut source.open_export_read()?, &mut sha)?;
                check(format!("{:x}", sha.finalize()) == hash)?;
            }
        }
        let logs_folder = self.root.join("logs");
        let games = current
            .prepare("SELECT id FROM games")?
            .query_map([], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        logs.retain(|(_, _, hash)| !removed_logs.contains(hash));
        for name in log_names(&logs_folder)? {
            if !name
                .split('/')
                .next()
                .and_then(|id| id.parse::<i64>().ok())
                .is_some_and(|id| games.contains(&id))
            {
                continue;
            }
            if logs.is_empty() {
                break;
            }
            ready()?;
            if let Ok(data) = read_log(&logs_folder.join(&name)) {
                let full = digest(&data);
                logs.retain(|(path, len, hash)| {
                    *hash != full && !(path == Path::new(&name) && starts_as(&data, *len, hash))
                });
            }
        }
        check(logs.is_empty())?;
        Ok(remove)
    }
}
