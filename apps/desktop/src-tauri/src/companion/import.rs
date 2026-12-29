//! A one-off: `civup-desktop --import-games <folder> [--data <folder>]` takes a folder of game ZIPs
//! into CivUp, then reads every file back to check it. `--data` uses a copy of CivUp's folders.
use super::{
    archive::{self, Storage},
    automatic_recording::{head, HEADER_BYTES},
    games::save_facts,
    save_header,
};
use civup_native::{CaptureStore, Config, Keep, SaveFacts};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs::{self, File},
    io::{self, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
    time::UNIX_EPOCH,
};

type Failed = Box<dyn std::error::Error>;

/// None unless the app was started to import.
pub fn run(args: impl Iterator<Item = OsString>) -> Option<i32> {
    let args: Vec<_> = args.collect();
    let value = |name: &str| {
        let at = args.iter().position(|arg| arg == name)?;
        args.get(at + 1).map(PathBuf::from)
    };
    let source = value("--import-games")?;
    let mut report = Report::default();
    let data = value("--data");
    let civ = super::capture_options::running;
    Some(match import(&source, data.as_deref(), &mut report, civ) {
        Ok(true) => 0,
        Ok(false) => 1,
        Err(error) => {
            report.line(&format!("Not imported: {error}"));
            2
        }
    })
}

/// Printed, and kept in a file since the app has no console of its own.
#[derive(Default)]
struct Report {
    /// Where the file is made once there is a first line.
    folder: Option<PathBuf>,
    file: Option<File>,
}
impl Report {
    fn line(&mut self, text: &str) {
        if let Some(folder) = self.folder.take() {
            if let Some((path, file)) = new_report(&folder) {
                let _ = writeln!(io::stdout(), "Report: {}", path.display());
                self.file = Some(file);
            }
        }
        let _ = writeln!(io::stdout(), "{text}");
        if let Some(file) = &mut self.file {
            let _ = writeln!(file, "{text}");
        }
    }
}

/// A file named after the time, never one that is there already.
fn new_report(folder: &Path) -> Option<(PathBuf, File)> {
    // SAFETY: it only fills the value it returns.
    let now = unsafe {
        let mut now = std::mem::zeroed();
        windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut now);
        now
    };
    let day = format!("{:04}-{:02}-{:02}", now.wYear, now.wMonth, now.wDay);
    let time = format!("{:02}{:02}{:02}", now.wHour, now.wMinute, now.wSecond);
    (1..100).find_map(|n| {
        let path = folder.join(format!("import-report {day} {time} {n}.txt"));
        let file = File::options().write(true).create_new(true).open(&path);
        Some((path, file.ok()?))
    })
}

struct Entry {
    /// Its path inside the ZIP or folder.
    name: String,
    at_ms: u64,
    bytes: Vec<u8>,
}

impl Entry {
    fn is_save(&self) -> bool {
        self.name.to_ascii_lowercase().ends_with(".civ6save")
    }

    /// Where it goes among a game's logs.
    fn log_name(&self) -> &str {
        self.name.strip_prefix("logs/").unwrap_or(&self.name)
    }
}

fn hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// ZIPs hold the time on the clock here.
fn unix_ms(time: zip::DateTime) -> Option<u64> {
    use windows_sys::Win32::{
        Foundation::{FILETIME, SYSTEMTIME},
        System::Time::{SystemTimeToFileTime, TzSpecificLocalTimeToSystemTime},
    };
    let local = SYSTEMTIME {
        wYear: time.year(),
        wMonth: time.month().into(),
        wDayOfWeek: 0,
        wDay: time.day().into(),
        wHour: time.hour().into(),
        wMinute: time.minute().into(),
        wSecond: time.second().into(),
        wMilliseconds: 0,
    };
    let mut utc = local;
    let mut ticks = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    // SAFETY: every pointer is to a value that lives through the call.
    let converted = unsafe {
        TzSpecificLocalTimeToSystemTime(std::ptr::null(), &local, &mut utc) != 0
            && SystemTimeToFileTime(&utc, &mut ticks) != 0
    };
    let ticks = u64::from(ticks.dwHighDateTime) << 32 | u64::from(ticks.dwLowDateTime);
    (converted && ticks > 0).then(|| (ticks / 10_000).saturating_sub(11_644_473_600_000))
}

fn modified(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |time| time.as_millis() as u64)
}

