//! The live pace view: the local player's own rows from Civ's Player_Stats.csv, read as the file grows.
//! Other players' rows are parsed only to follow turns and never leave this module.

use super::{
    save_header::{self, SaveHeader},
    save_upkeep,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const STATS_FILE: &str = "Player_Stats.csv";
/// Column positions in Player_Stats.csv, matching the analyzer's pace metric ids.
pub const METRIC_COLUMNS: [(usize, &str); 16] = [
    (2, "cities"),
    (3, "population"),
    (4, "techs"),
    (5, "civics"),
    (6, "landUnits"),
    (9, "navalUnits"),
    (10, "tilesOwned"),
    (11, "tilesImproved"),
    (12, "goldBalance"),
    (13, "faithBalance"),
    (14, "science"),
    (15, "culture"),
    (16, "gold"),
    (17, "faith"),
    (18, "production"),
    (19, "food"),
];
const HEADER: [&str; 20] = [
    "Game Turn",
    "Player",
    "Num Cities",
    "Population",
    "Techs",
    "Civics",
    "Land Units",
    "corps",
    "Armies",
    "Naval Units",
    "TILES: Owned",
    "Improved",
    "BALANCE: Gold",
    "Faith",
    "YIELDS: Science",
    "Culture",
    "Gold",
    "Faith",
    "Production",
    "Food",
];
const PREFIX: usize = 256;
const MAX_BYTES: u64 = 16 * 1024 * 1024;
const MAX_LINE: usize = 64 * 1024;
const MAX_SAVE_BYTES: u64 = 8 * 1024 * 1024;

pub type Metrics = BTreeMap<&'static str, f64>;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct PaceRow {
    pub turn: u32,
    pub metrics: Metrics,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    /// Civ has not written Player_Stats.csv, usually because its game logs are off.
    NoLogs,
    /// Game logs are on and turns have ended, but the running Civ started without them.
    Restart,
    /// The file exists but there is no game to read yet, or no save names the player.
    Waiting,
    /// The save does not say which player is on this computer.
    UnknownPlayer,
    /// The player's civilization appears more than once, so its rows cannot be told apart.
    Ambiguous,
    /// The file's columns are not the ones this reader knows.
    Unsupported,
    Ready,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePace {
    pub game_id: Option<String>,
    pub status: Status,
    pub leader: Option<String>,
    pub civilization: Option<String>,
    pub speed: Option<String>,
    pub session_id: Option<String>,
    pub updated_at: Option<u64>,
    pub rows: Vec<PaceRow>,
    #[serde(rename = "match")]
    pub comparison: Option<Comparison>,
}

/// What the match page compares the player with.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    mode: Option<String>,
    rank_band: Option<String>,
    leader_name: Option<String>,
}

/// The comparison and the match and leader it was made for.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaceMatch {
    session_id: String,
    leader: String,
    #[serde(flatten)]
    comparison: Comparison,
}

/// Passes the match page's comparison on to the overlay.
#[derive(Default)]
pub struct SharedMatch(pub std::sync::Mutex<Option<PaceMatch>>);

fn comparison_for(shared: Option<&PaceMatch>, pace: &LivePace) -> Option<Comparison> {
    shared
        .filter(|shared| {
            pace.session_id.as_ref() == Some(&shared.session_id)
                && pace.leader.as_ref() == Some(&shared.leader)
        })
        .map(|shared| shared.comparison.clone())
}

impl LivePace {
    fn empty(status: Status) -> Self {
        Self {
            status,
            game_id: None,
            leader: None,
            civilization: None,
            speed: None,
            session_id: None,
            updated_at: None,
            rows: Vec::new(),
            comparison: None,
        }
    }
}

/// Which player is on this computer, as far as the game or a CivUp match says so.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LocalSeat {
    /// The signed-in Steam account, which Civ also writes next to its player in every save.
    pub steam_id: Option<u64>,
    /// The running game's own answer, which also works outside a CivUp match.
    pub game_slot: Option<u8>,
    pub slot: Option<u8>,
    pub session_id: Option<String>,
}

/// The account signed in to Steam, which names none while it is closed.
#[cfg(windows)]
pub fn steam_id() -> Option<u64> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let steam = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Valve\\Steam")
        .ok()?;
    let active = steam.open_subkey("ActiveProcess");
    let account: u32 = active
        .and_then(|key| key.get_value("ActiveUser"))
        .unwrap_or(0);
    if account != 0 {
        return Some(76_561_197_960_265_728 + u64::from(account));
    }
    let folder: String = steam.get_value("SteamPath").ok()?;
    let users = std::path::Path::new(&folder).join("config/loginusers.vdf");
    signed_in(&std::fs::read_to_string(users).ok()?)
}

/// The account Steam signs in by itself, or the only one it has seen.
fn signed_in(users: &str) -> Option<u64> {
    let (mut ids, mut chosen) = (Vec::new(), None);
    for line in users.lines() {
        let mut quoted = line.split('"').skip(1).step_by(2);
        let (key, value) = (quoted.next().unwrap_or_default(), quoted.next());
        if let (Ok(id), None) = (key.parse::<u64>(), value) {
            ids.push(id);
        } else if value == Some("1")
            && ["AutoLogin", "MostRecent"]
                .iter()
                .any(|name| key.eq_ignore_ascii_case(name))
        {
            chosen = chosen.or(ids.last().copied());
        }
    }
    chosen.or_else(|| (ids.len() == 1).then(|| ids[0]))
}

#[cfg(not(windows))]
pub fn steam_id() -> Option<u64> {
    None
}

/// Follows Player_Stats.csv across appends, partial lines, a new file from a restarted Civ, and reloads that rewind turns.
#[derive(Default)]
pub struct StatsTail {
    offset: u64,
    prefix: Vec<u8>,
    partial: Vec<u8>,
    header: Option<bool>,
    turns: BTreeMap<u32, Vec<(String, Metrics)>>,
    /// The first turn whose rows were replaced, until it has been acted on.
    rewound: Option<u32>,
}

impl StatsTail {
    fn reset(&mut self) {
        *self = Self::default();
        self.rewind(0);
    }

    fn rewind(&mut self, turn: u32) {
        self.rewound = Some(self.rewound.map_or(turn, |earlier| earlier.min(turn)));
    }

    /// Reads what the file gained. Returns whether anything changed.
    pub fn read(&mut self, path: &Path) -> std::io::Result<bool> {
        let mut file = open_shared(path)?;
        let len = file.metadata()?.len();
        let mut head = vec![0; len.min(PREFIX as u64) as usize];
        file.read_exact(&mut head)?;
        let known = self.prefix.len().min(head.len());
        let mut changed = false;
        if len < self.offset || head[..known] != self.prefix[..known] {
            self.reset();
            changed = true;
        }
        if head.len() > self.prefix.len() {
            self.prefix = head;
        }
        let wanted = len.min(MAX_BYTES).saturating_sub(self.offset);
        if wanted == 0 {
            return Ok(changed);
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut bytes = Vec::with_capacity(wanted as usize);
        file.take(wanted).read_to_end(&mut bytes)?;
        self.offset += bytes.len() as u64;
        self.feed(&bytes);
        Ok(true)
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        self.partial.extend_from_slice(bytes);
        let Some(end) = self.partial.iter().rposition(|&byte| byte == b'\n') else {
            if self.partial.len() > MAX_LINE {
                self.partial.clear();
            }
            return;
        };
        let complete: Vec<u8> = self.partial.drain(..=end).collect();
        for line in complete.split(|&byte| byte == b'\n') {
            self.line(&String::from_utf8_lossy(line));
        }
    }

    fn line(&mut self, line: &str) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        let fields: Vec<&str> = line.split(',').map(str::trim).collect();
        if self.header.is_none() {
            self.header = Some(
                fields.len() >= HEADER.len()
                    && HEADER
                        .iter()
                        .zip(&fields)
                        .all(|(want, got)| want.eq_ignore_ascii_case(got)),
            );
            return;
        }
        if self.header != Some(true) || fields.len() < HEADER.len() {
            return;
        }
        let Ok(turn) = fields[0].parse::<u32>() else {
            return;
        };
        let civ = fields[1];
        if !civ.starts_with("CIVILIZATION_") || civ.len() > 128 {
            return;
        }
        let metrics = METRIC_COLUMNS
            .iter()
            .filter_map(|&(index, id)| {
                let value = fields[index].parse::<f64>().ok()?;
                value.is_finite().then_some((id, value))
            })
            .collect();
        self.insert(turn, civ.to_string(), metrics);
    }

