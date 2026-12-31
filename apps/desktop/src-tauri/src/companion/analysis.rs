use super::model::{now_ms, CaptureContext, Failure, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{Emitter, Manager};

mod rebuild;

pub(super) static ANALYZER: Mutex<()> = Mutex::new(());
fn failed(e: impl std::fmt::Debug) -> Failure {
    Failure::diagnostic("bundle_failed", e)
}
fn valid(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit())
}
pub(super) fn directory(root: &Path) -> PathBuf {
    root.join("analysis")
}
fn reported_path(root: &Path, attempt: &str) -> PathBuf {
    directory(root).join(format!("{:x}.reported", Sha256::digest(attempt.as_bytes())))
}

pub(super) fn reported(root: &Path, attempt: &str) -> bool {
    reported_path(root, attempt).is_file()
}

// One marker covers all cached bundles for the attempt, even if a report arrives mid-analysis.
pub(super) fn remember_reported(root: &Path, attempt: &str) {
    let path = reported_path(root, attempt);
    if !path.is_file() {
        if let Err(error) = super::model::persist(&path, &true) {
            eprintln!("[companion:analysis] {error:?}");
        }
    }
}

pub(super) fn observe_context(root: &Path, context: &CaptureContext) {
    if let (Some("reported"), Some(attempt)) =
        (context.phase.as_deref(), context.attempt_id.as_deref())
    {
        remember_reported(root, attempt);
    }
}

fn update_ranked_phase(root: &Path, game: &mut Value) {
    if game["ranked"] == "active"
        && game["rankedAttempt"]
            .as_str()
            .is_some_and(|id| reported(root, id))
    {
        game["ranked"] = json!("reported");
    }
}

#[derive(Clone, Copy)]
pub(super) enum Mode<'a> {
    Open,
    Rebuild,
    Check,
    Local { imported: bool },
    Ranked { reported: bool, attempt: &'a str },
}

fn run_sidecar(input: &Path, output: &Path, mode: Mode<'_>) -> Result<std::process::ExitStatus> {
    let exe = std::env::current_exe()
        .map_err(failed)?
        .with_file_name("civup-analysis.exe");
    let mut command = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{
            BELOW_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW,
        };
        let mut flags = CREATE_NO_WINDOW;
        if matches!(mode, Mode::Rebuild | Mode::Check) {
            flags |= BELOW_NORMAL_PRIORITY_CLASS;
        }
        command.creation_flags(flags);
    }
    command
        .current_dir(
            output
                .parent()
                .ok_or_else(|| Failure::new("bundle_failed"))?,
        )
        .arg(input)
        .arg(output);
    match mode {
        Mode::Check => {
            command.arg("check");
        }
        Mode::Ranked { reported, attempt } => {
            command
                .arg("ranked")
                .arg(if reported { "--reported" } else { "--active" })
                .arg(attempt);
        }
        Mode::Open | Mode::Rebuild | Mode::Local { .. } => {
            let running = super::capture_options::running().unwrap_or(true);
            command
                .arg(if matches!(mode, Mode::Open) {
                    "open"
                } else {
                    "local"
                })
                .arg(if running {
                    "--civ-running"
                } else {
                    "--civ-stopped"
                });
            if matches!(mode, Mode::Local { imported: true }) {
                command.arg("--keep-opening");
            }
        }
    }
    if !matches!(mode, Mode::Rebuild) {
        return command.status().map_err(failed);
    }
    if super::capture_options::running() != Some(false) {
        return Err(Failure::new("cancelled"));
    }
    let mut child = command.spawn().map_err(failed)?;
    loop {
        if let Some(status) = child.try_wait().map_err(failed)? {
            return Ok(status);
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
        if super::capture_options::running() != Some(false) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Failure::new("cancelled"));
        }
    }
}

// Check the merged report against its own captures and players before replacing the cache.
fn write_checked(temp: &Path, game: &Value) -> Result<()> {
    super::model::persist(temp, game)?;
    if !run_sidecar(temp, temp, Mode::Check)?.success() {
        return Err(Failure::new("bundle_incomplete"));
    }
    Ok(())
}

pub(super) fn zip_options(meta: &fs::Metadata) -> Result<zip::write::FullFileOptions<'static>> {
    zip_options_at(
        meta.modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|time| u32::try_from(time.as_secs()).ok()),
    )
}

/// ZIP entry options for a file written at this Unix time.
pub(super) fn zip_options_at(
    modified: Option<u32>,
) -> Result<zip::write::FullFileOptions<'static>> {
    let mut options =
        zip::write::FullFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    if let Some(seconds) = modified {
        // Info-ZIP extended timestamp: the original modification time in UTC.
        let mut field = [1u8; 5];
        field[1..].copy_from_slice(&seconds.to_le_bytes());
        options
            .add_extra_data(0x5455, Box::new(field), false)
            .map_err(failed)?;
    }
    Ok(options)
}

pub(super) fn pack_folder(root: &Path, output: &Path, logs: bool) -> Result<()> {
    let mut zip = zip::ZipWriter::new(File::create(output).map_err(failed)?);
    let mut left = 511 * 1024 * 1024u64;
    let mut log_paths = Vec::new();
    let mut pending = vec![root.to_owned()];
    let mut count = 0;
    let mut saves = 0;
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir).map_err(failed)? {
            count += 1;
            if count > 8192 {
                return Err(Failure::new("upload_limit"));
            }
            let path = entry.map_err(failed)?.path();
            let meta = path.symlink_metadata().map_err(failed)?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    continue;
                }
            }
            if meta.is_dir() {
                pending.push(path);
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let ext = path.extension().unwrap_or_default();
            let name = path
                .strip_prefix(root)
                .map_err(failed)?
                .to_string_lossy()
                .replace('\\', "/");
            if !ext.eq_ignore_ascii_case("Civ6Save") {
                if logs
                    && report_log(&name).is_some()
                    && meta.len() <= super::civ_logs::MAX_LOG_BYTES
                {
                    log_paths.push(name);
                }
                continue;
            }
            saves += 1;
            zip.start_file(name, zip_options(&meta)?).map_err(failed)?;
            let n = io::copy(
                &mut File::open(path).map_err(failed)?.take(left + 1),
                &mut zip,
            )
            .map_err(failed)?;
            left = left
                .checked_sub(n)
                .ok_or_else(|| Failure::new("upload_limit"))?;
        }
    }
    if saves == 0 {
        return Err(Failure::new("recording_missing"));
    }
    append_logs(
        &mut zip,
        log_paths,
        left,
        saves,
        |name| fs::read(root.join(name)).ok(),
        || false,
    )?;
    zip.finish().map_err(failed)?;
    Ok(())
}

