use super::model::{load, persist, Failure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};

/// Civ's own logs added to a recording. Net logs, Lua.log and other AI logs are never read.
pub const CIV_LOGS: [&str; 17] = [
    "CombatLog.csv",
    "AI_MayhemTracker.csv",
    "Cultural_Identity.csv",
    "DynamicEmpires.csv",
    "Player_WarWeariness.csv",
    "DiplomacyDeals.log",
    "City_BuildQueue.csv",
    "Game_TradeManager.csv",
    "Game_Influence.csv",
    "Game_GreatPeople.csv",
    "Game_Boosts.csv",
    "Game_Religion.csv",
    "Governors.csv",
    "World_Congress.csv",
    "Game_PlayerScores.csv",
    "Player_Stats.csv",
    "Player_Stats_2.csv",
];
/// Matches the analyzer's limit for all versions of one log together.
pub const MAX_LOG_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const CHUNK: usize = 64 * 1024;

#[derive(Default, Serialize, Deserialize)]
struct LogState {
    /// Completed earlier versions of the file, kept as `<n>/<name>`.
    versions: u32,
    /// Bytes skipped at the start of the live file because they predate this match.
    skipped: u64,
    /// SHA-256 of what was last skipped, to know the file again while nothing of it is stored.
    mark: String,
    /// Whether the newest stored version is one read from Civ here.
    own: bool,
    /// The live file's size and write time at the last read.
    seen_len: u64,
    seen_at: u64,
    /// Bytes stored for this log across versions.
    stored: u64,
    truncated: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    logs: BTreeMap<String, LogState>,
}

/// Copies whitelisted logs from Civ's Logs folder into one folder per game.
pub struct CivLogs {
    source: PathBuf,
    root: PathBuf,
}

impl CivLogs {
    pub fn new(source: PathBuf, root: PathBuf) -> Self {
        Self { source, root }
    }

    pub fn follow(&mut self, source: PathBuf) {
        self.source = source;
    }

    /// Civ VI's Logs folder under the local app data folder.
    pub fn default_source() -> Option<PathBuf> {
        super::capture_options::logs_folder().or_else(|| {
            dirs::data_local_dir().map(|dir| {
                dir.join("Firaxis Games")
                    .join("Sid Meier's Civilization VI")
                    .join("Logs")
            })
        })
    }

    fn game_dir(&self, game: i64) -> PathBuf {
        self.root.join(game.to_string())
    }

    /// When the newest of Civ's logs was last written.
    pub fn written(&self) -> Option<u64> {
        CIV_LOGS
            .iter()
            .filter_map(|name| fs::metadata(self.source.join(name)).ok())
            .filter_map(|file| file.modified().ok())
            .filter_map(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|time| time.as_millis() as u64)
            .max()
    }

    /// When a game's logs were last read.
    pub fn read_at(&self, game: i64) -> Option<u64> {
        let file = fs::metadata(self.game_dir(game).join("state.json")).ok()?;
        let since = file.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
        Some(since.as_millis() as u64)
    }