    fn insert(&mut self, turn: u32, civ: String, metrics: Metrics) {
        if let Some(&last) = self.turns.keys().next_back() {
            if turn < last {
                // A reload rewinds the game; the turns it replays replace the old ones.
                self.turns.split_off(&turn);
                self.rewind(turn);
            } else if turn == last {
                let rows = &self.turns[&turn];
                let seen = rows.iter().filter(|(name, _)| *name == civ).count();
                let expected = self
                    .turns
                    .range(..turn)
                    .next_back()
                    .map_or(1, |(_, earlier)| {
                        earlier.iter().filter(|(name, _)| *name == civ).count()
                    })
                    .max(1);
                if seen >= expected && rows.first().is_some_and(|(name, _)| *name == civ) {
                    self.turns.remove(&turn);
                    self.rewind(turn);
                }
            }
        }
        self.turns.entry(turn).or_default().push((civ, metrics));
    }

    pub fn header_supported(&self) -> Option<bool> {
        self.header
    }

    fn civilizations(&self) -> BTreeSet<&str> {
        self.turns
            .values()
            .flatten()
            .map(|(civ, _)| civ.as_str())
            .collect()
    }

    fn turn_range(&self) -> Option<(u32, u32)> {
        Some((*self.turns.keys().next()?, *self.turns.keys().next_back()?))
    }

    /// One row per turn. When several players have the civilization, `nth` of `of` picks one of them.
    fn rows_for(&self, civ: &str, (nth, of): (usize, usize)) -> Vec<PaceRow> {
        let mut result: Vec<PaceRow> = self
            .turns
            .iter()
            .filter_map(|(&turn, rows)| {
                let mut own = rows.iter().filter(|(name, _)| name == civ);
                let (_, metrics) = match of {
                    0 | 1 => own.next_back()?,
                    _ if own.clone().count() == of => own.nth(nth)?,
                    _ => return None,
                };
                Some(PaceRow {
                    turn,
                    metrics: metrics.clone(),
                })
            })
            .collect();
        for metric in ["production", "food", "science", "culture", "gold", "faith"] {
            for i in 1..result.len() {
                if !result[i - 1].metrics.get(metric).is_some_and(|v| *v > 0.0)
                    || result[i].metrics.get(metric) != Some(&0.0)
                {
                    continue;
                }
                let mut end = i + 1;
                if result.get(end).and_then(|row| row.metrics.get(metric)) == Some(&0.0) {
                    end += 1;
                }
                if result.get(end).is_some_and(|row| {
                    row.turn - result[i - 1].turn == (end - i + 1) as u32
                        && row.metrics.get(metric).is_some_and(|v| *v > 0.0)
                }) {
                    for row in &mut result[i..end] {
                        row.metrics.remove(metric);
                    }
                }
            }
        }
        result
    }
}

enum Identity<'a> {
    /// The player, and which of the players with that civilization it is.
    Found(&'a save_header::SavePlayer, (usize, usize)),
    Unknown,
    Ambiguous,
}

fn identify<'a>(header: &'a SaveHeader, seat: &LocalSeat) -> Identity<'a> {
    let at = |slot: u8| header.players.iter().find(|player| player.slot == slot);
    let mut humans = header
        .players
        .iter()
        .filter(|player| player.human == Some(true));
    let only_human = match (humans.next(), humans.next()) {
        (Some(player), None) => Some(player),
        _ => None,
    };
    let signed_in = seat.steam_id.and_then(|id| {
        header
            .players
            .iter()
            .find(|player| player.steam_id == Some(id))
    });
    // An unreported match can still be open while the player is in another game.
    let player = signed_in.or_else(|| match seat.game_slot {
        Some(slot) => at(slot),
        None => only_human.or_else(|| seat.slot.and_then(at)),
    });
    let Some(player) = player else {
        return Identity::Unknown;
    };
    let same: Vec<_> = header
        .players
        .iter()
        .filter(|other| other.civilization == player.civilization)
        .collect();
    // Civ writes human players in seat order; where AI players go among them is not known.
    if same.len() > 1 && same.iter().any(|other| other.human != Some(true)) {
        return Identity::Ambiguous;
    }
    let nth = same
        .iter()
        .take_while(|other| other.slot < player.slot)
        .count();
    Identity::Found(player, (nth, same.len()))
}

/// How long after the log's last write a save can be written and still belong to its rows.
const SAVE_AFTER_ROW: Duration = Duration::from_secs(10);

/// The local player's numbers from saves on this timeline.
#[derive(Default)]
pub struct Upkeep {
    /// The game's seeds and the player's slot.
    game: Option<([Option<u32>; 2], u8)>,
    /// By turn, then by when the save was written.
    turns: BTreeMap<(u32, SystemTime), save_upkeep::Values>,
    /// When the log was last written, as of the last read.
    logged: Option<SystemTime>,
    /// Saves written by then are from before a rewind.
    stale: Option<SystemTime>,
}

impl Upkeep {
    /// Follows each read of the log. `rewound` is the first turn whose rows were replaced.
    fn log_read(&mut self, rewound: Option<u32>, written: Option<SystemTime>) {
        if let Some((turn, before)) = rewound.zip(self.logged) {
            self.turns
                .retain(|&(at, saved), _| at < turn || saved > before);
            self.stale = Some(before);
        }
        self.logged = written.or(self.logged);
    }

    fn note(
        &mut self,
        game: ([Option<u32>; 2], u8),
        turn: u32,
        saved: SystemTime,
        values: Option<save_upkeep::Values>,
    ) {
        if self.game.replace(game) != Some(game) {
            self.turns.clear();
        }
        let fresh = self.stale.is_none_or(|before| saved > before);
        if fresh {
            self.turns.insert((turn, saved), values.unwrap_or_default());
        }
    }

    fn definitions(&self) -> save_upkeep::Definitions {
        let mut definitions = save_upkeep::Definitions::default();
        for &(turn, _) in self.turns.keys() {
            if let Some(values) = self.of(turn) {
                definitions.include(values);
            }
        }
        definitions
    }

    /// From the newest save that isn't later than the log: a later one may be a replay of the turn.
    fn of(&self, turn: u32) -> Option<&save_upkeep::Values> {
        let latest = self.logged? + SAVE_AFTER_ROW;
        let mut saves = self.turns.range((turn, UNIX_EPOCH)..=(turn, latest));
        saves.next_back().map(|(_, values)| values)
    }
}

/// The stats file has gold before maintenance. A turn whose maintenance is unknown gets no gold.
fn save_metrics(rows: &mut [PaceRow], upkeep: &Upkeep) {
    let definitions = upkeep.definitions();
    for row in rows {
        let values = upkeep.of(row.turn);
        if let Some(value) = values.and_then(|v| v.strength(&definitions)) {
            row.metrics.insert("militaryStrength", value.into());
        }
        let gross = row.metrics.remove("gold");
        if let Some((gross, maintenance)) = gross.zip(values.and_then(|v| v.maintenance)) {
            row.metrics.insert("gold", gross - maintenance);
        }
    }
}

/// The view for the local player only. Nothing about other players is copied into it.
pub fn view(
    tail: &StatsTail,
    save: Option<&SaveHeader>,
    seat: &LocalSeat,
    upkeep: &Upkeep,
) -> LivePace {
    if tail.header_supported() == Some(false) {
        return LivePace::empty(Status::Unsupported);
    }
    let (Some((first, last)), Some(save)) = (tail.turn_range(), save) else {
        return LivePace::empty(Status::Waiting);
    };
    let (player, place) = match identify(save, seat) {
        Identity::Found(player, place) => (player, place),
        Identity::Unknown => return LivePace::empty(Status::UnknownPlayer),
        Identity::Ambiguous => return LivePace::empty(Status::Ambiguous),
    };
    let seen = tail.civilizations();
    let shared = save
        .players
        .iter()
        .filter(|other| seen.contains(other.civilization.as_str()))
        .count();
    let same_game = seen.contains(player.civilization.as_str())
        && shared * 2 >= save.players.len()
        && save
            .turn
            .is_none_or(|turn| turn + 1 >= first && turn <= last + 2);
    if !same_game {
        return LivePace::empty(Status::Waiting);
    }
    let mut rows = tail.rows_for(&player.civilization, place);
    save_metrics(&mut rows, upkeep);
    LivePace {
        status: Status::Ready,
        game_id: Some(game_id(save, None)),
        leader: player.leader.clone(),
        civilization: Some(player.civilization.clone()),
        speed: save.speed.clone(),
        session_id: None,
        updated_at: None,
        rows,
        comparison: None,
    }
}