pub(super) fn analyze_ranked(
    input: &Path,
    root: &Path,
    id: &str,
    context: &CaptureContext,
) -> Result<Vec<u8>> {
    let attempt = context
        .attempt_id
        .as_deref()
        .ok_or_else(|| Failure::new("association_required"))?;
    let reported = context.phase.as_deref() == Some("reported");
    analyze(input, root, id, Mode::Ranked { reported, attempt }).map(|(_, bytes)| bytes)
}

/// The last turn in a stored analysis.
pub(super) fn last_turn(root: &Path, id: &str) -> Option<i64> {
    let path = directory(root).join(format!("{id}.json"));
    let game = super::model::load::<Value>(&path, 64 * 1024 * 1024)?;
    game["report"]["coverage"]["turns"]
        .as_array()?
        .last()?
        .as_i64()
}

/// The ids of a game's analysis files when one input held several games.
pub(super) fn part_id(id: &str, part: usize) -> String {
    match part {
        0 => id.to_owned(),
        _ => format!("{:x}", Sha256::digest(format!("{id}:{part}"))),
    }
}

pub(super) fn store_analysis(output: &Path, dir: &Path, id: &str) -> Result<()> {
    if !output.is_file() || output.metadata().map_err(failed)?.len() > 64 * 1024 * 1024 {
        return Err(Failure::new("bundle_incomplete"));
    }
    let opening = output.with_added_extension("opening");
    if opening.is_file() {
        fs::rename(opening, dir.join(format!("{id}.opening"))).map_err(failed)?;
    }
    fs::rename(output, dir.join(format!("{id}.json"))).map_err(failed)
}

struct Outputs {
    temp: tempfile::TempDir,
    files: Vec<PathBuf>,
    succeeded: bool,
}

/// Runs the analyzer. Its files stay in the returned folder until they are stored.
fn run(input: &Path, root: &Path, mode: Mode<'_>) -> Result<Outputs> {
    let dir = directory(root);
    fs::create_dir_all(&dir).map_err(failed)?;
    let temp = tempfile::tempdir_in(&dir).map_err(failed)?;
    let output = temp.path().join("game.json");
    let ranked = matches!(mode, Mode::Ranked { .. });
    let succeeded = run_sidecar(input, &output, mode)?.success();
    if !succeeded && !ranked {
        return Err(Failure::new("bundle_incomplete"));
    }
    let mut files = vec![output];
    for i in 1..512 {
        let extra = temp.path().join(format!("game.json.{i}"));
        if !extra.exists() {
            break;
        }
        files.push(extra);
    }
    Ok(Outputs {
        temp,
        files,
        succeeded,
    })
}

/// The analyses of added files, for the caller to choose from before any is stored.
pub(super) fn outputs(
    input: &Path,
    root: &Path,
    mode: Mode<'_>,
) -> Result<(tempfile::TempDir, Vec<PathBuf>)> {
    let _guard = ANALYZER.lock().map_err(failed)?;
    let outputs = run(input, root, mode)?;
    Ok((outputs.temp, outputs.files))
}

/// Stores what the analyzer makes of the input and returns the ids.
fn analyze(input: &Path, root: &Path, id: &str, mode: Mode<'_>) -> Result<(Vec<String>, Vec<u8>)> {
    let _guard = ANALYZER.lock().map_err(failed)?;
    if !valid(id) {
        return Err(Failure::new("recording_missing"));
    }
    if matches!(mode, Mode::Local { imported: false })
        && super::games::stored_facts(root, id).is_ok()
    {
        return Ok((vec![id.to_owned()], vec![]));
    }
    let ranked = matches!(mode, Mode::Ranked { .. });
    let outputs = run(input, root, mode)?;
    let mut ids = Vec::new();
    for (i, output) in outputs.files.iter().enumerate().rev() {
        let id = part_id(id, i);
        store_analysis(output, &directory(root), &id)?;
        ids.push(id);
    }
    if !outputs.succeeded {
        return Err(Failure::new("bundle_incomplete"));
    }
    if !ranked {
        return Ok((ids, vec![]));
    }
    let mut bytes = Vec::new();
    File::open(outputs.temp.path().join("game.json.gz"))
        .map_err(failed)?
        .take(12 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(failed)?;
    if bytes.len() > 12 * 1024 * 1024 || !bytes.starts_with(&[31, 139]) {
        return Err(Failure::new("upload_limit"));
    }
    Ok((ids, bytes))
}
fn game_logs<'a>(
    store: &civup_native::CaptureStore,
    root: &Path,
    mut hashes: impl Iterator<Item = &'a str>,
) -> Option<PathBuf> {
    let game = store.game_of(hashes.next()?).ok()??;
    hashes
        .all(|hash| store.game_of(hash).ok() == Some(Some(game)))
        .then(|| root.join("logs").join(game.to_string()))
}

const REPORT_LOGS: [&str; 5] = [
    "Player_Stats.csv",
    "CombatLog.csv",
    "AI_MayhemTracker.csv",
    "DiplomacyDeals.log",
    "City_BuildQueue.csv",
];

fn report_log(path: &str) -> Option<&'static str> {
    let name = path.rsplit('/').next()?;
    REPORT_LOGS
        .into_iter()
        .find(|log| name.eq_ignore_ascii_case(log))
}

fn log_order(path: &str) -> (u8, u32) {
    // Capture rotates older files into numbered folders. Imports can have later runs by turn.
    let folder = path.rsplit('/').nth(1).unwrap_or_default();
    if let Ok(n) = folder.parse() {
        return (0, n);
    }
    if let Some(turn) = folder
        .strip_prefix("logs from turn ")
        .and_then(|s| s.parse().ok())
    {
        return (2, turn);
    }
    (1, 0)
}

fn append_logs(
    zip: &mut zip::ZipWriter<File>,
    mut paths: Vec<String>,
    mut left: u64,
    mut entries: usize,
    read: impl Fn(&str) -> Option<Vec<u8>>,
    stop: impl Fn() -> bool,
) -> Result<bool> {
    let mut totals = HashMap::new();
    paths.sort_by_key(|name| log_order(name));
    for path in paths {
        let Some(name) = report_log(&path) else {
            continue;
        };
        if stop() {
            return Err(Failure::new("cancelled"));
        }
        if entries >= 4096 || left == 0 {
            break;
        }
        let Some(bytes) = read(&path) else { continue };
        let size = bytes.len() as u64;
        let total = totals.get(name).copied().unwrap_or(0) + size;
        if size == 0 || size > left || total > super::civ_logs::MAX_LOG_BYTES {
            continue;
        }
        let entry = if path.len() > 96 {
            format!("logs/entry-{entries}/{name}")
        } else {
            format!("logs/{path}")
        };
        zip.start_file(entry, zip_options_at(None)?)
            .map_err(failed)?;
        zip.write_all(&bytes).map_err(failed)?;
        totals.insert(name, total);
        left -= size;
        entries += 1;
    }
    Ok(!totals.is_empty())
}