    /// Reads what each log gained since the last call. `after` is when the game may have started;
    /// a log last written before then belongs to an earlier one, so that part is skipped.
    /// With `append_only`, logs that are new or that Civ has started over are left alone, since
    /// they may belong to the next game.
    pub fn collect(&self, game: i64, after: u64, append_only: bool) -> Result<()> {
        let dir = self.game_dir(game);
        if !self.source.is_dir() || (append_only && !dir.join("state.json").is_file()) {
            return Ok(());
        }
        let fresh = !dir.exists();
        fs::create_dir_all(&dir).map_err(failed)?;
        let state_path = dir.join("state.json");
        let mut state = load::<State>(&state_path, 256 * 1024).unwrap_or_default();
        let mut total: u64 = state.logs.values().map(|log| log.stored).sum();
        let mut changed = fresh;
        for name in CIV_LOGS {
            let path = self.source.join(name);
            let Ok(mut file) = open_shared(&path) else {
                continue;
            };
            let Ok(metadata) = file.metadata() else {
                continue;
            };
            let len = metadata.len();
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |time| time.as_millis() as u64);
            let first_seen = !state.logs.contains_key(name);
            if first_seen && append_only {
                continue;
            }
            if first_seen {
                let skipped = if modified < after {
                    line_start(&mut file, len)?
                } else {
                    0
                };
                let mark = mark(&mut file, skipped)?;
                let log = state.logs.entry(name.to_string()).or_default();
                (log.skipped, log.mark) = (skipped, mark);
                // Written down before anything of the log is, so that a stop is picked up.
                persist(&state_path, &state)?;
            }
            let Some(log) = state.logs.get_mut(name) else {
                continue;
            };
            if !first_seen && (log.seen_len, log.seen_at) == (len, modified) || len == 0 {
                continue;
            }
            let target = dir.join(name);
            let (mut held, damaged) = match civup_native::read_log(&target) {
                Ok(held) => (held, false),
                Err(civup_native::Error::NotFound) => (Vec::new(), false),
                Err(_) => (Vec::new(), true),
            };
            let mut current = from_match(&mut file, log.skipped, len)?;
            // Only what was read here goes on, and only while Civ's file still starts with
            // it. A log with no record of that, such as an imported one, is finished.
            let continues = !damaged
                && len >= log.skipped
                && (!held.is_empty()
                    || log.skipped == 0
                    || mark(&mut file, log.skipped)? == log.mark)
                && (held.is_empty() || log.own && current.starts_with(&held));
            if !continues {
                if append_only {
                    continue;
                }
                if !held.is_empty() || damaged {
                    log.versions = rotate(&dir, name).map_err(failed)?;
                    log.own = false;
                    held.clear();
                }
                if !first_seen {
                    log.skipped = 0;
                    current = from_match(&mut file, 0, len)?;
                }
            }
            let room = MAX_LOG_BYTES
                .saturating_sub(log.stored)
                .min(MAX_TOTAL_BYTES.saturating_sub(total));
            let new = current.get(held.len()..).unwrap_or_default();
            let copied = new.len().min(room as usize);
            log.truncated |= copied < new.len();
            if copied > 0 && !log.own {
                // Before the write, so that a stop can't leave the log looking like another's.
                log.own = true;
                persist(&state_path, &state)?;
            }
            let Some(log) = state.logs.get_mut(name) else {
                continue;
            };
            if copied > 0 {
                civup_native::extend_log(&target, &held, &new[..copied])?;
                log.stored += copied as u64;
                total += copied as u64;
            }
            (log.seen_len, log.seen_at) = (len, modified);
            changed = true;
        }
        if changed {
            persist(&state_path, &state)?;
        }
        Ok(())
    }

    /// Each stored log version as `(entry name, file)`, earlier versions of a file first.
    pub fn entries(&self, game: i64) -> Result<Vec<(String, File)>> {
        let dir = self.game_dir(game);
        let held = civup_native::log_names(&dir)?;
        let mut entries = Vec::new();
        for name in CIV_LOGS {
            let mut versions: Vec<u32> = held
                .iter()
                .filter_map(|held| held.strip_suffix(name)?.strip_suffix('/')?.parse().ok())
                .collect();
            versions.sort_unstable();
            let paths = versions
                .into_iter()
                .map(|n| format!("{n}/{name}"))
                .chain([name.to_string()]);
            for path in paths {
                // A damaged one is left out rather than passed on as it is.
                if let Ok(file) = civup_native::open_log(&dir.join(&path)) {
                    if file.metadata().is_ok_and(|m| m.len() > 0) {
                        entries.push((format!("logs/{path}"), file));
                    }
                }
            }
        }
        Ok(entries)
    }

    /// What the recording holds from each log, for quality.json.
    pub fn summary(&self, game: i64) -> Value {
        let state = load::<State>(&self.game_dir(game).join("state.json"), 256 * 1024);
        let Some(state) = state else {
            return json!({"status": "unavailable"});
        };
        json!({
            "status": "recorded",
            "files": state.logs.iter().map(|(name, log)| json!({
                "name": name,
                "versions": log.versions + 1,
                "bytes": log.stored,
                "skippedBytes": log.skipped,
                "truncated": log.truncated,
            })).collect::<Vec<_>>(),
        })
    }
}

/// Civ keeps its logs open for writing; share read, write and delete so it is never blocked.
fn open_shared(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0x1 | 0x2 | 0x4);
    }
    options.open(path)
}

fn failed(error: std::io::Error) -> Failure {
    Failure::diagnostic("storage_failed", error)
}