fn historic(
    lease: &civup_native::ExportLease,
    current: &SaveHeader,
    slot: u8,
    turn: u32,
    seat: &LocalSeat,
    definitions: &save_upkeep::Definitions,
) -> Option<save_upkeep::Values> {
    if lease.artifact().bytes > MAX_SAVE_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    lease
        .file()
        .ok()?
        .take(MAX_SAVE_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    let header = save_header::parse(&bytes)?;
    if header.turn != Some(turn) || header.seeds != current.seeds {
        return None;
    }
    let Identity::Found(owner, _) = identify(&header, seat) else {
        return None;
    };
    let now = current.players.iter().find(|p| p.slot == slot)?;
    if owner.slot != slot
        || owner.civilization != now.civilization
        || owner.leader != now.leader
        || owner.steam_id != now.steam_id
    {
        return None;
    }
    save_upkeep::values(&bytes, slot, definitions)
}

fn game_id(header: &SaveHeader, created: Option<SystemTime>) -> String {
    use sha2::{Digest, Sha256};
    let mut key = Sha256::new();
    for seed in header.seeds {
        key.update(seed.unwrap_or_default().to_le_bytes());
    }
    if header.seeds == [None, None] {
        key.update(
            created
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .unwrap_or_default()
                .as_nanos()
                .to_le_bytes(),
        );
        for player in &header.players {
            key.update(player.civilization.as_bytes());
        }
    }
    format!("{:x}", key.finalize())[..24].to_owned()
}

enum History {
    Busy,
    Read {
        hash: String,
        turn: u32,
        at: SystemTime,
        values: Option<save_upkeep::Values>,
    },
}

/// Reads the stats file and the newest autosave every few seconds and reports when the view changes.
pub struct LivePaceReader {
    logs: PathBuf,
    tail: StatsTail,
    save: Option<(PathBuf, SystemTime, u64, Option<SaveHeader>)>,
    /// The player whose maintenance was read from that save.
    read_for: Option<u8>,
    upkeep: Upkeep,
    mode: Option<&'static str>,
    history: Option<std::sync::mpsc::Receiver<History>>,
    history_read: BTreeSet<String>,
    history_version: Option<(u64, SystemTime, usize)>,
    last: LivePace,
    pub shared: Option<PaceMatch>,
}

impl LivePaceReader {
    pub fn new(logs: PathBuf) -> Self {
        Self {
            logs,
            tail: StatsTail::default(),
            save: None,
            read_for: None,
            upkeep: Upkeep::default(),
            mode: None,
            history: None,
            history_read: BTreeSet::new(),
            history_version: None,
            last: LivePace::empty(Status::Waiting),
            shared: None,
        }
    }

    pub fn current(&self) -> LivePace {
        self.last.clone()
    }

    pub fn follow(&mut self, logs: &Path) {
        if self.logs != logs {
            self.logs = logs.to_path_buf();
            self.tail.reset();
        }
    }

    /// When the autosave behind the view was written.
    pub fn saved_at(&self) -> Option<u64> {
        let modified = self.save.as_ref()?.1;
        Some(modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
    }

    /// The new view when it differs from the last one.
    pub fn tick(
        &mut self,
        save_folders: &[PathBuf],
        seat: &LocalSeat,
        logs_on: Option<bool>,
    ) -> Option<LivePace> {
        let path = self.logs.join(STATS_FILE);
        let modified = fs::metadata(&path).ok().and_then(|m| m.modified().ok());
        let mut next = match modified {
            None => {
                self.tail.reset();
                LivePace::empty(match logs_on {
                    Some(true) if seat.session_id.is_some() => Status::Restart,
                    Some(true) => Status::Waiting,
                    _ => Status::NoLogs,
                })
            }
            Some(modified) => {
                if self.tail.read(&path).is_ok() {
                    // A row still being written may be the start of a rewind, so wait for it.
                    let written = fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .ok()
                        .filter(|_| self.tail.partial.is_empty());
                    self.upkeep.log_read(self.tail.rewound.take(), written);
                }
                self.refresh_save(save_folders, seat);
                self.receive_history();
                let mut next = view(
                    &self.tail,
                    self.save.as_ref().and_then(|s| s.3.as_ref()),
                    seat,
                    &self.upkeep,
                );
                next.updated_at = modified
                    .duration_since(UNIX_EPOCH)
                    .ok()
                    .map(|time| time.as_millis() as u64);
                next
            }
        };
        next.session_id = seat.session_id.clone();
        next.comparison = comparison_for(self.shared.as_ref(), &next);
        if next.status == Status::Ready {
            if let Some((_, _, _, Some(header))) = &self.save {
                if header.seeds == [None, None] {
                    next.game_id = Some(game_id(
                        header,
                        fs::metadata(path).and_then(|m| m.created()).ok(),
                    ));
                }
            }
            if let Some(mode) = self.mode {
                next.comparison
                    .get_or_insert(Comparison {
                        mode: None,
                        leader_name: None,
                        rank_band: None,
                    })
                    .mode
                    .get_or_insert_with(|| mode.into());
            }
        }
        (next != self.last).then(|| {
            self.last = next.clone();
            next
        })
    }

    fn receive_history(&mut self) {
        use std::sync::mpsc::TryRecvError;
        while let Some(history) = &self.history {
            match history.try_recv() {
                Ok(History::Read {
                    hash,
                    turn,
                    at,
                    values,
                }) => {
                    self.history_read.insert(hash);
                    if let Some(values) = values {
                        if self.upkeep.of(turn).is_none()
                            && self.upkeep.stale.is_none_or(|before| at > before)
                        {
                            self.upkeep.turns.insert((turn, at), values);
                        }
                    }
                }
                Ok(History::Busy) => self.history_version = None,
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => self.history = None,
            }
        }
    }

    pub(super) fn restore(
        &mut self,
        store: Option<&civup_native::CaptureStore>,
        actor: &super::actor::Actor,
        seat: &LocalSeat,
    ) {
        if self.last.status != Status::Ready || self.history.is_some() {
            return;
        }
        let Some((_, modified, _, Some(header))) = &self.save else {
            return;
        };
        let Some(store) = store else {
            return;
        };
        let Some(slot) = self.read_for else {
            return;
        };
        let version = (store.changes(), *modified, self.last.rows.len());
        if self.history_version == Some(version) {
            return;
        }
        let facts = super::games::save_facts(Some(header.clone()));
        let Some(seeds) = facts.seeds else {
            return;
        };
        let Ok(Some(game)) = store.find_game(&[], Some(seeds), &facts.players) else {
            return;
        };
        let Ok(saves) = store.game_saves(game) else {
            return;
        };
        let Some(latest) = header.turn else {
            return;
        };
        let mut wanted: BTreeSet<_> = self
            .last
            .rows
            .iter()
            .map(|r| r.turn)
            .filter(|&t| t < latest && self.upkeep.of(t).is_none())
            .collect();
        // Walking backwards past a reload skips the future it replaced.
        let mut ceiling = latest;
        let mut jobs = Vec::new();
        for save in saves {
            let Some(turn) = save.turn else {
                continue;
            };
            let at = UNIX_EPOCH + Duration::from_millis(save.at);
            if at > *modified + SAVE_AFTER_ROW || turn >= ceiling {
                continue;
            }
            ceiling = turn;
            if wanted.remove(&turn) && !self.history_read.contains(&save.hash) {
                jobs.push((turn, at, save.hash));
            }
        }
        self.history_version = Some(version);
        if jobs.is_empty() {
            return;
        }
        // The automatic switch needs recent turns first. Earlier turns may need later unit tables.
        let recent = jobs.partition_point(|(turn, _, _)| latest - turn <= 15);
        jobs[recent..].reverse();
        let (send, recv) = std::sync::mpsc::channel();
        self.history = Some(recv);
        let actor = actor.clone();
        let seat = seat.clone();
        let header = header.clone();
        let mut definitions = self.upkeep.definitions();
        std::thread::spawn(move || {
            civup_native::quietly(|| {
                for (turn, at, hash) in jobs {
                    let Ok(lease) = actor.history_save(hash.clone()) else {
                        let _ = send.send(History::Busy);
                        break;
                    };
                    let values = lease.and_then(|lease| {
                        historic(&lease, &header, slot, turn, &seat, &definitions)
                    });
                    if let Some(values) = &values {
                        definitions.include(values);
                    }
                    if send
                        .send(History::Read {
                            hash,
                            turn,
                            at,
                            values,
                        })
                        .is_err()
                    {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
            })
        });
    }
    fn refresh_save(&mut self, folders: &[PathBuf], seat: &LocalSeat) {
        let Some((path, modified, len)) = newest_save(folders) else {
            return;
        };
        let slot_in = |header: &SaveHeader| match identify(header, seat) {
            Identity::Found(player, _) => Some(player.slot),
            _ => None,
        };
        if self.save.as_ref().is_some_and(|(p, m, l, header)| {
            *p == path
                && *m == modified
                && *l == len
                && header.as_ref().and_then(slot_in) == self.read_for
        }) {
            return;
        }
        let mut bytes = Vec::new();
        let read = open_shared(&path)
            .and_then(|file| file.take(MAX_SAVE_BYTES).read_to_end(&mut bytes))
            .is_ok();
        let header = save_header::parse(&bytes).filter(|_| read);
        self.read_for = header.as_ref().and_then(slot_in);
        self.mode = None;
        if let Some((header, slot)) = header.as_ref().zip(self.read_for) {
            self.mode = save_upkeep::mode(&bytes, header.players.iter().map(|p| p.slot));
            if let Some(turn) = header.turn {
                if self.upkeep.game != Some((header.seeds, slot)) {
                    self.history = None;
                    self.history_read.clear();
                    self.history_version = None;
                }
                let values = save_upkeep::values(&bytes, slot, &self.upkeep.definitions());
                self.upkeep
                    .note((header.seeds, slot), turn, modified, values);
            }
        }
        // A failed read is tried again; a save still being written changes and is read again.
        self.save = read.then_some((path, modified, len, header));
    }
}

/// What the connected Civ says it is doing.
#[derive(Clone, Copy, PartialEq)]
pub enum Reported {
    Game,
    /// Some games never report anything after this.
    Loading,
    /// In a lobby, or out of the game.
    Out,
}

/// Knows when the player has numbers from a game they are in now, not from an earlier one.
#[derive(Default)]
pub struct Playing {
    now: bool,
    reported: Option<Reported>,
    /// Numbers older than this are from before a lobby, a loading screen or a game report.
    fresh_after: u64,
}

impl Playing {
    pub fn now(&self) -> bool {
        self.now
    }

    /// The new answer when it changed. `civ_since` is when the running Civ started.
    pub fn tick(
        &mut self,
        pace: &LivePace,
        saved_at: Option<u64>,
        civ_since: Option<u64>,
        reported: Option<Reported>,
        now: u64,
    ) -> Option<bool> {
        // A connection that goes quiet keeps the last age, so an earlier game's numbers stay old.
        let began = match reported {
            Some(Reported::Out) => true,
            Some(Reported::Loading) => self.reported != reported,
            Some(Reported::Game) => {
                !matches!(self.reported, Some(Reported::Game | Reported::Loading))
            }
            None => false,
        };
        if began {
            self.fresh_after = now;
        }
        self.reported = reported;
        let playing = match civ_since {
            Some(since) if reported != Some(Reported::Out) => {
                // While loading, the save also has to be from this run of Civ.
                let saved =
                    reported != Some(Reported::Loading) || saved_at.is_some_and(|at| at >= since);
                // Numbers on screen stay there while Civ writes its next turn.
                let since = since.max(if self.now { 0 } else { self.fresh_after });
                saved
                    && pace.status == Status::Ready
                    && pace.updated_at.is_some_and(|at| at >= since)
                    || self.now
            }
            _ => false,
        };
        (playing != self.now).then(|| {
            self.now = playing;
            playing
        })
    }
}

/// Civ's autosave folders for single player and multiplayer, in addition to the chosen ones.
pub fn autosave_folders(chosen: &[PathBuf]) -> Vec<PathBuf> {
    let mut folders = chosen.to_vec();
    if let Some(documents) = dirs::document_dir() {
        for game in [
            "Sid Meier's Civilization VI",
            "Sid Meier's Civilization VI (Epic)",
        ] {
            for kind in ["Single", "Multi"] {
                let folder = documents
                    .join("My Games")
                    .join(game)
                    .join("Saves")
                    .join(kind)
                    .join("auto");
                if !folders.contains(&folder) {
                    folders.push(folder);
                }
            }
        }
    }
    folders
}

fn newest_save(folders: &[PathBuf]) -> Option<(PathBuf, SystemTime, u64)> {
    folders
        .iter()
        .filter_map(|folder| fs::read_dir(folder).ok())
        .flat_map(|entries| entries.filter_map(|entry| entry.ok()))
        .filter(|entry| {
            entry
                .path()
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("Civ6Save"))
        })
        .filter_map(|entry| {
            let metadata = entry.metadata().ok()?;
            metadata
                .is_file()
                .then_some((entry.path(), metadata.modified().ok()?, metadata.len()))
        })
        .max_by_key(|(_, modified, _)| *modified)
}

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

#[cfg(test)]
mod tests {
    use super::save_header::SavePlayer;
    use super::save_upkeep::tests as synthetic;
    use super::*;
    use std::io::Write;

    const HEAD: &str = "Game Turn, Player, Num Cities, Population, Techs, Civics, Land Units, corps, Armies, Naval Units, TILES: Owned, Improved, BALANCE: Gold, Faith, YIELDS: Science, Culture, Gold, Faith, Production, Food\n";

    fn row(turn: u32, civ: &str, base: u32) -> String {
        let values: Vec<String> = (0..18).map(|i| (base + i).to_string()).collect();
        format!("{turn}, {civ}, {}\n", values.join(", "))
    }

    #[test]
    fn only_a_definition_on_the_current_timeline_can_fill_a_missing_attack() {
        let mut upkeep = Upkeep::default();
        let game = ([Some(5), Some(9)], 0);
        let at = UNIX_EPOCH + Duration::from_secs(60);
        upkeep.log_read(None, Some(at));
        upkeep.note(game, 1, at, Some(synthetic::warrior(false)));
        let first = |u: &Upkeep| u.of(1).unwrap().strength(&u.definitions());
        assert_eq!(first(&upkeep), None);
        upkeep.note(game, 2, at, Some(synthetic::warrior(true)));
        assert_eq!(first(&upkeep), Some(18));
        upkeep.log_read(Some(2), Some(at));
        assert_eq!(first(&upkeep), None);
        let later = at + Duration::from_secs(1);
        upkeep.note(game, 2, later, Some(synthetic::warrior(true)));
        upkeep.note((game.0, 1), 1, later, Some(synthetic::warrior(false)));
        assert_eq!(first(&upkeep), None);
    }

    #[test]
    fn the_account_steam_signs_in_by_itself_is_read_from_its_list() {
        let user = |id: u64, auto: u8| {
            format!("\t\"{id}\"\n\t{{\n\t\t\"AccountName\"\t\t\"1\"\n\t\t\"AutoLogin\"\t\t\"{auto}\"\n\t}}\n")
        };
        let list = |users: &[String]| format!("\"users\"\n{{\n{}}}\n", users.concat());
        assert_eq!(signed_in(&list(&[user(11, 0), user(12, 1)])), Some(12));
        assert_eq!(signed_in(&list(&[user(11, 0)])), Some(11));
        assert_eq!(signed_in(&list(&[user(11, 0), user(12, 0)])), None);
        assert_eq!(signed_in(""), None);
    }

    fn player(slot: u8, leader: &str, civ: &str, human: bool) -> SavePlayer {
        SavePlayer {
            slot,
            name: None,
            leader: Some(leader.into()),
            civilization: civ.into(),
            human: Some(human),
            steam_id: None,
        }
    }

    fn save(turn: u32, players: Vec<SavePlayer>) -> SaveHeader {
        SaveHeader {
            seeds: [Some(1), Some(2)],
            turn: Some(turn),
            speed: Some("GAMESPEED_ONLINE".into()),
            players,
        }
    }

    fn two_players() -> SaveHeader {
        save(
            3,
            vec![
                player(0, "LEADER_ELEANOR_ENGLAND", "CIVILIZATION_ENGLAND", true),
                player(1, "LEADER_TRAJAN", "CIVILIZATION_ROME", false),
            ],
        )
    }

    fn turns(tail: &StatsTail, civ: &str) -> Vec<(u32, f64)> {
        tail.rows_for(civ, (0, 1))
            .iter()
            .map(|row| (row.turn, row.metrics["cities"]))
            .collect()
    }

    #[test]
    fn maps_every_metric_column() {
        let mut tail = StatsTail::default();
        tail.feed(HEAD.as_bytes());
        tail.feed(b"7, CIVILIZATION_ENGLAND, 2, 5, 4, 3, 6, 0, 0, 1, 20, 8, 120, 15, 9, 7, 11, 2, 14, 12\n");
        let rows = tail.rows_for("CIVILIZATION_ENGLAND", (0, 1));
        let expected: Metrics = [
            ("cities", 2.0),
            ("population", 5.0),
            ("techs", 4.0),
            ("civics", 3.0),
            ("landUnits", 6.0),
            ("navalUnits", 1.0),
            ("tilesOwned", 20.0),
            ("tilesImproved", 8.0),
            ("goldBalance", 120.0),
            ("faithBalance", 15.0),
            ("science", 9.0),
            ("culture", 7.0),
            ("gold", 11.0),
            ("faith", 2.0),
            ("production", 14.0),
            ("food", 12.0),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            rows,
            vec![PaceRow {
                turn: 7,
                metrics: expected
            }]
        );
    }

    #[test]
    fn waits_for_the_rest_of_a_partial_line() {
        let mut tail = StatsTail::default();
        let text = format!("{HEAD}{}", row(1, "CIVILIZATION_ENGLAND", 1));
        let (start, end) = text.split_at(text.len() - 9);
        tail.feed(start.as_bytes());
        assert!(tail.rows_for("CIVILIZATION_ENGLAND", (0, 1)).is_empty());
        tail.feed(end.as_bytes());
        assert_eq!(turns(&tail, "CIVILIZATION_ENGLAND"), vec![(1, 1.0)]);
    }

    #[test]
    fn a_reload_replaces_the_turns_it_replays() {
        let mut tail = StatsTail::default();
        let mut text = HEAD.to_string();
        for turn in 1..=4 {
            text += &row(turn, "CIVILIZATION_ENGLAND", turn);
            text += &row(turn, "CIVILIZATION_ROME", 50 + turn);
        }
        text += &row(2, "CIVILIZATION_ENGLAND", 20);
        text += &row(2, "CIVILIZATION_ROME", 70);
        tail.feed(text.as_bytes());
        assert_eq!(
            turns(&tail, "CIVILIZATION_ENGLAND"),
            vec![(1, 1.0), (2, 20.0)]
        );
        tail.feed(row(2, "CIVILIZATION_ENGLAND", 30).as_bytes());
        tail.feed(row(2, "CIVILIZATION_ROME", 80).as_bytes());
        assert_eq!(
            turns(&tail, "CIVILIZATION_ENGLAND"),
            vec![(1, 1.0), (2, 30.0)]
        );
        assert_eq!(
            turns(&tail, "CIVILIZATION_ROME"),
            vec![(1, 51.0), (2, 80.0)]
        );
    }

    #[test]
    fn a_new_file_from_a_restarted_civ_starts_over() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(STATS_FILE);
        let mut text = HEAD.to_string();
        for turn in 1..=30 {
            text += &row(turn, "CIVILIZATION_ENGLAND", turn);
        }
        fs::write(&path, &text).unwrap();
        let mut tail = StatsTail::default();
        assert!(tail.read(&path).unwrap());
        assert!(!tail.read(&path).unwrap());
        fs::write(
            &path,
            format!("{HEAD}{}", row(12, "CIVILIZATION_ENGLAND", 99)),
        )
        .unwrap();
        assert!(tail.read(&path).unwrap());
        assert_eq!(turns(&tail, "CIVILIZATION_ENGLAND"), vec![(12, 99.0)]);
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(row(13, "CIVILIZATION_ENGLAND", 100).as_bytes())
            .unwrap();
        drop(file);
        assert!(tail.read(&path).unwrap());
        assert_eq!(
            turns(&tail, "CIVILIZATION_ENGLAND"),
            vec![(12, 99.0), (13, 100.0)]
        );
    }

    #[test]
    fn unknown_columns_show_nothing() {
        let mut tail = StatsTail::default();
        tail.feed(b"Turn, Player, Something\n1, CIVILIZATION_ENGLAND, 3\n");
        let seat = LocalSeat::default();
        assert_eq!(
            view(&tail, Some(&two_players()), &seat, &Upkeep::default()).status,
            Status::Unsupported
        );
    }

    #[test]
    fn duplicate_civilizations_show_nothing() {
        let mut tail = StatsTail::default();
        let mut text = HEAD.to_string();
        for turn in 1..=3 {
            text += &row(turn, "CIVILIZATION_CHINA", turn);
            text += &row(turn, "CIVILIZATION_CHINA", 40 + turn);
        }
        tail.feed(text.as_bytes());
        assert_eq!(
            turns(&tail, "CIVILIZATION_CHINA").len(),
            3,
            "both rows per turn are kept"
        );
        let header = save(
            3,
            vec![
                player(0, "LEADER_YONGLE", "CIVILIZATION_CHINA", true),
                player(1, "LEADER_QIN", "CIVILIZATION_CHINA", false),
            ],
        );
        for slot in [None, Some(0), Some(1)] {
            let seat = LocalSeat {
                slot,
                ..Default::default()
            };
            let pace = view(&tail, Some(&header), &seat, &Upkeep::default());
            assert_eq!(pace.status, Status::Ambiguous);
            assert!(pace.rows.is_empty());
        }
    }

    #[test]
    fn players_who_share_a_civilization_are_told_apart_by_seat() {
        let mut tail = StatsTail::default();
        let mut text = HEAD.to_string();
        for turn in 1..=3 {
            text += &row(turn, "CIVILIZATION_FREE_CITIES", 0);
            text += &row(turn, "CIVILIZATION_ENGLAND", turn);
            text += &row(turn, "CIVILIZATION_ROME", 20 + turn);
            text += &row(turn, "CIVILIZATION_ENGLAND", 40 + turn);
        }
        // The second England has not been written for turn 4 yet.
        text += &row(4, "CIVILIZATION_ENGLAND", 4);
        tail.feed(text.as_bytes());
        let mut header = save(
            3,
            vec![
                player(0, "LEADER_ELEANOR_ENGLAND", "CIVILIZATION_ENGLAND", true),
                player(1, "LEADER_TRAJAN", "CIVILIZATION_ROME", true),
                player(5, "LEADER_VICTORIA", "CIVILIZATION_ENGLAND", true),
            ],
        );
        for (index, player) in header.players.iter_mut().enumerate() {
            player.steam_id = Some(100 + index as u64);
        }
        for (steam_id, leader, first) in [
            (100, "LEADER_ELEANOR_ENGLAND", 1.0),
            (101, "LEADER_TRAJAN", 21.0),
            (102, "LEADER_VICTORIA", 41.0),
        ] {
            let seat = LocalSeat {
                steam_id: Some(steam_id),
                // A match that is still open elsewhere does not matter.
                slot: Some(1),
                ..Default::default()
            };
            let pace = view(&tail, Some(&header), &seat, &Upkeep::default());
            assert_eq!(pace.leader.as_deref(), Some(leader));
            assert_eq!(pace.rows.len(), 3);
            assert_eq!(pace.rows[0].metrics["cities"], first);
        }
        let stranger = LocalSeat {
            steam_id: Some(999),
            ..Default::default()
        };
        assert_eq!(
            view(&tail, Some(&header), &stranger, &Upkeep::default()).status,
            Status::UnknownPlayer
        );
    }

    #[test]
    fn finds_the_player_by_match_slot_or_as_the_only_human() {
        let mut tail = StatsTail::default();
        let mut text = HEAD.to_string();
        for turn in 1..=3 {
            text += &row(turn, "CIVILIZATION_ROME", 50 + turn);
            text += &row(turn, "CIVILIZATION_ENGLAND", turn);
        }
        tail.feed(text.as_bytes());
        let practice = view(
            &tail,
            Some(&two_players()),
            &LocalSeat::default(),
            &Upkeep::default(),
        );
        assert_eq!(practice.status, Status::Ready);
        assert_eq!(practice.leader.as_deref(), Some("LEADER_ELEANOR_ENGLAND"));
        assert_eq!(practice.speed.as_deref(), Some("GAMESPEED_ONLINE"));
        assert_eq!(practice.rows.len(), 3);
        let mut multiplayer = two_players();
        multiplayer.players[1].human = Some(true);
        let leader = |save: &SaveHeader, game_slot, slot| {
            let seat = LocalSeat {
                game_slot,
                slot,
                ..Default::default()
            };
            view(&tail, Some(save), &seat, &Upkeep::default()).leader
        };
        let (england, rome) = (
            Some("LEADER_ELEANOR_ENGLAND".into()),
            Some("LEADER_TRAJAN".into()),
        );
        assert_eq!(leader(&multiplayer, None, Some(1)), rome);
        // A match that is still open does not decide who plays in another game.
        assert_eq!(leader(&two_players(), None, Some(1)), england);
        assert_eq!(leader(&multiplayer, Some(1), None), rome);
        assert_eq!(leader(&multiplayer, Some(0), Some(1)), england);
        assert_eq!(
            view(
                &tail,
                Some(&multiplayer),
                &LocalSeat::default(),
                &Upkeep::default()
            )
            .status,
            Status::UnknownPlayer
        );
        let other_game = save(
            200,
            vec![player(0, "LEADER_TRAJAN", "CIVILIZATION_ROME", true)],
        );
        assert_eq!(
            view(
                &tail,
                Some(&other_game),
                &LocalSeat::default(),
                &Upkeep::default()
            )
            .status,
            Status::Waiting
        );
        assert_eq!(
            view(&tail, None, &LocalSeat::default(), &Upkeep::default()).status,
            Status::Waiting
        );
    }

    #[test]
    fn other_players_never_reach_the_event_payload() {
        let temp = tempfile::tempdir().unwrap();
        let logs = temp.path().join("Logs");
        let saves = temp.path().join("auto");
        fs::create_dir_all(&logs).unwrap();
        fs::create_dir_all(&saves).unwrap();
        let mut text = HEAD.to_string();
        for turn in 1..=3 {
            text += &row(turn, "CIVILIZATION_ENGLAND", turn);
            text += &row(turn, "CIVILIZATION_ROME", 7000 + turn);
            text += &row(turn, "CIVILIZATION_GENEVA", 8000 + turn);
        }
        fs::write(logs.join(STATS_FILE), text).unwrap();
        fs::write(saves.join("AutoSave_0003.Civ6Save"), save_bytes()).unwrap();
        let mut reader = LivePaceReader::new(logs);
        let seat = LocalSeat {
            session_id: Some("session-1".into()),
            ..Default::default()
        };
        let pace = reader
            .tick(&[saves.clone()], &seat, None)
            .expect("first view");
        assert_eq!(pace.status, Status::Ready);
        assert_eq!(pace.rows.len(), 3);
        let payload = serde_json::to_string(&LivePace {
            updated_at: None,
            ..pace.clone()
        })
        .unwrap();
        assert!(payload.contains("CIVILIZATION_ENGLAND"));
        for leaked in ["ROME", "TRAJAN", "GENEVA", "700", "800"] {
            assert!(!payload.contains(leaked), "{leaked} leaked into {payload}");
        }
        assert!(
            reader.tick(&[saves], &seat, None).is_none(),
            "unchanged views are not sent again"
        );
    }

    #[test]
    fn the_overlay_waits_for_numbers_from_the_current_game() {
        let pace = |status, updated_at| LivePace {
            updated_at: Some(updated_at),
            ..LivePace::empty(status)
        };
        const GAME: Option<Reported> = Some(Reported::Game);
        const OUT: Option<Reported> = Some(Reported::Out);
        let mut playing = Playing::default();
        // Civ is in its menu and the numbers are from before it started.
        assert_eq!(
            playing.tick(&pace(Status::Ready, 50), None, Some(100), None, 110),
            None
        );
        assert_eq!(
            playing.tick(&pace(Status::Waiting, 120), None, Some(100), OUT, 120),
            None
        );
        assert_eq!(
            playing.tick(&pace(Status::Ready, 150), None, Some(100), GAME, 160),
            None
        );
        assert_eq!(
            playing.tick(&pace(Status::Ready, 170), None, Some(100), GAME, 171),
            Some(true)
        );
        assert_eq!(
            playing.tick(&pace(Status::Waiting, 180), None, Some(100), GAME, 181),
            None
        );
        assert_eq!(
            playing.tick(&pace(Status::Ready, 190), None, Some(100), OUT, 191),
            Some(false)
        );
        // Without the game connection, the running Civ and its numbers decide.
        assert_eq!(
            playing.tick(&pace(Status::Ready, 200), None, Some(100), None, 201),
            Some(true)
        );
        assert_eq!(
            playing.tick(&pace(Status::Ready, 200), None, None, None, 210),
            Some(false)
        );
    }

    #[test]
    fn a_report_stuck_on_loading_does_not_hide_a_running_game() {
        let pace = |updated_at| LivePace {
            updated_at: Some(updated_at),
            ..LivePace::empty(Status::Ready)
        };
        let loading = Some(Reported::Loading);
        let mut playing = Playing::default();
        // The numbers and the save of the last game are still there while the next one loads.
        assert_eq!(
            playing.tick(&pace(150), Some(150), Some(100), loading, 200),
            None
        );
        assert_eq!(
            playing.tick(&pace(250), Some(90), Some(100), loading, 260),
            None
        );
        assert_eq!(
            playing.tick(&pace(250), Some(240), Some(100), loading, 270),
            Some(true)
        );
        assert_eq!(
            playing.tick(&pace(250), Some(240), Some(100), Some(Reported::Out), 280),
            Some(false)
        );
        // The connection goes quiet while the next game loads.
        for reported in [Some(Reported::Out), loading] {
            let mut playing = Playing::default();
            for (numbers, said, now) in [(150, reported, 200), (150, None, 220)] {
                assert_eq!(
                    playing.tick(&pace(numbers), Some(150), Some(100), said, now),
                    None
                );
            }
            assert_eq!(
                playing.tick(&pace(230), Some(230), Some(100), None, 240),
                Some(true)
            );
        }
    }

    #[test]
    fn the_comparison_follows_only_its_own_match_and_leader() {
        let shared: PaceMatch = serde_json::from_value(serde_json::json!({
            "sessionId": "session-1",
            "leader": "LEADER_A",
            "mode": "ffa",
            "rankBand": null,
            "leaderName": "A",
        }))
        .unwrap();
        let pace = |session: &str, leader: &str| LivePace {
            session_id: Some(session.into()),
            leader: Some(leader.into()),
            ..LivePace::empty(Status::Ready)
        };
        let filled = comparison_for(Some(&shared), &pace("session-1", "LEADER_A"));
        assert_eq!(
            serde_json::to_value(filled).unwrap(),
            serde_json::json!({ "mode": "ffa", "rankBand": null, "leaderName": "A" })
        );
        for (session, leader) in [("session-2", "LEADER_A"), ("session-1", "LEADER_B")] {
            assert_eq!(comparison_for(Some(&shared), &pace(session, leader)), None);
        }
        assert_eq!(comparison_for(None, &pace("session-1", "LEADER_A")), None);
    }

    #[test]
    fn missing_logs_are_reported() {
        let temp = tempfile::tempdir().unwrap();
        let mut reader = LivePaceReader::new(temp.path().join("Logs"));
        let mut status = |seat: &LocalSeat, logs_on| {
            reader.tick(&[], seat, logs_on);
            reader.current().status
        };
        let seat = LocalSeat::default();
        assert_eq!(status(&seat, Some(false)), Status::NoLogs);
        assert_eq!(status(&seat, None), Status::NoLogs);
        assert_eq!(status(&seat, Some(true)), Status::Waiting);
        let linked = LocalSeat {
            slot: Some(0),
            session_id: Some("session-1".into()),
            ..Default::default()
        };
        assert_eq!(status(&linked, Some(true)), Status::Restart);
    }

    /// A minimal save header with England as the only human and Rome as an AI.
    fn header_entries(turn: u32) -> Vec<Vec<u8>> {
        fn int(marker: [u8; 4], value: u32) -> Vec<u8> {
            let mut out = marker.to_vec();
            out.extend(2u32.to_le_bytes());
            out.extend([0; 8]);
            out.extend(value.to_le_bytes());
            out
        }
        fn string(marker: [u8; 4], value: &str) -> Vec<u8> {
            let mut out = marker.to_vec();
            out.extend(5u32.to_le_bytes());
            out.extend(&((value.len() + 1) as u16).to_le_bytes());
            out.extend([0x00, 0x21, 0, 0, 0, 0]);
            out.extend(value.as_bytes());
            out.push(0);
            out
        }
        let mut entries = vec![
            string([0x99, 0xb0, 0xd9, 0x05], "GAMESPEED_ONLINE"),
            int([0x9d, 0x2c, 0xe6, 0xbd], turn),
        ];
        for (slot, leader, civ, ai_human) in [
            (
                [0xc8, 0x9b, 0x5f, 0x65],
                "LEADER_ELEANOR_ENGLAND",
                "CIVILIZATION_ENGLAND",
                3,
            ),
            (
                [0x5e, 0xab, 0x58, 0x12],
                "LEADER_TRAJAN",
                "CIVILIZATION_ROME",
                1,
            ),
        ] {
            entries.push(int(slot, 1));
            entries.push(string(
                [0xbe, 0xab, 0x55, 0xca],
                "CIVILIZATION_LEVEL_FULL_CIV",
            ));
            entries.push(string([0x2f, 0x5c, 0x5e, 0x9d], civ));
            entries.push(string([0x5f, 0x5e, 0xcd, 0xe8], leader));
            entries.push(int([0x95, 0xb9, 0x42, 0xce], ai_human));
            entries.push(int([0x65, 0x19, 0x9b, 0xff], 0));
        }
        entries
    }

    fn save_bytes() -> Vec<u8> {
        let mut out = b"CIV6".to_vec();
        out.extend([0; 12]);
        out.extend(header_entries(3).concat());
        out.extend([0x00, 0x00, 0x01, 0x00]);
        out.extend([0; 16]);
        out
    }

    /// A log and autosaves with chosen write times, in seconds.
    struct Game {
        temp: tempfile::TempDir,
        reader: LivePaceReader,
    }

    impl Game {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            fs::create_dir(temp.path().join("auto")).unwrap();
            let reader = LivePaceReader::new(temp.path().to_path_buf());
            let game = Self { temp, reader };
            game.new_log(0);
            game
        }

        fn stats(&self) -> PathBuf {
            self.temp.path().join(STATS_FILE)
        }

        fn written(path: &Path, at: u64) {
            let time = UNIX_EPOCH + Duration::from_secs(1_700_000_000 + at);
            let file = OpenOptions::new().write(true).open(path).unwrap();
            file.set_modified(time).unwrap();
        }

        fn new_log(&self, at: u64) {
            fs::write(self.stats(), HEAD).unwrap();
            Self::written(&self.stats(), at);
        }

        fn append(&self, at: u64, text: &str) {
            let mut file = OpenOptions::new().append(true).open(self.stats()).unwrap();
            file.write_all(text.as_bytes()).unwrap();
            drop(file);
            Self::written(&self.stats(), at);
        }

        /// The row's gold is its base plus 14.
        fn log(&self, at: u64, turn: u32, base: u32) {
            self.append(at, &row(turn, "CIVILIZATION_ENGLAND", base));
        }

        fn path(&self, name: &str) -> PathBuf {
            self.temp
                .path()
                .join("auto")
                .join(format!("{name}.Civ6Save"))
        }

        fn write(&self, at: u64, name: &str, bytes: &[u8]) {
            fs::write(self.path(name), bytes).unwrap();
            Self::written(&self.path(name), at);
        }

        fn save(&self, at: u64, turn: u32, maintenance: u32) {
            let bytes = synthetic::save(&header_entries(turn), 0, maintenance);
            self.write(at, &format!("AutoSave_{turn:04}"), &bytes);
        }

        fn tick(&mut self) {
            let folders = [self.temp.path().join("auto")];
            self.reader.tick(&folders, &LocalSeat::default(), None);
        }

        fn gold(&mut self) -> Vec<Option<f64>> {
            self.tick();
            let rows = self.reader.current().rows;
            assert!(rows.iter().all(|row| row.metrics.contains_key("science")));
            rows.iter()
                .map(|row| row.metrics.get("gold").copied())
                .collect()
        }
    }

    fn history_bytes(turn: u32, upkeep: u32) -> Vec<u8> {
        let mut entries = header_entries(turn);
        for marker in [[0x8c, 0x54, 0xee, 0x04], [0x7c, 0xc7, 0xc5, 0x96]] {
            entries.push(save_header::tests::int(marker, 123));
        }
        synthetic::save(&entries, 0, upkeep)
    }

    fn midgame() -> (Game, super::super::actor::Actor) {
        let mut game = Game::new();
        let root = game.temp.path();
        let actor =
            super::super::actor::Actor::start(root.join("archive"), root.join("prefs.json"), None)
                .unwrap();
        game.write(1995, "AutoSave_0020", &history_bytes(20, 20));
        for turn in 1..=20 {
            game.log(100 * u64::from(turn), turn, turn);
        }
        game.tick();
        (game, actor)
    }

    async fn restore_batch(
        game: &mut Game,
        actor: &super::super::actor::Actor,
        turns: &[u32],
        busy: bool,
    ) -> Vec<u32> {
        let mut reader = std::mem::replace(
            &mut game.reader,
            LivePaceReader::new(game.temp.path().to_owned()),
        );
        let handle = actor.clone();
        let turns = turns.to_vec();
        let mut arriving = actor
            .call(move |r| {
                let store = r.store()?;
                for turn in turns {
                    let bytes = history_bytes(turn, turn);
                    let hash =
                        store.import_save(&bytes, 1_700_000_000_000 + u64::from(turn) * 100_000)?;
                    let facts = super::super::games::save_facts(save_header::parse(&bytes));
                    store.index_saves(&[(hash, facts)], None)?;
                }
                if busy {
                    for _ in 0..32 {
                        handle.notify();
                    }
                }
                reader.restore(Some(store), &handle, &LocalSeat::default());
                if busy {
                    let msg = reader
                        .history
                        .take()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(10))
                        .unwrap();
                    assert!(matches!(msg, History::Busy));
                    let (send, recv) = std::sync::mpsc::channel();
                    send.send(msg).unwrap();
                    reader.history = Some(recv);
                }
                Ok(reader)
            })
            .await
            .unwrap();
        let mut order = Vec::new();
        if let Some(history) = arriving.history.take() {
            let (send, recv) = std::sync::mpsc::channel();
            for item in history {
                if let History::Read { turn, .. } = &item {
                    order.push(*turn);
                }
                send.send(item).unwrap();
            }
            arriving.history = Some(recv);
        }
        game.reader = arriving;
        game.tick();
        order
    }

    #[tokio::test]
    async fn more_indexed_saves_continue_history_without_reading_a_save_twice() {
        let (mut game, actor) = midgame();
        assert_eq!(restore_batch(&mut game, &actor, &[19], false).await, [19]);
        assert_eq!(
            restore_batch(&mut game, &actor, &[18, 17], false).await,
            [18, 17]
        );
        assert_eq!(game.gold()[16..], [Some(14.0); 4]);
        assert_eq!(game.reader.history_read.len(), 3);
        game.reader.upkeep.turns.retain(|(turn, _), _| *turn != 17);
        assert_eq!(restore_batch(&mut game, &actor, &[16], false).await, [16]);
        actor.join();
    }

    #[tokio::test]
    async fn a_full_queue_retries_the_same_turn_without_an_index_change() {
        let (mut game, actor) = midgame();
        assert!(restore_batch(&mut game, &actor, &[19], true)
            .await
            .is_empty());
        assert_eq!(game.gold()[18], None);
        let start = std::time::Instant::now();
        while let Err(e) = actor.call(|_| Ok(())).await {
            assert_eq!(e.code, "recorder_busy");
            assert!(start.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(restore_batch(&mut game, &actor, &[], false).await, [19]);
        assert_eq!(game.gold()[18], Some(14.0));
        actor.join();
    }

    #[tokio::test]
    async fn the_last_fifteen_turns_arrive_before_older_history() {
        let (mut game, actor) = midgame();
        let turns = (1..20).collect::<Vec<_>>();
        let order = restore_batch(&mut game, &actor, &turns, false).await;
        assert_eq!(&order[..15], &(5..20).rev().collect::<Vec<_>>());
        assert_eq!(game.gold(), vec![Some(14.0); 20]);
        actor.join();
    }
    #[tokio::test]
    async fn opening_mid_game_restores_only_the_current_timeline() {
        let mut game = Game::new();
        let root = game.temp.path();
        let actor =
            super::super::actor::Actor::start(root.join("archive"), root.join("prefs.json"), None)
                .unwrap();
        let save = history_bytes;
        game.write(495, "AutoSave_0004", &save(4, 4));
        for turn in 1..=4 {
            game.log(100 + 100 * u64::from(turn), turn, turn);
        }
        game.tick();
        let id = game.reader.current().game_id.unwrap();
        let handle = actor.clone();
        let mut reader = game.reader;
        let mut arriving = actor
            .call(move |r| {
                let store = r.store()?;
                for (at, turn, upkeep) in [(100, 1, 1), (200, 2, 2), (300, 3, 3), (400, 2, 10)] {
                    let bytes = save(turn, upkeep);
                    let hash = store.import_save(&bytes, 1_700_000_000_000 + at * 1000)?;
                    let facts = super::super::games::save_facts(save_header::parse(&bytes));
                    store.index_saves(&[(hash, facts)], None)?;
                }
                reader.restore(Some(store), &handle, &LocalSeat::default());
                Ok(reader)
            })
            .await
            .unwrap();
        let history = arriving.history.take().unwrap();
        let (send, recv) = std::sync::mpsc::channel();
        for item in history {
            send.send(item).unwrap();
        }
        arriving.history = Some(recv);
        game.reader = arriving;
        assert_eq!(game.gold(), [Some(14.0), Some(6.0), None, Some(14.0)]);
        let pace = game.reader.current();
        assert_eq!(pace.game_id, Some(id));
        assert_eq!(pace.rows[1].metrics["militaryStrength"], 0.0);
        assert!(!pace.rows[2].metrics.contains_key("militaryStrength"));
        actor.join();
    }
    #[test]
    fn corrected_strength_is_never_carried_forward_or_substituted_for_gold() {
        let mut game = Game::new();
        game.log(100, 1, 1);
        game.save(99, 1, 5);
        game.tick();
        let mut snapshot = game.reader.current();
        assert_eq!(snapshot.rows[0].metrics["militaryStrength"], 0.0);
        let id = snapshot.game_id.take().unwrap();
        let same = game.reader.upkeep.game.unwrap();
        game.reader.upkeep.note(
            same,
            1,
            UNIX_EPOCH + Duration::from_secs(1_700_000_100),
            Some(save_upkeep::Values::without_army(Some(5.0))),
        );
        let corrected = game
            .reader
            .tick(
                &[game.temp.path().join("auto")],
                &LocalSeat::default(),
                None,
            )
            .unwrap();
        assert_eq!(corrected.game_id, Some(id));
        assert!(!corrected.rows[0].metrics.contains_key("militaryStrength"));
        assert_eq!(corrected.rows[0].metrics["gold"], 10.0);
    }

    #[test]
    fn gold_is_what_is_left_after_that_turns_maintenance() {
        let mut game = Game::new();
        game.save(96, 1, 3);
        game.log(100, 1, 1);
        game.log(200, 2, 2);
        assert_eq!(game.gold(), [Some(12.0), None]);
        // A save written a moment after its row still belongs to it.
        game.save(203, 2, 100);
        assert_eq!(game.gold(), [Some(12.0), Some(-84.0)]);
        // The next one is there before its row, and is read before the row.
        game.save(296, 3, 5);
        assert_eq!(game.gold(), [Some(12.0), Some(-84.0)]);
        game.log(300, 3, 3);
        assert_eq!(game.gold(), [Some(12.0), Some(-84.0), Some(12.0)]);
        // A save made later in the turn leaves the turn's number alone.
        let later = synthetic::save(&header_entries(3), 0, 9);
        game.write(350, "Mine", &later);
        assert_eq!(game.gold(), [Some(12.0), Some(-84.0), Some(12.0)]);
        let save = synthetic::save(&header_entries(4), 0, 7);
        game.write(396, "AutoSave_0004", &save[..save.len() - 20]);
        game.log(400, 4, 4);
        assert_eq!(game.gold()[3], None);
        game.write(401, "AutoSave_0004", &save);
        assert_eq!(game.gold()[3], Some(11.0));
    }

    #[test]
    fn a_reload_never_pairs_an_older_save_with_a_new_row() {
        let mut game = Game::new();
        for turn in 1..=3 {
            let at = u64::from(turn) * 100;
            game.save(at - 4, turn, turn * 10);
            game.log(at, turn, turn);
            game.tick();
        }
        assert_eq!(game.gold(), [Some(5.0), Some(-4.0), Some(-13.0)]);
        // A one-turn reload replaces the newest row, and nothing new is saved.
        game.log(500, 3, 50);
        assert_eq!(game.gold(), [Some(5.0), Some(-4.0), None]);
        // Replayed with its autosave ahead of the row, which isn't paired with the row before.
        game.save(596, 3, 40);
        assert_eq!(game.gold(), [Some(5.0), Some(-4.0), None]);
        game.log(600, 3, 60);
        assert_eq!(game.gold(), [Some(5.0), Some(-4.0), Some(34.0)]);
        game.save(696, 3, 41);
        assert_eq!(game.gold(), [Some(5.0), Some(-4.0), Some(34.0)]);
        // The new row arrives in two pieces.
        let next = row(3, "CIVILIZATION_ENGLAND", 70);
        game.append(700, &next[..10]);
        assert_eq!(game.gold(), [Some(5.0), Some(-4.0), Some(34.0)]);
        game.append(701, &next[10..]);
        assert_eq!(game.gold(), [Some(5.0), Some(-4.0), Some(43.0)]);
        // Back two turns. The rewound turn waits too, whichever old save is newest.
        game.log(900, 2, 80);
        assert_eq!(game.gold(), [Some(5.0), None]);
        fs::remove_file(game.path("AutoSave_0003")).unwrap();
        assert_eq!(game.gold(), [Some(5.0), None]);
        game.save(996, 2, 25);
        game.log(1000, 2, 81);
        assert_eq!(game.gold(), [Some(5.0), Some(70.0)]);
    }

    #[test]
    fn a_new_log_drops_what_was_known() {
        let mut game = Game::new();
        game.save(96, 1, 3);
        game.log(100, 1, 1);
        game.tick();
        game.save(196, 2, 4);
        game.log(200, 2, 2);
        assert_eq!(game.gold(), [Some(12.0), Some(12.0)]);
        // Civ restarts and starts the log over.
        game.new_log(500);
        game.log(501, 2, 30);
        assert_eq!(game.gold(), [None]);
        game.save(596, 3, 9);
        assert_eq!(game.gold(), [None]);
        game.log(600, 3, 31);
        assert_eq!(game.gold(), [None, Some(36.0)]);
        // The log is gone for a moment.
        fs::remove_file(game.stats()).unwrap();
        assert_eq!(game.gold(), []);
        game.new_log(900);
        game.log(901, 3, 50);
        assert_eq!(game.gold(), [None]);
    }

    #[test]
    fn a_save_is_read_again_only_after_a_failed_read_or_a_change() {
        let mut game = Game::new();
        let save = synthetic::save(&header_entries(1), 0, 3);
        let parsed = |game: &Game| game.reader.save.as_ref().map(|save| save.3.is_some());
        game.log(100, 1, 1);
        game.write(96, "AutoSave_0001", &vec![0; save.len()]);
        game.tick();
        assert_eq!(parsed(&game), Some(false));
        game.write(96, "AutoSave_0001", &save);
        game.tick();
        assert_eq!(parsed(&game), Some(false));
        Game::written(&game.path("AutoSave_0001"), 97);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let path = game.path("AutoSave_0001");
            let locked = OpenOptions::new().read(true).share_mode(0).open(path);
            game.tick();
            assert_eq!(parsed(&game), None);
            drop(locked.unwrap());
        }
        assert_eq!(game.gold(), [Some(12.0)]);
    }

    #[test]
    #[ignore = "reads Civ's own logs and autosaves on this computer"]
    fn reads_this_computers_game() {
        let logs = super::super::civ_logs::CivLogs::default_source().unwrap();
        let mut reader = LivePaceReader::new(logs);
        let pace = reader
            .tick(
                &autosave_folders(&[]),
                &LocalSeat {
                    steam_id: steam_id(),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        let last = pace.rows.last();
        eprintln!(
            "{:?} {:?} {} rows, last {:?}",
            pace.status,
            pace.leader,
            pace.rows.len(),
            last
        );
    }

    #[test]
    fn matches_the_shared_pace_fixture() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let dir = root.join("../../../packages/civup-analyzer/fixtures/pace");
        let mut tail = StatsTail::default();
        tail.feed(&fs::read(dir.join(STATS_FILE)).unwrap());
        let expected: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join("expected.json")).unwrap()).unwrap();
        let rows = expected.as_array().unwrap();
        let actual = tail.rows_for("CIVILIZATION_ALPHA", (0, 1));
        assert!(!rows.is_empty());
        assert_eq!(actual.len(), rows.len());
        for (row, want) in actual.iter().zip(rows) {
            assert_eq!(want["slot"], 0);
            assert_eq!(want["turn"], row.turn);
            let metrics = want["metrics"].as_object().unwrap();
            assert_eq!(row.metrics.len(), metrics.len());
            for (metric, value) in metrics {
                assert_eq!(
                    row.metrics.get(metric.as_str()).copied(),
                    value.as_f64(),
                    "{metric}"
                );
            }
        }
    }

    #[test]
    fn matches_multi_player_fixture() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/companion/fixtures/pace");
        let mut tail = StatsTail::default();
        tail.feed(&fs::read(dir.join(STATS_FILE)).unwrap());
        let expected: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join("expected.json")).unwrap()).unwrap();
        let rows = expected
            .get("rows")
            .and_then(|rows| rows.as_array())
            .expect("expected.json has rows");
        let mut compared = 0;
        for want in rows {
            let Some(civ) = want.get("civilization").and_then(|v| v.as_str()) else {
                continue;
            };
            let turn = want["turn"].as_u64().unwrap() as u32;
            let got = tail
                .rows_for(civ, (0, 1))
                .into_iter()
                .find(|row| row.turn == turn)
                .unwrap_or_else(|| panic!("{civ} turn {turn} is missing"));
            for (metric, value) in want["metrics"].as_object().unwrap() {
                assert_eq!(
                    got.metrics.get(metric.as_str()).copied(),
                    value.as_f64(),
                    "{civ} turn {turn} {metric}"
                );
            }
            compared += 1;
        }
        assert!(compared > 0, "the fixture names each row's civilization");
    }
}