pub(super) fn pack_until(
    path: &Path,
    files: Vec<File>,
    logs: Option<&Path>,
    stop: impl Fn() -> bool,
) -> Result<bool> {
    let sizes = files
        .iter()
        .map(|file| file.metadata().map(|meta| meta.len()))
        .collect::<io::Result<Vec<_>>>()
        .map_err(failed)?;
    let saves: Vec<_> = files.iter().zip(sizes).collect();
    // The analyzer's limit, less what the ZIP adds around the saves.
    let limit = 511 * 1024 * 1024;
    let picked = super::upload::thin(&saves, 512, limit)?;
    let left = limit - picked.iter().map(|&i| saves[i].1).sum::<u64>();
    let mut zip = zip::ZipWriter::new(File::create(path).map_err(failed)?);
    for (i, file) in files.into_iter().enumerate() {
        if stop() {
            return Err(Failure::new("cancelled"));
        }
        if !picked.contains(&i) {
            continue;
        }
        zip.start_file(
            format!("{i}.Civ6Save"),
            zip_options(&file.metadata().map_err(failed)?)?,
        )
        .map_err(failed)?;
        io::copy(&mut &file, &mut zip).map_err(failed)?;
    }
    let mut included = false;
    if let Some(dir) = logs {
        included = append_logs(
            &mut zip,
            civup_native::log_names(dir).unwrap_or_default(),
            left,
            picked.len(),
            |name| civup_native::read_log(&dir.join(name)).ok(),
            stop,
        )?;
    }
    zip.finish().map_err(failed)?;
    Ok(included)
}
pub(super) fn local(
    root: &Path,
    id: &str,
    files: Vec<File>,
    logs: Option<&Path>,
) -> Result<Vec<String>> {
    let temp = tempfile::tempdir().map_err(failed)?;
    let path = temp.path().join("local.zip");
    pack_until(&path, files, logs, || false)?;
    analyze(&path, root, id, Mode::Local { imported: false }).map(|(ids, _)| ids)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queued_local_analysis_reuses_a_report_that_arrived_while_waiting() {
        let t = tempfile::tempdir().unwrap();
        let id = "e".repeat(64);
        fs::create_dir_all(directory(t.path())).unwrap();
        let path = directory(t.path()).join(format!("{id}.json"));
        fs::write(&path, br#"{"report":{"players":[]}}"#).unwrap();
        let (ids, _) = analyze(
            &t.path().join("not-needed.zip"),
            t.path(),
            &id,
            Mode::Local { imported: false },
        )
        .unwrap();
        assert_eq!(ids, vec![id]);
    }
    #[test]
    fn one_servers_answer_leaves_the_saves_others_asked_for() {
        let temp = tempfile::tempdir().unwrap();
        let hash = |c: &str| c.repeat(64);
        let requests = json!([{"attemptId":"attempt-a","turn":1}]);
        // Written before each server had its own list.
        remember_wanted(temp.path(), "", &requests, vec![hash("a")]).unwrap();
        remember_wanted(temp.path(), "live", &requests, vec![hash("b")]).unwrap();
        remember_wanted(temp.path(), "test", &json!([]), vec![]).unwrap();
        let mut kept = wanted(temp.path()).unwrap();
        kept.sort();
        assert_eq!(kept, [hash("a"), hash("b")]);
        fs::write(wanted_file(temp.path(), "test"), "{").unwrap();
        assert_eq!(wanted(temp.path()), None);
    }
    #[test]
    fn a_failed_game_waits_longer_each_time_and_leaves_older_ones_their_turn() {
        let group = |id: &str, at| vec![(id.to_string(), at)];
        let groups = vec![group("older", 1), group("newest", 2)];
        let failed = FailedGames::default();
        let next = |groups: &[Saves], now| {
            next_game(groups.to_vec(), &failed.lock().unwrap(), now, |_, _| true)
        };
        assert_eq!(next(&groups, 0), Some(group("newest", 2)));
        failed_again(&failed, "newest".into(), 0);
        assert_eq!(next(&groups, 0), Some(group("older", 1)));
        // A game that never failed goes first, even once the newer one may be tried again.
        assert_eq!(next(&groups, FIRST_RETRY), Some(group("older", 1)));
        assert_eq!(next(&groups[1..], FIRST_RETRY - 1), None);
        assert_eq!(next(&groups[1..], FIRST_RETRY), Some(group("newest", 2)));
        failed_again(&failed, "newest".into(), FIRST_RETRY);
        assert_eq!(next(&groups[1..], 3 * FIRST_RETRY - 1), None);
        assert_eq!(
            next(&groups[1..], 3 * FIRST_RETRY),
            Some(group("newest", 2))
        );
        let mut grown = group("newest", 2);
        grown.push(("later".into(), 3));
        assert_eq!(next(std::slice::from_ref(&grown), 0), Some(grown));
    }
    #[test]
    fn chosen_folder_keeps_nested_saves_and_logs_only() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("game");
        fs::create_dir_all(root.join("saves")).unwrap();
        fs::write(root.join("saves/turn.Civ6Save"), "save").unwrap();
        fs::write(root.join("Player_Stats.csv"), "stats").unwrap();
        fs::write(root.join("private.txt"), "unrelated").unwrap();
        let output = temp.path().join("game.zip");
        pack_folder(&root, &output, true).unwrap();
        let mut archive = zip::ZipArchive::new(File::open(output).unwrap()).unwrap();
        assert_eq!(archive.len(), 2);
        let modified = root
            .join("saves/turn.Civ6Save")
            .metadata()
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as u32;
        let mut expected = vec![0x55, 0x54, 5, 0, 1];
        expected.extend(modified.to_le_bytes());
        assert_eq!(
            archive.by_name("saves/turn.Civ6Save").unwrap().extra_data(),
            Some(expected.as_slice())
        );
        assert!(archive.by_name("logs/Player_Stats.csv").is_ok());
    }

    fn cached(at: u64) -> Value {
        json!({
            "newestSaveAt": at,
            "report": {
                "captures": [{"turn":1,"turnBasis":"save-metadata","sha256":"a".repeat(64)}],
                "coverage":{"turns":[1,2],"failed":[]}
            }
        })
    }

    #[test]
    fn local_zip_uses_only_the_common_games_logs_in_restart_order() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut store =
            civup_native::CaptureStore::open(root.to_owned(), Default::default()).unwrap();
        let mut add = |name: &str, at| {
            let hash = store.import_save(name.as_bytes(), at).unwrap();
            let game = store
                .import_game(name, at, &[(hash.clone(), Default::default())])
                .unwrap();
            let path = root.join(format!("logs/{game}/Player_Stats.csv"));
            civup_native::write_log(&path, name.as_bytes()).unwrap();
            hash
        };
        let one = add("current", 1);
        let other = add("unrelated", 2);
        let dir = game_logs(&store, root, [one.as_str()].into_iter()).unwrap();
        for (folder, text) in [
            ("10", "second"),
            ("2", "first"),
            ("logs from turn 45", "later"),
        ] {
            civup_native::write_log(&dir.join(folder).join("Player_Stats.csv"), text.as_bytes())
                .unwrap();
        }
        civup_native::write_log(&dir.join("DiplomacyDeals.log"), b"deal").unwrap();
        civup_native::write_log(&dir.join("private.log"), b"private").unwrap();
        fs::write(dir.join("CombatLog.csv.zst"), b"broken").unwrap();
        let path = root.join("local.zip");
        let pack = |hashes: &[&str]| {
            let files = hashes
                .iter()
                .map(|hash| {
                    store
                        .open_export(hash)
                        .unwrap()
                        .file()
                        .unwrap()
                        .try_clone()
                        .unwrap()
                })
                .collect();
            let logs = game_logs(&store, root, hashes.iter().copied());
            pack_until(&path, files, logs.as_deref(), || false).unwrap();
            let mut archive = zip::ZipArchive::new(File::open(&path).unwrap()).unwrap();
            (0..archive.len())
                .map(|i| io::read_to_string(archive.by_index(i).unwrap()).unwrap())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            pack(&[&one]),
            ["current", "first", "second", "deal", "current", "later"]
        );
        assert_eq!(pack(&[&one, &other]), ["current", "unrelated"]);
        assert!(game_logs(&store, root, [one.as_str(), "unknown"].into_iter()).is_none());
    }
    #[test]
    fn a_game_of_too_many_saves_is_thinned_from_the_first_to_the_last() {
        let temp = tempfile::tempdir().unwrap();
        let files: Vec<_> = (0..600)
            .map(|i| {
                let path = temp.path().join(i.to_string());
                fs::write(&path, "x").unwrap();
                File::open(path).unwrap()
            })
            .collect();
        let zip = temp.path().join("local.zip");
        pack_until(&zip, files, None, || false).unwrap();
        let mut zip = zip::ZipArchive::new(File::open(zip).unwrap()).unwrap();
        assert_eq!(zip.len(), 512);
        assert!(zip.by_name("0.Civ6Save").is_ok() && zip.by_name("599.Civ6Save").is_ok());
    }

    #[test]
    fn a_requested_save_is_found_after_its_upload_is_gone() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory(temp.path())).unwrap();
        let game = json!({"rankedAttempt":"attempt-a","report":{"captures":[
            {"turn":40,"sha256":"a".repeat(64)},{"turn":41,"sha256":"b".repeat(64)}
        ]}});
        fs::write(
            directory(temp.path()).join("game.json"),
            serde_json::to_vec(&game).unwrap(),
        )
        .unwrap();
        let find = |attempt: &str, turn: u64| {
            requested_save(
                temp.path(),
                &json!({"attemptId":attempt,"turn":turn}),
                vec![],
            )
        };
        assert_eq!(find("attempt-a", 41), Some("b".repeat(64)));
        assert_eq!(find("attempt-a", 42), None);
        assert_eq!(find("attempt-b", 41), None);
        // What was uploaded answers a request without any analysis of it.
        let request = json!({"attemptId":"attempt-b","turn":41});
        let uploaded = vec!["c".repeat(64)];
        assert_eq!(
            requested_save(temp.path(), &request, uploaded),
            Some("c".repeat(64))
        );
        assert_eq!(wanted(temp.path()), Some(vec![]));
        let requests =
            json!([{"attemptId":"attempt-a","turn":40},{"attemptId":"attempt-a","turn":42}]);
        remember_wanted(temp.path(), "", &requests, vec![]).unwrap();
        let asked = Some(vec!["a".repeat(64)]);
        assert_eq!(wanted(temp.path()), asked);
        // An analysis that can't be read may be the one that names a wanted save.
        fs::write(directory(temp.path()).join("game.json"), "{").unwrap();
        remember_wanted(temp.path(), "", &requests, vec![]).unwrap();
        assert_eq!(wanted(temp.path()), asked);
        remember_wanted(temp.path(), "", &json!([]), vec![]).unwrap();
        assert_eq!(wanted(temp.path()), Some(vec![]));
        // An unreadable list says nothing about what is wanted, and is left alone.
        fs::write(wanted_file(temp.path(), ""), "{").unwrap();
        remember_wanted(temp.path(), "", &requests, vec![]).unwrap();
        assert_eq!(wanted(temp.path()), None);
    }

    #[test]
    fn opening_a_recording_rechecks_civ_after_analysis() {
        let now = 1_800_000_000_000;
        let mut game = cached(now);
        game["report"]["starts"] = json!([{"seat":0}]);
        game["report"]["spawns"] = json!([{"slot":0}]);
        filter_starts(&mut game, None, Some(false), now);
        assert!(game["report"]["starts"].is_array());
        assert!(game["report"]["spawns"].is_array());
        filter_starts(&mut game, None, None, now);
        assert!(game["report"].get("starts").is_none());
        assert!(game["report"].get("spawns").is_none());
    }

    #[test]
    fn practice_cache_rechecks_age_and_process_on_each_open() {
        let now = 1_800_000_000_000;
        let id = "b".repeat(64);
        for running in [Some(true), None] {
            for time in [
                Value::Null,
                json!(0),
                json!(now + 1),
                json!(now - 86_400_000),
            ] {
                let mut game = cached(now);
                game["newestSaveAt"] = time;
                game["report"]["starts"] = json!([{"seat":0}]);
                assert!(cache_opening(&mut game, &id, running, now).is_none());
                assert!(game["report"].get("starts").is_none());
            }
            assert!(cache_opening(&mut cached(now - 86_400_001), &id, running, now).is_some());
        }
        let mut game = cached(now);
        let hash = cache_opening(&mut game, &id, Some(false), now).unwrap();
        let mut fresh = json!({"report":{"source":{"sha256":id},"starts":[{"seat":0}]}});
        assert!(merge_starts(&mut game, &fresh).is_err());
        fresh["report"]["source"]["sha256"] = json!(hash);
        fresh["report"]["spawns"] = json!([{"slot":0}]);
        merge_starts(&mut game, &fresh).unwrap();
        assert_eq!(game["report"]["spawns"], fresh["report"]["spawns"]);
        assert!(cache_opening(&mut game, &id, Some(false), now).is_none());
        assert_eq!(game["report"]["starts"], fresh["report"]["starts"]);
        assert_eq!(game["report"]["coverage"]["turns"], json!([1, 2]));
        assert!(cache_opening(&mut game, &id, Some(true), now).is_none());
        assert!(game["report"].get("starts").is_none());
    }

    #[test]
    fn legacy_and_ranked_caches_never_infer_completion_from_civ_exiting() {
        let mut game = cached(0);
        game.as_object_mut().unwrap().remove("newestSaveAt");
        let id = "a".repeat(64);
        assert!(cache_opening(&mut game, &id, Some(false), 0).is_some());
        assert!(cache_opening(&mut game, &"b".repeat(64), Some(false), 0).is_none());
        game["ranked"] = json!("active");
        game["report"]["starts"] = json!([{"seat":0}]);
        assert!(cache_opening(&mut game, &id, Some(false), 0).is_none());
        assert!(game["report"].get("starts").is_none());
        game["ranked"] = json!("reported");
        game["report"]["starts"] = json!([{"seat":0}]);
        assert!(cache_opening(&mut game, &id, Some(true), 0).is_none());
        assert!(game["report"]["starts"].is_array());
    }

    #[test]
    fn ranked_cache_requires_the_matching_result_or_more_than_a_day() {
        let temp = tempfile::tempdir().unwrap();
        let now = 1_800_000_000_000;
        let id = "c".repeat(64);
        let mut stored = cached(now);
        stored["ranked"] = json!("active");
        stored["rankedAttempt"] = json!("attempt-a");
        stored["report"]["starts"] = json!([{"seat":0}]);
        stored["report"]["spawns"] = json!([{"slot":0}]);
        remember_reported(temp.path(), "attempt-b");
        for at in [
            Value::Null,
            json!(now + 1),
            json!(now),
            json!(now - 86_400_000),
        ] {
            let mut view = stored.clone();
            view["newestSaveAt"] = at;
            update_ranked_phase(temp.path(), &mut view);
            assert!(cache_opening(&mut view, &id, Some(false), now).is_none());
            assert!(view["report"].get("starts").is_none());
            assert!(view["report"].get("spawns").is_none());
        }
        let mut old = stored.clone();
        old["newestSaveAt"] = json!(now - 86_400_001);
        assert!(cache_opening(&mut old, &id, Some(true), now).is_none());
        assert_eq!(old["report"]["starts"], stored["report"]["starts"]);
        remember_reported(temp.path(), "attempt-a");
        update_ranked_phase(temp.path(), &mut stored);
        assert_eq!(stored["ranked"], "reported");
        assert!(cache_opening(&mut stored, &id, Some(true), now).is_none());
        assert!(stored["report"]["starts"].is_array());
        assert!(list(temp.path()).is_empty());
    }

    #[tokio::test]
    async fn opening_a_linked_save_with_civ_closed_waits_for_the_result() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        let archive = temp.path().join("archive");
        let actor = super::super::actor::Actor::start(
            archive.clone(),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        let folder = source.clone();
        let now = now_ms();
        actor.call(move |r| {
            r.preferences(true, true, 30, Some(folder))?;
            let context: CaptureContext = serde_json::from_value(json!({
                "schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a",
                "sessionId":"session-a","matchId":"match-a","attemptId":"attempt-a","revision":1,
                "sessionVersion":3,"settingsRevision":2,"expiresAt":now+120000,"phase":"active","publication":"public-after-match"
            })).unwrap();
            r.associate(context, 0, 1)?;
            for _ in 0..4 {
                r.store()?.scan_step(now, civup_native::Budget::default())?;
            }
            Ok(())
        }).await.unwrap();
        fs::write(source.join("match.Civ6Save"), [1; 1024]).unwrap();
        let hash = actor
            .call(move |r| {
                for step in 1..30 {
                    r.store()?
                        .scan_step(now + step * 1000, civup_native::Budget::default())?;
                }
                Ok(r.store()?.list("", 1)?[0].sha256.clone())
            })
            .await
            .unwrap();
        let mut game = cached(now);
        game["report"]["starts"] = json!([{"seat":0}]);
        filter_local_recording(&actor, &mut game, None, || Some(false)).await;
        assert!(game["report"]["starts"].is_array());
        game["report"]["captures"][0]["sha256"] = json!(hash);
        for id in [None, Some(hash.as_str())] {
            let mut view = game.clone();
            filter_local_recording(&actor, &mut view, id, || Some(false)).await;
            assert!(view["report"].get("starts").is_none());
        }
        actor
            .call(|r| {
                let mut context = r.remembered_context.clone().unwrap();
                context.phase = Some("reported".into());
                r.associate(context, 0, 1)
            })
            .await
            .unwrap();
        assert!(reported(&archive, "attempt-a"));
        filter_local_recording(&actor, &mut game, None, || Some(false)).await;
        assert!(game["report"]["starts"].is_array());
        actor.join();
    }

    #[test]
    fn refresh_requires_a_readable_opening_and_keeps_each_import_separate() {
        let temp = tempfile::tempdir().unwrap();
        let out = temp.path().join("game.json.1");
        let id = "c".repeat(64);
        let mut game = cached(now_ms());
        fs::write(&out, game.to_string()).unwrap();
        fs::write(out.with_added_extension("opening"), b"opening").unwrap();
        store_analysis(&out, temp.path(), &id).unwrap();
        assert_eq!(
            fs::read(temp.path().join(format!("{id}.opening"))).unwrap(),
            b"opening"
        );
        assert!(temp.path().join(format!("{id}.json")).is_file());
        game["report"]["coverage"]["failed"] = json!([{"turn":null}]);
        assert!(opening_hash(&game).is_none());
        game["report"]["coverage"]["failed"] = json!([]);
        game["report"]["captures"][0]["turn"] = json!(3);
        game["report"]["coverage"]["turns"] = json!([3]);
        assert!(opening_hash(&game).is_none());
    }
}

