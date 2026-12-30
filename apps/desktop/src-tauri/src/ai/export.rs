use super::{work::Stop, Answer};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const FAILED: &str = "export_failed";
const RESERVE: u64 = 64 << 20;
type Receipt = Vec<(String, String)>;

fn plain(path: &Path, dir: bool) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    if dir {
        meta.is_dir()
    } else {
        meta.is_file()
    }
}
fn leaf(name: &str) -> bool {
    name.starts_with("file-")
        && name.len() <= 110
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}
fn safe(name: &str) -> String {
    name.chars()
        .take(80)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim_matches('.')
        .to_owned()
}

pub(super) fn previous(root: &Path) -> Vec<PathBuf> {
    if !plain(root, true) {
        return vec![];
    }
    let Ok(entries) = fs::read_dir(root) else {
        return vec![];
    };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name().and_then(|s| s.to_str()).is_some_and(|s| {
                s.strip_prefix("game-")
                    .and_then(|v| v.strip_suffix(".json"))
                    .is_some_and(|id| {
                        id.len() == 16 && id.bytes().all(|b| b.is_ascii_alphanumeric())
                    })
            }) && plain(p, false)
        })
        .collect()
}
pub(super) fn cleanup(receipts: Vec<PathBuf>) {
    for receipt in receipts {
        let dir = receipt.with_extension("");
        if !dir.parent().is_some_and(|p| plain(p, true))
            || !plain(&dir, true)
            || !plain(&receipt, false)
        {
            continue;
        }
        let Some(files) = crate::companion::model::load::<Receipt>(&receipt, 4 << 20) else {
            continue;
        };
        let mut retry = false;
        for (name, hash) in files {
            if !leaf(&name) {
                continue;
            }
            let path = dir.join(&name);
            if !plain(&path, false) {
                continue;
            }
            if hash.is_empty()
                && name.ends_with(&format!(
                    "-{}.part",
                    dir.file_name().unwrap().to_string_lossy()
                ))
            {
                retry |= fs::remove_file(path).is_err();
                continue;
            }
            let mut sha = Sha256::new();
            if File::open(&path)
                .and_then(|mut f| io::copy(&mut f, &mut sha))
                .is_err()
            {
                retry = true;
            } else if format!("{:x}", sha.finalize()) == hash && fs::remove_file(&path).is_err() {
                retry = true;
            }
        }
        if !retry {
            let _ = fs::remove_file(receipt);
            let _ = fs::remove_dir(dir);
        }
    }
}