/// Moves a stored log, however it is held, under the first number no file has.
fn rotate(dir: &Path, name: &str) -> std::io::Result<u32> {
    let forms = |folder: &Path| {
        ["", ".zst", ".sha256"].map(|suffix| folder.join(format!("{name}{suffix}")))
    };
    let n = (1..u32::MAX)
        .find(|n| forms(&dir.join(n.to_string())).iter().all(|p| !p.exists()))
        .ok_or(std::io::ErrorKind::AlreadyExists)?;
    let earlier = dir.join(n.to_string());
    fs::create_dir_all(&earlier)?;
    let [plain, packed, seal] = forms(dir);
    let [to_plain, to_packed, to_seal] = forms(&earlier);
    // The hash is copied first, so that the log reads back wherever this stops.
    if seal.exists() {
        fs::copy(&seal, to_seal)?;
    }
    for (from, to) in [(plain, to_plain), (packed, to_packed)] {
        if from.exists() {
            fs::rename(from, to)?;
        }
    }
    match fs::remove_file(seal) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(n),
    }
}

fn mark(file: &mut File, skipped: u64) -> Result<String> {
    let from = skipped.saturating_sub(256);
    let mut bytes = Vec::new();
    file.seek(SeekFrom::Start(from)).map_err(failed)?;
    file.take(skipped - from)
        .read_to_end(&mut bytes)
        .map_err(failed)?;
    Ok(format!("{:x}", Sha256::digest(&bytes)))
}

/// The live file from where this match starts, under its column names, up to the limit.
fn from_match(file: &mut File, skipped: u64, len: u64) -> Result<Vec<u8>> {
    let mut bytes = if skipped > 0 && len > skipped {
        first_line(file, skipped)?
    } else {
        Vec::new()
    };
    file.seek(SeekFrom::Start(skipped.min(len)))
        .map_err(failed)?;
    file.take(len.saturating_sub(skipped).min(MAX_LOG_BYTES + 1))
        .read_to_end(&mut bytes)
        .map_err(failed)?;
    Ok(bytes)
}

/// The end of the last complete line within the first `len` bytes.
fn line_start(file: &mut File, len: u64) -> Result<u64> {
    let mut end = len;
    let mut buffer = vec![0; CHUNK];
    while end > 0 {
        let start = end.saturating_sub(CHUNK as u64);
        let part = &mut buffer[..(end - start) as usize];
        file.seek(SeekFrom::Start(start))
            .and_then(|_| file.read_exact(part))
            .map_err(|e| Failure::diagnostic("storage_failed", e))?;
        if let Some(index) = part.iter().rposition(|&byte| byte == b'\n') {
            return Ok(start + index as u64 + 1);
        }
        end = start;
    }
    Ok(0)
}

/// The file's first line, so a log copied from the middle still starts with its column names.
fn first_line(file: &mut File, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = vec![0; limit.min(4096) as usize];
    file.seek(SeekFrom::Start(0))
        .and_then(|_| file.read_exact(&mut bytes))
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    Ok(match bytes.iter().position(|&byte| byte == b'\n') {
        Some(index) if !bytes[0].is_ascii_digit() => bytes[..=index].to_vec(),
        _ => Vec::new(),
    })
}