/// When an analysis file was written, as `list` gives it.
pub(super) fn stamp(path: &Path) -> Option<u64> {
    let modified = path.metadata().ok()?.modified().ok()?;
    let time = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(time.as_millis() as u64)
}

pub(super) fn list(root: &Path) -> Vec<Value> {
    let mut rows = vec![];
    if let Ok(entries) = fs::read_dir(directory(root)) {
        for e in entries.flatten() {
            let path = e.path();
            let Some(id) = path
                .file_stem()
                .and_then(|v| v.to_str())
                .filter(|v| valid(v))
            else {
                continue;
            };
            if path.extension().is_none_or(|v| v != "json") {
                continue;
            }
            let Some(at) = stamp(&path) else {
                continue;
            };
            rows.push(json!({"id":id,"at":at}));
        }
    }
    rows.sort_by_key(|r| std::cmp::Reverse(r["at"].as_u64()));
    rows
}
type Saves = Vec<(String, u64)>;
const FIRST_RETRY: u64 = 60_000;
const LAST_RETRY: u64 = 60 * 60_000;
/// Games that could not be analysed, by their newest save: when to try again and the wait used.
type FailedGames = Arc<Mutex<HashMap<String, (u64, u64)>>>;

fn failed_again(games: &FailedGames, id: String, now: u64) {
    let Ok(mut games) = games.lock() else {
        return;
    };
    let wait = games
        .get(&id)
        .map_or(FIRST_RETRY, |(_, wait)| (wait * 2).min(LAST_RETRY));
    games.insert(id, (now + wait, wait));
}