fn files(folder: &Path, found: &mut Vec<PathBuf>) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            files(&entry.path(), found)?;
        } else if kind.is_file() {
            found.push(entry.path());
        }
    }
    Ok(())
}

/// Reads the files of a ZIP or an unpacked game, one at a time.
fn each(source: &Path, mut take: impl FnMut(Entry) -> Result<(), Failed>) -> Result<(), Failed> {
    if source.is_dir() {
        let mut found = Vec::new();
        files(source, &mut found)?;
        for path in found {
            let name = path.strip_prefix(source)?.to_string_lossy();
            take(Entry {
                name: name.replace('\\', "/"),
                at_ms: modified(&fs::metadata(&path)?),
                bytes: fs::read(&path)?,
            })?;
        }
        return Ok(());
    }
    let written = modified(&fs::metadata(source)?);
    let mut entry = |mut file: zip::read::ZipFile<'_, _>| -> Result<(), Failed> {
        if file.is_dir() {
            return Ok(());
        }
        let path = file
            .enclosed_name()
            .ok_or_else(|| format!("unsafe path in {}", source.display()))?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        take(Entry {
            name: path.to_string_lossy().replace('\\', "/"),
            at_ms: file.last_modified().and_then(unix_ms).unwrap_or(written),
            bytes,
        })
    };
    let listed = listed(source)?;
    let mut zip = zip::ZipArchive::new(BufReader::new(File::open(source)?))?;
    if listed == Some(zip.len()) {
        for i in 0..zip.len() {
            entry(zip.by_index(i)?)?;
        }
        return Ok(());
    }
    // Entries share a name, and the index keeps one of them, so all are read in order.
    let mut input = BufReader::new(File::open(source)?);
    let mut read = 0;
    while let Some(file) = zip::read::read_zipfile_from_stream(&mut input)? {
        read += 1;
        entry(file)?;
    }
    if Some(read) != listed {
        return Err(format!("not every file in {} can be read", source.display()).into());
    }
    Ok(())
}

/// How many files a ZIP says it holds.
fn listed(source: &Path) -> io::Result<Option<usize>> {
    let mut file = File::open(source)?;
    let end = file.seek(SeekFrom::End(0))?;
    file.seek(SeekFrom::Start(end.saturating_sub(22 + 65535)))?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail)?;
    let at = tail.windows(4).rposition(|bytes| bytes == b"PK\x05\x06");
    Ok(at
        .and_then(|at| tail.get(at + 10..at + 12))
        .map(|count| u16::from_le_bytes([count[0], count[1]]).into()))
}

/// The ZIPs in a folder and the folders there that hold saves.
fn sources(folder: &Path) -> Result<Vec<PathBuf>, Failed> {
    let mut found = Vec::new();
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        let take = if path.is_dir() {
            let mut inside = Vec::new();
            files(&path, &mut inside)?;
            inside.iter().any(|p| {
                p.extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("Civ6Save"))
            })
        } else {
            path.extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("zip"))
        };
        if take {
            found.push(path);
        }
    }
    found.sort();
    Ok(found)
}

fn name_of(source: &Path) -> String {
    let name = if source.is_dir() {
        source.file_name()
    } else {
        source.file_stem()
    };
    name.unwrap_or_default().to_string_lossy().into_owned()
}

/// Puts saves copied earlier into their games, so that the same saves are found again.
fn index(store: &mut CaptureStore) -> Result<(), Failed> {
    loop {
        let saves = store.unindexed(8)?;
        if saves.is_empty() {
            return Ok(());
        }
        let facts: Vec<(String, SaveFacts)> = saves
            .into_iter()
            .map(|(hash, _)| {
                let header = head(store, &hash)
                    .ok()
                    .and_then(|bytes| save_header::parse(&bytes));
                (hash, save_facts(header))
            })
            .collect();
        store.index_saves(&facts, None)?;
    }
}