/// How often logs are read while a match is linked.
pub const POLL: Duration = Duration::from_secs(5);

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn setup() -> (tempfile::TempDir, PathBuf, CivLogs) {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("Logs");
        fs::create_dir_all(&source).unwrap();
        let logs = CivLogs::new(source.clone(), temp.path().join("civ-logs"));
        (temp, source, logs)
    }

    fn read_entries(logs: &CivLogs, game: i64) -> Vec<(String, String)> {
        logs.entries(game)
            .unwrap()
            .into_iter()
            .map(|(name, mut file)| {
                let mut text = String::new();
                file.read_to_string(&mut text).unwrap();
                (name, text)
            })
            .collect()
    }

    fn append(path: &Path, text: &str) {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    #[test]
    fn copies_growth_and_keeps_an_earlier_version_when_civ_restarts_the_file() {
        let (_temp, source, logs) = setup();
        let combat = source.join("CombatLog.csv");
        append(&combat, "Game Turn, Attacker\n1, 0\n");
        logs.collect(1, 0, false).unwrap();
        append(&combat, "2, 0\n");
        logs.collect(1, 0, false).unwrap();
        // A new Civ process replaces the file at its first write.
        fs::write(&combat, "Game Turn, Attacker\n3, 1\n").unwrap();
        logs.collect(1, 0, false).unwrap();
        append(&combat, "4, 1\n");
        logs.collect(1, 0, false).unwrap();
        assert_eq!(
            read_entries(&logs, 1),
            vec![
                (
                    "logs/1/CombatLog.csv".into(),
                    "Game Turn, Attacker\n1, 0\n2, 0\n".into()
                ),
                (
                    "logs/CombatLog.csv".into(),
                    "Game Turn, Attacker\n3, 1\n4, 1\n".into()
                ),
            ]
        );
        assert_eq!(logs.summary(1)["files"][0]["versions"], 2);
    }

    fn texts(logs: &CivLogs, game: i64) -> Vec<String> {
        read_entries(logs, game).into_iter().map(|e| e.1).collect()
    }

    #[test]
    fn an_imported_log_is_finished() {
        let (temp, source, logs) = setup();
        let stored = temp.path().join("civ-logs/1/CombatLog.csv");
        civup_native::write_log(&stored, b"Turn\n1\n").unwrap();
        append(&source.join("CombatLog.csv"), "Turn\n1\n2\n");
        logs.collect(1, 0, false).unwrap();
        assert_eq!(texts(&logs, 1), ["Turn\n1\n", "Turn\n1\n2\n"]);
    }

    #[test]
    fn a_new_log_that_starts_like_the_last_is_not_mixed_with_it() {
        let (_temp, source, logs) = setup();
        let file = source.join("CombatLog.csv");
        let start = "x".repeat(600);
        fs::write(&file, format!("{start}\n1\n")).unwrap();
        logs.collect(1, 0, false).unwrap();
        fs::write(&file, format!("{start}\n2\n3\n")).unwrap();
        logs.collect(1, 0, false).unwrap();
        assert_eq!(
            texts(&logs, 1),
            [format!("{start}\n1\n"), format!("{start}\n2\n3\n")]
        );
    }

    #[test]
    fn a_lost_state_update_repeats_and_overwrites_nothing() {
        let (temp, source, logs) = setup();
        let file = source.join("CombatLog.csv");
        let state = temp.path().join("civ-logs/1/state.json");
        append(&file, "Turn\n1\n");
        logs.collect(1, 0, false).unwrap();
        let old = fs::read(&state).unwrap();
        append(&file, "2\n");
        logs.collect(1, 0, false).unwrap();
        fs::write(&state, &old).unwrap();
        logs.collect(1, 0, false).unwrap();
        assert_eq!(texts(&logs, 1), ["Turn\n1\n2\n"]);
        fs::write(&file, "Turn\n8\n").unwrap();
        logs.collect(1, 0, false).unwrap();
        fs::write(&state, &old).unwrap();
        fs::write(&file, "Turn\n99\n").unwrap();
        logs.collect(1, 0, false).unwrap();
        assert_eq!(texts(&logs, 1), ["Turn\n1\n2\n", "Turn\n8\n", "Turn\n99\n"]);
    }

    #[test]
    fn a_replacement_longer_than_the_copied_part_is_still_noticed() {
        let (_temp, source, logs) = setup();
        let deals = source.join("DiplomacyDeals.log");
        append(&deals, "Turn 5, Enacting Deal id 1\n");
        logs.collect(1, 0, false).unwrap();
        fs::write(
            &deals,
            "Turn 1, Enacting Deal id 2\nTurn 2, Enacting Deal id 3\n",
        )
        .unwrap();
        logs.collect(1, 0, false).unwrap();
        let entries = read_entries(&logs, 1);
        assert_eq!(
            entries[0],
            (
                "logs/1/DiplomacyDeals.log".into(),
                "Turn 5, Enacting Deal id 1\n".into()
            )
        );
        assert_eq!(
            entries[1],
            (
                "logs/DiplomacyDeals.log".into(),
                "Turn 1, Enacting Deal id 2\nTurn 2, Enacting Deal id 3\n".into()
            )
        );
    }

    #[test]
    fn a_log_from_before_the_match_is_skipped_up_to_its_last_full_line_and_keeps_its_header() {
        let (_temp, source, logs) = setup();
        let mayhem = source.join("AI_MayhemTracker.csv");
        append(&mayhem, "Game Turn, Event\n90, Death\n91, Dea");
        let after = super::super::model::now_ms() + 60_000;
        logs.collect(1, after, false).unwrap();
        append(&mayhem, "th\n1, Combat\n");
        logs.collect(1, after, false).unwrap();
        assert_eq!(
            read_entries(&logs, 1),
            vec![(
                "logs/AI_MayhemTracker.csv".into(),
                "Game Turn, Event\n91, Death\n1, Combat\n".into()
            )]
        );
        assert_eq!(logs.summary(1)["files"][0]["skippedBytes"], 27);
    }

    #[test]
    fn a_log_started_over_before_anything_was_stored_is_read_whole() {
        let (_temp, source, logs) = setup();
        let file = source.join("CombatLog.csv");
        append(&file, "Turn\nold\n");
        let after = super::super::model::now_ms() + 60_000;
        logs.collect(1, after, false).unwrap();
        fs::write(&file, "Turn\n1\n2\n3\n4\n").unwrap();
        logs.collect(1, after, false).unwrap();
        assert_eq!(texts(&logs, 1), ["Turn\n1\n2\n3\n4\n"]);
    }

    #[test]
    fn only_whitelisted_logs_are_read_and_oversized_logs_stop_at_the_limit() {
        let (_temp, source, logs) = setup();
        fs::write(source.join("Lua.log"), "private").unwrap();
        fs::write(source.join("net_message_debug.log"), "private").unwrap();
        fs::write(source.join("AI_Military.csv"), "private").unwrap();
        let stats = source.join("Player_Stats.csv");
        let row = "1, 0, 1\n".repeat(1024);
        let mut file = File::create(&stats).unwrap();
        for _ in 0..(MAX_LOG_BYTES as usize / row.len() + 2) {
            file.write_all(row.as_bytes()).unwrap();
        }
        drop(file);
        logs.collect(1, 0, false).unwrap();
        let entries = logs.entries(1).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].0, "logs/Player_Stats.csv");
        assert_eq!(entries[0].1.metadata().unwrap().len(), MAX_LOG_BYTES);
        assert_eq!(logs.summary(1)["files"][0]["truncated"], true);
    }

    #[test]
    fn each_game_has_its_own_logs_and_later_reads_never_take_the_next_games() {
        let (temp, source, logs) = setup();
        let file = source.join("Governors.csv");
        append(&file, "Turn\n1\n");
        // Nothing is begun by a read that only follows on.
        logs.collect(1, 0, true).unwrap();
        assert!(logs.entries(1).unwrap().is_empty());
        logs.collect(1, 0, false).unwrap();
        append(&file, "2\n");
        logs.collect(1, 0, true).unwrap();
        civup_native::compress_logs(&temp.path().join("civ-logs").join("1")).unwrap();
        assert_eq!(read_entries(&logs, 1)[0].1, "Turn\n1\n2\n");
        // Civ starts the file over for the next game.
        fs::write(&file, "Turn\n9\n").unwrap();
        logs.collect(1, 0, true).unwrap();
        logs.collect(2, 0, false).unwrap();
        assert_eq!(
            read_entries(&logs, 1),
            [("logs/Governors.csv".into(), "Turn\n1\n2\n".into())]
        );
        assert_eq!(read_entries(&logs, 2)[0].1, "Turn\n9\n");
        assert_eq!(logs.summary(3)["status"], "unavailable");
        assert!(logs.entries(3).unwrap().is_empty());
    }

    #[test]
    fn a_log_that_was_imported_is_never_added_to() {
        let (temp, source, logs) = setup();
        let dir = temp.path().join("civ-logs").join("1");
        civup_native::write_log(&dir.join("Governors.csv"), b"Turn\n1\n").unwrap();
        // Civ's file is there before it has anything in it.
        let file = source.join("Governors.csv");
        fs::write(&file, "").unwrap();
        logs.collect(1, 0, false).unwrap();
        append(&file, "Turn\n1\n2\n");
        logs.collect(1, 0, false).unwrap();
        assert_eq!(
            read_entries(&logs, 1),
            [
                ("logs/1/Governors.csv".into(), "Turn\n1\n".into()),
                ("logs/Governors.csv".into(), "Turn\n1\n2\n".into()),
            ]
        );
    }
}