/// The game to analyse among those that are over: one that never failed, newest first, then one
/// whose wait has passed.
fn next_game(
    groups: Vec<Saves>,
    failed: &HashMap<String, (u64, u64)>,
    now: u64,
    over: impl Fn(&str, u64) -> bool,
) -> Option<Saves> {
    let failure = |group: &Saves| group.last().and_then(|(id, _)| failed.get(id));
    groups
        .into_iter()
        .rev()
        .filter(|group| {
            group.last().is_some_and(|(id, latest)| over(id, *latest))
                && failure(group).is_none_or(|(after, _)| now >= *after)
        })
        .min_by_key(|group| failure(group).is_some())
}

/// Games being analysed or that failed, by their newest save.
#[derive(Clone, Default)]
pub(super) struct Analysing {
    running: Arc<Mutex<HashSet<String>>>,
    failed: FailedGames,
}
/// Marks a game as being analysed for as long as it is held.
pub(super) struct Running(Analysing, String);
impl Drop for Running {
    fn drop(&mut self) {
        if let Ok(mut running) = self.0.running.lock() {
            running.remove(&self.1);
        }
    }
}
impl Running {
    pub fn analysing(&self) -> &Analysing {
        &self.0
    }
}
impl Analysing {
    pub fn start(&self, newest: &str) -> Running {
        if let Ok(mut running) = self.running.lock() {
            running.insert(newest.to_owned());
        }
        Running(self.clone(), newest.to_owned())
    }
    pub fn is_running(&self, newest: &str) -> bool {
        self.running.lock().is_ok_and(|v| v.contains(newest))
    }
    pub fn failed(&self, newest: &str, now: u64) {
        failed_again(&self.failed, newest.to_owned(), now);
    }
    pub fn succeeded(&self, newest: &str) {
        if let Ok(mut failed) = self.failed.lock() {
            failed.remove(newest);
        }
    }
    /// Those running and those that failed.
    pub fn keys(&self) -> (BTreeSet<String>, BTreeSet<String>) {
        let running = self.running.lock().map(|v| v.iter().cloned().collect());
        let failed = self.failed.lock().map(|v| v.keys().cloned().collect());
        (running.unwrap_or_default(), failed.unwrap_or_default())
    }
}