/// Takes one game in. Returns which of CivUp's games it went into, and its date.
fn take_in(store: &mut CaptureStore, root: &Path, source: &Path) -> Result<(i64, u64), Failed> {
    let name = name_of(source);
    let (mut saves, mut newest) = (Vec::new(), 0);
    each(source, |entry| {
        newest = newest.max(entry.at_ms);
        if entry.is_save() {
            let hash = store.import_save(&entry.bytes, entry.at_ms)?;
            let start = &entry.bytes[..entry.bytes.len().min(HEADER_BYTES as usize)];
            saves.push((hash, save_facts(save_header::parse(start))));
        }
        Ok(())
    })?;
    let game = store.import_game(&name, newest, &saves)?;
    let logs = root.join("logs").join(game.to_string());
    fs::create_dir_all(&logs)?;
    each(source, |entry| {
        if entry.is_save() {
            return Ok(());
        }
        let log = entry.log_name();
        // Another file of that name keeps it, and this one goes under the ZIP's.
        let mut targets = [logs.join(log), logs.join(&name).join(log)]
            .into_iter()
            .chain((2..1000).map(|n| logs.join(format!("{name} {n}")).join(log)));
        loop {
            let target = targets.next().ok_or("too many files of one name")?;
            if civup_native::write_log(&target, &entry.bytes)? {
                return Ok(());
            }
        }
    })?;
    civup_native::compress_logs(&logs)?;
    while let Some(job) = store.pack_job(&Keep::default())? {
        store.packed(job.run(&AtomicBool::new(false))?)?;
    }
    Ok((game, newest))
}

/// Reads a game's files back from CivUp. Returns how many there are and which are missing.
fn check(
    store: &CaptureStore,
    root: &Path,
    source: &Path,
    game: i64,
) -> Result<(usize, Vec<String>), Failed> {
    let logs = root.join("logs").join(game.to_string());
    let held = civup_native::log_names(&logs)?;
    let (mut total, mut missing) = (0, Vec::new());
    each(source, |entry| {
        total += 1;
        let hash = hex(&entry.bytes);
        let found = if entry.is_save() {
            store.game_of(&hash)?.is_some()
                && store.open_export(&hash).is_ok_and(|lease| {
                    let mut bytes = Vec::new();
                    lease.file().is_ok_and(|mut file| {
                        file.read_to_end(&mut bytes).is_ok() && hex(&bytes) == hash
                    })
                })
        } else {
            let file_name = Path::new(entry.log_name()).file_name();
            held.iter()
                .filter(|held| {
                    Path::new(held)
                        .file_name()
                        .zip(file_name)
                        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
                })
                .any(|held| {
                    civup_native::read_log(&logs.join(held)).is_ok_and(|read| read == entry.bytes)
                })
        };
        if !found {
            missing.push(entry.name);
        }
        Ok(())
    })?;
    Ok((total, missing))
}