#[derive(Default, Clone)]
pub(super) struct Pending(std::sync::Arc<Reservation>);
#[derive(Default)]
struct Reservation {
    receipt: std::sync::Mutex<Option<PathBuf>>,
}
impl Pending {
    fn record(&self, path: &Path) {
        *self.0.receipt.lock().unwrap() = Some(path.to_owned());
    }
    pub(super) fn publish(self) {
        self.0.receipt.lock().unwrap().take();
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(Some(path)) = self.receipt.get_mut().map(Option::take) {
            tauri::async_runtime::spawn_blocking(move || {
                civup_native::quietly(|| cleanup(vec![path]))
            });
        }
    }
}
struct Folder {
    path: PathBuf,
    receipt: PathBuf,
    files: Receipt,
}
impl Folder {
    fn new(root: &Path, bytes: u64) -> Result<Self, &'static str> {
        fs::create_dir_all(root).map_err(|_| FAILED)?;
        if !plain(root, true) {
            return Err(FAILED);
        }
        if fs2::available_space(root).map_err(|_| FAILED)? < bytes.saturating_add(RESERVE) {
            return Err("storage_full");
        }
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).map_err(|_| FAILED)?;
        let path = root.join(format!("game-{:016x}", u64::from_le_bytes(random)));
        let receipt = path.with_extension("json");
        let mut file = File::create_new(&receipt).map_err(|_| FAILED)?;
        let folder = Self {
            path,
            receipt,
            files: vec![],
        };
        if file.write_all(b"[]").and_then(|_| file.sync_all()).is_err()
            || fs::create_dir(&folder.path).is_err()
        {
            let _ = fs::remove_file(&folder.receipt);
            return Err(FAILED);
        }
        Ok(folder)
    }
    fn save(&self) -> Result<(), &'static str> {
        crate::companion::model::persist(&self.receipt, &self.files).map_err(|_| FAILED)
    }
    fn add(&mut self, label: &str, mut input: impl Read, stop: &Stop) -> Result<(), &'static str> {
        let name = format!("file-{}-{}", self.files.len(), safe(label));
        if !leaf(&name) || !plain(&self.path, true) {
            return Err(FAILED);
        }
        let path = self.path.join(&name);
        let partial = format!(
            "file-{}-{}.part",
            self.files.len(),
            self.path.file_name().unwrap().to_string_lossy()
        );
        let temp = self.path.join(&partial);
        self.files.push((partial, String::new()));
        self.save()?;
        let mut out = File::create_new(&temp).map_err(|_| FAILED)?;
        let write = (|| {
            let mut sha = Sha256::new();
            let mut buf = vec![0; 128 * 1024];
            loop {
                stop.check()?;
                let n = input.read(&mut buf).map_err(|_| FAILED)?;
                if n == 0 {
                    break;
                }
                out.write_all(&buf[..n]).map_err(|_| FAILED)?;
                sha.update(&buf[..n]);
            }
            out.sync_all().map_err(|_| FAILED)?;
            self.files.push((name, format!("{:x}", sha.finalize())));
            self.save()?;
            fs::hard_link(&temp, &path).map_err(|_| FAILED)?;
            self.files.remove(self.files.len() - 2);
            Ok(())
        })();
        drop(out);
        let _ = fs::remove_file(&temp);
        write
    }
    fn finish(&self) -> Answer {
        self.save()?;
        Ok(json!({"path":self.path,"files":self.files.len()}))
    }
}
fn checked_logs(dir: &Path) -> Result<Vec<String>, &'static str> {
    for path in [dir.parent().ok_or(FAILED)?, dir] {
        match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
            Ok(_) if plain(path, true) => {}
            _ => return Err(FAILED),
        }
    }
    let names = civup_native::log_names(dir).map_err(|_| FAILED)?;
    for name in &names {
        let path = dir.join(name);
        if !path.starts_with(dir)
            || !path
                .ancestors()
                .skip(1)
                .take_while(|p| *p != dir)
                .all(|p| plain(p, true))
        {
            return Err(FAILED);
        }
        for suffix in ["", ".zst", ".sha256"] {
            let file = dir.join(format!("{name}{suffix}"));
            match file.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Ok(_) if plain(&file, false) => {}
                _ => return Err(FAILED),
            }
        }
    }
    Ok(names)
}
pub(super) fn run(
    root: &Path,
    saves: &[super::work::Save],
    logs: Option<&Path>,
    stop: &Stop,
    pending: &Pending,
) -> Answer {
    let mut bytes = saves
        .iter()
        .try_fold(0u64, |sum, (lease, _)| {
            sum.checked_add(lease.artifact().bytes)
        })
        .ok_or(FAILED)?;
    let mut names = vec![];
    if let Some(dir) = logs {
        for name in checked_logs(dir)? {
            stop.check()?;
            let data = civup_native::read_log(&dir.join(&name)).map_err(|_| FAILED)?;
            bytes = bytes.checked_add(data.len() as u64).ok_or(FAILED)?;
            names.push(name);
        }
    }
    if bytes == 0 {
        return Err("no_files");
    }
    let mut folder = Folder::new(root, bytes)?;
    let answer = (|| {
        for (lease, turn) in saves {
            stop.check()?;
            let tag = turn.map_or_else(|| "unknown".to_owned(), |t| t.to_string());
            folder.add(
                &format!("turn-{tag}.Civ6Save"),
                lease.file().map_err(|_| FAILED)?,
                stop,
            )?;
        }
        if let Some(dir) = logs {
            for name in names {
                stop.check()?;
                let data = civup_native::read_log(&dir.join(&name)).map_err(|_| FAILED)?;
                folder.add(&name, data.as_slice(), stop)?;
            }
        }
        stop.check()?;
        let answer = folder.finish()?;
        pending.record(&folder.receipt);
        Ok(answer)
    })();
    if answer.is_err() {
        cleanup(vec![folder.receipt]);
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn export_stays_in_its_folder_and_cleanup_leaves_added_and_changed_files() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join("exports");
        let stop = Stop::fake(|| Some(false));
        assert!(Folder::new(&root, u64::MAX).is_err());
        let mut folder = Folder::new(&root, 10).unwrap();
        for name in [
            "../escape",
            "C:\\temp\\CON:extra",
            "..\\..\\logs\\NUL. ",
            "file.Civ6Save",
        ] {
            folder.add(name, &b"save"[..], &stop).unwrap();
        }
        let answer = folder.finish().unwrap();
        assert_eq!(answer["files"], 4);
        assert!(folder.path.starts_with(&root));
        assert_eq!(fs::read_dir(&folder.path).unwrap().count(), 4);
        assert!(!t.path().join("escape").exists());
        let changed = folder.path.join(&folder.files[0].0);
        fs::write(&changed, b"changed").unwrap();
        fs::write(folder.path.join("other.txt"), b"keep").unwrap();
        let receipts = previous(&root);
        let mut newer = Folder::new(&root, 1).unwrap();
        newer.add("file", &b"new"[..], &stop).unwrap();
        newer.finish().unwrap();
        cleanup(receipts);
        assert_eq!(fs::read(changed).unwrap(), b"changed");
        assert_eq!(fs::read(folder.path.join("other.txt")).unwrap(), b"keep");
        assert_eq!(fs::read_dir(&folder.path).unwrap().count(), 2);
        assert!(newer.path.join(&newer.files[0].0).is_file());
    }
    #[test]
    fn crash_before_finish_leaves_a_receipt_for_the_next_start() {
        let t = tempfile::tempdir().unwrap();
        let mut folder = Folder::new(t.path(), 10).unwrap();
        folder
            .add("log", &b"data"[..], &Stop::fake(|| Some(false)))
            .unwrap();
        let dir = folder.path.clone();
        drop(folder);
        cleanup(previous(t.path()));
        assert!(!dir.exists());
    }
    #[test]
    fn uncommitted_export_is_removed_when_the_final_check_fails() {
        let t = tempfile::tempdir().unwrap();
        let logs = t.path().join("logs").join("1");
        fs::create_dir_all(&logs).unwrap();
        fs::write(logs.join("Game.log"), b"synthetic").unwrap();
        fs::write(
            logs.join("Game.log.sha256"),
            format!("9 {:x}", Sha256::digest(b"synthetic")),
        )
        .unwrap();
        let root = t.path().join("exports");
        let pending = Pending::default();
        let answer = run(
            &root,
            &[],
            Some(&logs),
            &Stop::fake(|| Some(false)),
            &pending,
        )
        .unwrap();
        let dir = PathBuf::from(answer["path"].as_str().unwrap());
        assert_eq!(fs::read(dir.join("file-0-Game.log")).unwrap(), b"synthetic");
        drop(pending);
        let start = std::time::Instant::now();
        while dir.exists() && start.elapsed() < std::time::Duration::from_secs(60) {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(!dir.exists());
        assert!(logs.join("Game.log").is_file());
    }
    #[test]
    fn civ_start_interrupts_a_file_without_publishing_a_partial_copy() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static READS: AtomicUsize = AtomicUsize::new(0);
        let t = tempfile::tempdir().unwrap();
        let stop = Stop::fake(|| Some(READS.fetch_add(1, Ordering::Relaxed) > 0));
        let mut folder = Folder::new(t.path(), 1).unwrap();
        assert_eq!(
            folder.add("turn", &b"save"[..], &stop),
            Err("close_civ_first")
        );
        assert_eq!(fs::read_dir(&folder.path).unwrap().count(), 0);
    }
}