#[derive(Default)]
pub(super) struct Practice {
    rebuild: rebuild::Queue,
    busy: Arc<AtomicBool>,
    pub analysing: Analysing,
    last_exit: u64,
    retry: u64,
}
impl Practice {
    pub fn tick(
        &mut self,
        app: &tauri::AppHandle,
        store: &civup_native::CaptureStore,
        root: &Path,
        exited: bool,
        now: u64,
    ) -> Result<()> {
        if exited {
            self.last_exit = now
        }
        if self.busy.load(Ordering::Acquire)
            || now < self.retry
            || store.status()?.pending_copies != 0
        {
            return Ok(());
        }
        let mut rows = store.recent_unlinked_saves(0, now)?;
        rows.reverse();
        let mut groups: Vec<Vec<(String, u64)>> = vec![];
        for (hash, time) in rows {
            if groups.last().and_then(|g| g.last()).is_none_or(|r| {
                time.saturating_sub(r.1) > 1200000
                    || (r.1 <= self.last_exit && time > self.last_exit)
            }) {
                groups.push(vec![])
            }
            groups.last_mut().unwrap().push((hash, time));
        }
        let last_exit = self.last_exit;
        let over = |id: &str, latest: u64| {
            (latest <= last_exit || now.saturating_sub(latest) >= 1200000)
                && !directory(root).join(format!("{id}.json")).is_file()
                && !self.analysing.is_running(id)
        };
        let next = next_game(
            groups,
            &*self.analysing.failed.lock().map_err(failed)?,
            now,
            over,
        );
        let Some(group) = next else {
            return Ok(());
        };
        let Some((id, _)) = group.last() else {
            return Ok(());
        };
        let id = id.clone();
        let logs = game_logs(store, root, group.iter().map(|(hash, _)| hash.as_str()));
        self.retry = now + 60000;
        // The leases keep retention off these saves until the analysis is done.
        let leases = group
            .iter()
            .map(|(hash, _)| store.open_export(hash).map_err(Failure::from))
            .collect::<Result<Vec<_>>>();
        let leases = match leases {
            Ok(leases) => leases,
            Err(error) => {
                self.analysing.failed(&id, now);
                return Err(error);
            }
        };
        let root = root.to_owned();
        let app = app.clone();
        self.busy.store(true, Ordering::Release);
        let busy = self.busy.clone();
        let analysing = self.analysing.clone();
        let running = analysing.start(&id);
        tauri::async_runtime::spawn_blocking(move || {
            // Opened here, since a packed save takes a moment to rebuild.
            let files = leases
                .iter()
                .map(|lease| lease.file()?.try_clone().map_err(failed))
                .collect::<Result<Vec<_>>>();
            match files.and_then(|files| local(&root, &id, files, logs.as_deref())) {
                Ok(_) => analysing.succeeded(&id),
                Err(e) => {
                    eprintln!("[companion:analysis] {e:?}");
                    analysing.failed(&id, now_ms());
                }
            }
            drop(running);
            busy.store(false, Ordering::Release);
            let _ = app.emit("companion-changed", json!({}));
        });
        Ok(())
    }
}
async fn filter_local_recording(
    actor: &super::actor::Actor,
    game: &mut Value,
    id: Option<&str>,
    running: fn() -> Option<bool>,
) {
    if game.get("ranked").is_some()
        || (game["report"].get("starts").is_none() && game["report"].get("spawns").is_none())
    {
        return;
    }
    let hashes: Vec<_> = game["report"]["captures"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["sha256"].as_str().map(str::to_owned))
        .collect();
    let unreported = actor
        .call(move |r| {
            let attempts = r.store()?.linked_attempts(&hashes)?;
            Ok(attempts.iter().any(|attempt| !reported(&r.root, attempt)))
        })
        .await
        .unwrap_or(true);
    // A linked save can be opened as a file, or re-imported into a practice cache.
    filter_starts(
        game,
        id,
        if unreported { None } else { running() },
        now_ms(),
    );
}