/// False when something could not be read back.
fn import(
    source: &Path,
    data: Option<&Path>,
    report: &mut Report,
    civ: impl Fn() -> Option<bool>,
) -> Result<bool, Failed> {
    let own = |base: Option<PathBuf>| {
        data.map(Path::to_owned)
            .or_else(|| base.map(|base| base.join(crate::account::APP_ID)))
            .ok_or("no folder for CivUp's files")
    };
    let (config, local) = (own(dirs::config_dir())?, own(dirs::data_local_dir())?);
    // Set first: a release build has no console to say why it refused.
    report.folder = Some(local.clone());
    if civ() != Some(false) {
        return Err("close Civ first".into());
    }
    // Only a choice that reads back whole: an import must never cost an older game.
    let storage = Storage::stored(&config.join(archive::FILE))
        .filter(|storage| storage.keep_forever && !storage.unsure && !storage.choose)
        .ok_or("set games to \"Don't delete\" first, or CivUp would remove the older ones")?;
    // A copy stays in its own folder, wherever the real games are.
    let folder = storage.folder.clone().filter(|_| data.is_none());
    let root = folder.clone().unwrap_or(local.join("recordings"));
    if folder.is_some() && !root.join("capture.sqlite3").is_file() {
        return Err("the folder with CivUp's games is not there".into());
    }
    let games = sources(source)?;
    if games.is_empty() {
        return Err("no game ZIPs in that folder".into());
    }
    let config = Config {
        max_archive_bytes: storage.bytes(),
        server: crate::account::server_key(),
        ..Config::default()
    };
    let mut store = CaptureStore::open(root.clone(), config).map_err(|error| match error {
        civup_native::Error::AlreadyOpen => Failed::from("quit CivUp first, also from the tray"),
        error => error.into(),
    })?;
    report.line(&format!("Importing into {}", root.display()));
    index(&mut store)?;
    let mut taken = Vec::new();
    for path in games {
        if civ() == Some(true) {
            return Err("Civ started; run the import again once it is closed".into());
        }
        let (game, at) = take_in(&mut store, &root, &path)?;
        report.line(&format!("Imported {}", name_of(&path)));
        taken.push((path, game, at));
    }
    report.line("Checking every file");
    let mut complete = true;
    for (path, game, at) in taken {
        // Logs follow the imported name, but a later ZIP may have taken only some saves.
        let game = store.imported_game(&name_of(&path), at)?.unwrap_or(game);
        let (total, missing) = check(&store, &root, &path, game)?;
        complete &= missing.is_empty();
        report.line(&format!(
            "{}: game {game}, {total} files, {} matched, {} missing",
            name_of(&path),
            total - missing.len(),
            missing.len()
        ));
        for name in missing {
            report.line(&format!("  missing {name}"));
        }
    }
    report.line(&format!(
        "CivUp's games now take {:.1} MB",
        store.status()?.archive_bytes as f64 / 1e6
    ));
    Ok(complete)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zip_of(path: &Path, entries: &[(&str, &str)]) {
        let mut zip = zip::ZipWriter::new(File::create(path).unwrap());
        for (name, text) in entries {
            let time = zip::DateTime::from_date_and_time(2026, 5, 3, 20, 15, 0).unwrap();
            let options = zip::write::SimpleFileOptions::default().last_modified_time(time);
            zip.start_file(*name, options).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn files_of_one_name_all_come_in_and_none_is_written_over() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("games");
        let data = temp.path().join("data");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&data).unwrap();
        fs::write(
            data.join("storage.json"),
            r#"{"sizeGb":2,"keepForever":true}"#,
        )
        .unwrap();
        let zip = source.join("Twice.zip");
        let save = "save".repeat(500);
        zip_of(
            &zip,
            &[
                ("a.Civ6Save", &save),
                ("b.Civ6Save", "another"),
                ("logs/x.csv", "one"),
                ("logs/y.csv", "two"),
            ],
        );
        // The writer refuses a name twice, so the second is renamed afterwards.
        let mut bytes = fs::read(&zip).unwrap();
        for (from, to) in [("b.Civ6Save", "a.Civ6Save"), ("logs/y.csv", "logs/x.csv")] {
            for at in 0..bytes.len() - from.len() {
                if bytes[at..].starts_with(from.as_bytes()) {
                    bytes[at..at + to.len()].copy_from_slice(to.as_bytes());
                }
            }
        }
        fs::write(&zip, bytes).unwrap();
        let run = || import(&source, Some(&data), &mut Report::default(), || Some(false));
        assert!(run().unwrap());
        let logs = data.join("recordings/logs/1");
        let read = |name: &str| civup_native::read_log(&logs.join(name)).unwrap();
        assert_eq!(read("x.csv"), b"one");
        assert_eq!(read("Twice/x.csv"), b"two");
        // Changed again, it takes a third name.
        zip_of(&zip, &[("a.Civ6Save", &save), ("logs/x.csv", "three")]);
        assert!(run().unwrap());
        assert_eq!(read("Twice/x.csv"), b"two");
        assert_eq!(read("Twice 2/x.csv"), b"three");
    }

    #[test]
    fn a_later_zip_can_take_just_one_save_without_losing_the_other_files() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let source = temp.path().join("source");
        fs::create_dir(&data).unwrap();
        fs::create_dir(&source).unwrap();
        fs::write(
            data.join("storage.json"),
            r#"{"sizeGb":2,"keepForever":true}"#,
        )
        .unwrap();
        zip_of(
            &source.join("A.zip"),
            &[
                ("a.Civ6Save", "a"),
                ("b.Civ6Save", "b"),
                ("logs/x.csv", "old"),
            ],
        );
        zip_of(
            &source.join("B.zip"),
            &[
                ("c.Civ6Save", "c"),
                ("d.Civ6Save", "d"),
                ("logs/X.csv", "new"),
            ],
        );
        zip_of(
            &source.join("C.zip"),
            &[
                ("a.Civ6Save", "a"),
                ("c.Civ6Save", "c"),
                ("d.Civ6Save", "d"),
            ],
        );
        assert!(import(&source, Some(&data), &mut Report::default(), || Some(false)).unwrap());
        zip_of(
            &source.join("D.zip"),
            &[
                ("b.Civ6Save", "b"),
                ("c.Civ6Save", "c"),
                ("d.Civ6Save", "d"),
            ],
        );
        assert!(import(&source, Some(&data), &mut Report::default(), || Some(false)).unwrap());
    }

    #[test]
    fn an_import_needs_dont_delete_adds_each_save_once_and_reads_everything_back() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("games");
        let data = temp.path().join("data");
        fs::create_dir_all(source.join("Unpacked test")).unwrap();
        fs::create_dir_all(&data).unwrap();
        let one = "one".repeat(1000);
        let two = "two".repeat(1000);
        zip_of(
            &source.join("First test.zip"),
            &[
                ("AutoSave_0001.Civ6Save", &one),
                ("logs/CombatLog.csv", "a"),
                ("review.md", "good"),
            ],
        );
        zip_of(
            &source.join("First test 2.zip"),
            &[
                ("AutoSave_0001.Civ6Save", &one),
                ("older/AutoSave_0002.Civ6Save", &two),
                ("logs/CombatLog.csv", "b"),
            ],
        );
        zip_of(&source.join("Logs only.zip"), &[("logs/Lua.log", "c")]);
        fs::write(source.join("Unpacked test/AutoSave_0001.Civ6Save"), "three").unwrap();
        let closed = || Some(false);
        let run_once = || import(&source, Some(&data), &mut Report::default(), closed);
        let mut report = Report::default();
        assert!(import(&source, Some(&data), &mut report, closed)
            .unwrap_err()
            .to_string()
            .contains("Don't delete"));
        report.line("Not imported");
        assert!(
            report.file.is_some(),
            "a refusal has somewhere to be written"
        );
        for unsure in [
            r#"{"sizeGb":2,"keepForever":true,"choose":true}"#,
            "{}",
            "not settings",
            r#"{"keepForever":true}"#,
            r#"{"sizeGb":2,"keepForever":false}"#,
            r#"{"sizeGb":2,"keepForever":true,"unsure":true}"#,
        ] {
            fs::write(data.join("storage.json"), unsure).unwrap();
            assert!(run_once().is_err(), "{unsure}");
        }
        // A folder named in copied settings is left alone.
        let elsewhere = temp.path().join("elsewhere");
        fs::write(
            data.join("storage.json"),
            format!(
                r#"{{"sizeGb":2,"keepForever":true,"folder":{}}}"#,
                serde_json::to_string(&elsewhere).unwrap()
            ),
        )
        .unwrap();
        for civ in [None, Some(true)] {
            assert!(import(&source, Some(&data), &mut Report::default(), || civ).is_err());
        }
        // Civ starts after the first ZIP, and a save was copied that is in no game yet.
        let seen = std::cell::Cell::new(0);
        let starts = || {
            seen.set(seen.get() + 1);
            Some(seen.get() > 2)
        };
        assert!(import(&source, Some(&data), &mut Report::default(), starts).is_err());
        let config = Config {
            server: crate::account::server_key(),
            ..Config::default()
        };
        let mut store = CaptureStore::open(data.join("recordings"), config).unwrap();
        store.import_save(b"three", 1_777_000_000_000).unwrap();
        drop(store);
        for _ in 0..2 {
            assert!(run_once().unwrap());
            assert!(!elsewhere.exists());
            let store = CaptureStore::open(
                data.join("recordings"),
                Config {
                    server: crate::account::server_key(),
                    ..Config::default()
                },
            )
            .unwrap();
            let (games, total) = store.games(10, None).unwrap();
            assert_eq!(total, 3);
            let mut found: Vec<_> = games
                .iter()
                .map(|game| (game.name.clone().unwrap(), game.saves))
                .collect();
            found.sort();
            assert_eq!(
                found,
                [
                    ("First test, First test 2".to_owned(), 2),
                    ("Logs only".to_owned(), 0),
                    ("Unpacked test".to_owned(), 1),
                ]
            );
            let dated = games.iter().find(|game| game.saves == 2).unwrap().at;
            let may = 1_777_000_000_000..1_778_000_000_000;
            assert!(may.contains(&dated), "{dated}");
        }
        // Each run has a report of its own.
        let reports = fs::read_dir(&data).unwrap().filter(|entry| {
            let name = entry.as_ref().unwrap().file_name();
            name.to_string_lossy().starts_with("import-report ")
        });
        assert!(reports.count() >= 4);
    }
}