fn filter_starts(game: &mut Value, id: Option<&str>, running: Option<bool>, now: u64) -> bool {
    if id.is_some() && game["ranked"] == "reported" {
        return true;
    }
    // Older ranked IDs hash the whole ZIP. Only upgrade identifiable practice caches.
    let local = game.get("ranked").is_none()
        && (game.get("newestSaveAt").is_some()
            || id.is_some_and(|id| {
                game["report"]["captures"]
                    .as_array()
                    .is_some_and(|rows| rows.iter().any(|row| row["sha256"] == id))
            }));
    const START_OF_2016_MS: u64 = 1_451_606_400_000;
    let old = game["newestSaveAt"]
        .as_u64()
        .is_some_and(|at| at >= START_OF_2016_MS && now.saturating_sub(at) > 24 * 60 * 60 * 1000);
    if old || (local && running == Some(false)) {
        return true;
    }
    if let Some(report) = game["report"].as_object_mut() {
        report.remove("starts");
        report.remove("spawns");
    }
    false
}

fn cache_opening(game: &mut Value, id: &str, running: Option<bool>, now: u64) -> Option<String> {
    if !filter_starts(game, Some(id), running, now) || game.get("ranked").is_some() {
        return None;
    }
    opening_hash(game).map(str::to_owned)
}

fn opening_hash(game: &Value) -> Option<&str> {
    let report = &game["report"];
    let first = &report["captures"][0];
    if report.get("spawns").is_some()
        || report.get("starts").is_some()
        || first["turnBasis"] != "save-metadata"
        || !first["duplicateOf"].is_null()
        || !matches!(first["turn"].as_u64(), Some(1 | 2))
        || first["turn"] != report["coverage"]["turns"][0]
        || report["coverage"]["failed"]
            .as_array()?
            .iter()
            .any(|failure| failure["turn"].as_u64() <= first["turn"].as_u64())
    {
        return None;
    }
    first["sha256"].as_str().filter(|hash| valid(hash))
}

fn refresh_starts(path: &Path, game: &mut Value, file: File) -> Result<()> {
    let _guard = ANALYZER
        .try_lock()
        .map_err(|_| Failure::new("upload_busy"))?;
    let mut current = super::model::load::<Value>(path, 64 << 20)
        .ok_or_else(|| Failure::new("recording_missing"))?;
    if current["localLogVersion"] != game["localLogVersion"] {
        return Err(Failure::new("recording_changed"));
    }
    let temp = tempfile::tempdir().map_err(failed)?;
    let input = temp.path().join("opening.Civ6Save");
    let output = temp.path().join("game.json");
    let mut save = File::create(&input).map_err(failed)?;
    let limit = 64 * 1024 * 1024;
    if io::copy(&mut file.take(limit + 1), &mut save).map_err(failed)? > limit {
        return Err(Failure::new("upload_limit"));
    }
    if let Some(at) = game["newestSaveAt"].as_u64() {
        if let Some(time) = std::time::UNIX_EPOCH.checked_add(std::time::Duration::from_millis(at))
        {
            save.set_modified(time).map_err(failed)?;
        }
    }
    drop(save);
    if !run_sidecar(&input, &output, Mode::Open)?.success() {
        return Err(Failure::new("bundle_incomplete"));
    }
    let fresh = super::model::load::<Value>(&output, limit)
        .ok_or_else(|| Failure::new("bundle_incomplete"))?;
    merge_starts(&mut current, &fresh)?;
    write_checked(&output, &current)?;
    let checked = super::model::load::<Value>(&output, limit)
        .ok_or_else(|| Failure::new("bundle_incomplete"))?;
    let modified = path.metadata().and_then(|m| m.modified()).map_err(failed)?;
    super::model::persist(path, &checked)?;
    *game = checked;
    let _ = File::options()
        .write(true)
        .open(path)
        .and_then(|f| f.set_modified(modified));
    Ok(())
}

fn merge_starts(game: &mut Value, fresh: &Value) -> Result<()> {
    let hash = opening_hash(game).ok_or_else(|| Failure::new("recording_missing"))?;
    if fresh["report"]["source"]["sha256"] != hash {
        return Err(Failure::new("recording_changed"));
    }
    let mut found = false;
    for key in ["starts", "spawns"] {
        if fresh["report"][key]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
        {
            game["report"][key] = fresh["report"][key].clone();
            found = true;
        }
    }
    if !found {
        return Err(Failure::new("bundle_incomplete"));
    }
    Ok(())
}

#[tauri::command]
pub async fn companion_analysis(app: tauri::AppHandle, id: String) -> Result<String> {
    if !valid(&id) {
        return Err(Failure::new("recording_missing"));
    }
    let actor = &app.state::<super::Companion>().actor;
    let asked = id.clone();
    let (root, matches) = actor
        .call(move |r| {
            r.allow_review(&asked)?;
            Ok((r.root.clone(), r.matches_of_analysis(&asked)))
        })
        .await?;
    let path = directory(&root).join(format!("{id}.json"));
    let data = tokio::fs::read_to_string(&path).await.map_err(failed)?;
    let mut game: Value = serde_json::from_str(&data).map_err(failed)?;
    update_ranked_phase(&root, &mut game);
    if let Some(hash) = cache_opening(&mut game, &id, super::capture_options::running(), now_ms()) {
        let pending = path.with_extension("opening");
        let file = match File::open(&pending) {
            Ok(file) => Some(file),
            Err(_) => {
                match actor
                    .call(move |r| Ok(r.store()?.open_export(&hash)?))
                    .await
                {
                    Ok(lease) => tauri::async_runtime::spawn_blocking(move || {
                        lease.file()?.try_clone().map_err(failed)
                    })
                    .await
                    .map_err(failed)?
                    .ok(),
                    Err(_) => None,
                }
            }
        };
        if let Some(file) = file {
            game = tauri::async_runtime::spawn_blocking(move || {
                if refresh_starts(&path, &mut game, file).is_ok() {
                    let _ = fs::remove_file(pending);
                }
                game
            })
            .await
            .map_err(failed)?;
        }
    }
    filter_local_recording(actor, &mut game, Some(&id), super::capture_options::running).await;
    game["endings"] = json!(actor.call(|r| Ok(r.endings())).await.unwrap_or_default());
    game["matchIds"] = json!(matches);
    serde_json::to_string(&game).map_err(failed)
}
#[tauri::command]
pub async fn companion_match_analyses(
    app: tauri::AppHandle,
    match_id: String,
) -> Result<Vec<String>> {
    if !super::model::valid_id(&match_id) {
        return Ok(Vec::new());
    }
    app.state::<super::Companion>()
        .actor
        .call(move |r| Ok(r.store()?.match_analyses(&match_id)?))
        .await
}

#[tauri::command]
pub async fn companion_match_recording(
    app: tauri::AppHandle,
    sessions: Vec<String>,
) -> Result<Option<Value>> {
    let actor = &app.state::<super::Companion>().actor;
    actor.call(move |r| Ok(r.match_recording(&sessions))).await
}
#[tauri::command]
pub async fn companion_save_requests(app: tauri::AppHandle) -> Result<Value> {
    save_requests(&app).await
}

fn asked_for(requests: &[Value]) -> Vec<(&str, u64)> {
    requests
        .iter()
        .filter_map(|r| Some((r["attemptId"].as_str()?, r["turn"].as_u64()?)))
        .collect()
}

impl super::actor::Recorder {
    /// The saves that answer these requests by what was uploaded, whether or not one was analysed.
    pub(super) fn uploaded_saves(&self, requests: &[Value]) -> Result<Vec<String>> {
        let Some(store) = &self.store else {
            return Ok(Vec::new());
        };
        let mut saves = Vec::new();
        for (attempt, turn) in asked_for(requests) {
            if let Ok(turn) = u32::try_from(turn) {
                saves.extend(store.attempt_save(attempt, turn)?);
            }
        }
        Ok(saves)
    }
}

/// Every uploaded or analysed save that answers one of these requests, and whether every analysis
/// was readable.
fn requested_saves(root: &Path, requests: &[Value], uploaded: Vec<String>) -> (Vec<String>, bool) {
    let requests = asked_for(requests);
    let entries = match fs::read_dir(directory(root)) {
        Ok(entries) => entries,
        Err(error) => return (uploaded, error.kind() == std::io::ErrorKind::NotFound),
    };
    let (mut saves, mut complete) = (uploaded, true);
    for entry in entries {
        let Ok(path) = entry.map(|entry| entry.path()) else {
            complete = false;
            continue;
        };
        if path.extension().is_none_or(|v| v != "json") {
            continue;
        }
        let Some(game) = super::model::load::<Value>(&path, 64 * 1024 * 1024) else {
            complete = false;
            continue;
        };
        let captures = game["report"]["captures"].as_array();
        saves.extend(
            captures
                .into_iter()
                .flatten()
                .filter(|capture| {
                    requests.iter().any(|(attempt, turn)| {
                        game["rankedAttempt"] == *attempt && capture["turn"] == *turn
                    })
                })
                .filter_map(|capture| capture["sha256"].as_str().filter(|h| valid(h)))
                .map(str::to_owned),
        );
    }
    (saves, complete)
}
fn requested_save(root: &Path, request: &Value, uploaded: Vec<String>) -> Option<String> {
    requested_saves(root, std::slice::from_ref(request), uploaded)
        .0
        .into_iter()
        .next()
}
/// Each server's list is its own file, so one's answer leaves the others' alone.
fn wanted_file(root: &Path, server: &str) -> PathBuf {
    match server {
        "" => root.join("wanted-saves.json"),
        _ => root.join(format!("wanted-saves.{server}.json")),
    }
}
fn listed(file: &Path) -> Option<Vec<String>> {
    match file.try_exists() {
        Ok(false) => Some(Vec::new()),
        _ => super::model::load(file, 64 * 1024),
    }
}
/// The saves moderators wait for on any server, as last heard. None when that can't be read.
pub(super) fn wanted(root: &Path) -> Option<Vec<String>> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    let mut saves = Vec::new();
    for entry in entries {
        let name = entry.ok()?.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("wanted-saves.") && name.ends_with(".json") {
            saves.extend(listed(&root.join(&*name))?);
        }
    }
    Some(saves)
}
fn remember_wanted(
    root: &Path,
    server: &str,
    requests: &Value,
    uploaded: Vec<String>,
) -> Result<()> {
    let file = wanted_file(root, server);
    let empty = Vec::new();
    let requests = requests.as_array().unwrap_or(&empty);
    let (mut saves, complete) = requested_saves(root, requests, uploaded);
    // With an analysis unreadable, a save asked for earlier may be the one it names.
    if !complete && !requests.is_empty() {
        let Some(before) = listed(&file) else {
            return Ok(());
        };
        saves.extend(before);
    }
    saves.sort();
    saves.dedup();
    saves.truncate(512);
    super::model::persist(&file, &saves)
}
/// Asks for the open save requests and notes which local saves they are for.
pub(super) async fn save_requests(app: &tauri::AppHandle) -> Result<Value> {
    let lease = super::http::Lease::capture(app)?;
    let result = lease
        .send(reqwest::Method::GET, "/api/games/save-requests", None, None)
        .await?;
    let requests = result["requests"].clone();
    let seen = requests.clone();
    let (root, uploaded) = app
        .state::<super::Companion>()
        .actor
        .call(move |r| {
            let uploaded = r.uploaded_saves(seen.as_array().map_or(&[], Vec::as_slice))?;
            Ok((r.root.clone(), uploaded))
        })
        .await?;
    let seen = requests.clone();
    tauri::async_runtime::spawn_blocking(move || {
        remember_wanted(&root, &crate::account::server_key(), &seen, uploaded)
    })
    .await
    .map_err(failed)??;
    Ok(requests)
}

#[tauri::command]
pub async fn companion_send_save(app: tauri::AppHandle, id: String) -> Result<bool> {
    let state = app.state::<super::Companion>();
    let _guard = super::components::Busy::admitted(&state.upload_busy, &state.lifecycle)
        .map_err(|_| Failure::new("upload_busy"))?;
    let lease = super::http::Lease::capture(&app)?;
    let pending = lease
        .send(reqwest::Method::GET, "/api/games/save-requests", None, None)
        .await?;
    let request = pending["requests"]
        .as_array()
        .and_then(|rows| {
            rows.iter()
                .find(|r| r["id"] == id && super::model::valid_id(&id))
        })
        .cloned()
        .ok_or_else(|| Failure::new("recording_missing"))?;
    let wanted = request.clone();
    let (root, uploaded) = state
        .actor
        .call(move |r| {
            let uploaded = r.uploaded_saves(std::slice::from_ref(&wanted))?;
            Ok((r.root.clone(), uploaded))
        })
        .await?;
    let hash = tauri::async_runtime::spawn_blocking(move || {
        requested_save(&root, &request, uploaded).ok_or_else(|| Failure::new("recording_missing"))
    })
    .await
    .map_err(failed)??;
    let key = hash.clone();
    let reading = state
        .actor
        .call(move |r| Ok(r.store()?.open_export(&key)?))
        .await?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let file = reading.file()?.try_clone().map_err(failed)?;
        let mut bytes = Vec::new();
        file.take(6 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(failed)?;
        if format!("{:x}", Sha256::digest(&bytes)) != hash {
            return Err(Failure::new("recording_changed"));
        }
        Ok(bytes)
    })
    .await
    .map_err(failed)??;
    lease.current()?;
    let size = bytes.len() as u64;
    let result = lease
        .send(
            reqwest::Method::POST,
            &format!("/api/games/save-requests/{id}"),
            None,
            Some((bytes.into(), size)),
        )
        .await?;
    Ok(result["ok"] == true)
}
