//! The Saves page: keeps the store's index of games up to date and acts on one game.
use super::{
    actor::Actor, actor::Recorder, analysis, automatic_recording, components::Busy, http::Lease,
};
use super::{intent, model::now_ms, model::CaptureContext, save_header, upload};
use super::{Companion, ExportActive, Failure, Result};
use civup_native::{AnalysisFacts, CaptureStore, Game, Player, SaveFacts};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs::File,
    io::{self, Seek},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};

const ANALYSIS_LIMIT: u64 = 64 * 1024 * 1024;
const PACK_LIMIT: u64 = 512 * 1024 * 1024;
const MAX_SAVES: usize = 512;
const INDEX_BUDGET: Duration = Duration::from_millis(20);
/// How much older than a save the server's "no match" may be and still be about it.
const OVER_SLACK_MS: u64 = 60_000;

/// The CivUp match an account is still playing, whose opponents must not be shown.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Live {
    /// Only this account's "no match" ends it.
    account: Option<String>,
    ids: Vec<String>,
    /// Saves written from then on may belong to it.
    after: Option<u64>,
}

impl Live {
    fn of(context: &CaptureContext) -> Self {
        Self {
            account: context.account_id.clone(),
            ids: context
                .match_id
                .iter()
                .chain([&context.session_id])
                .cloned()
                .collect(),
            after: context.save_window.as_ref().map(|window| window.after),
        }
    }

    /// What the server's answer says is being played. None when it says nothing new.
    pub(super) fn heard(answer: &Value) -> Option<Option<Self>> {
        let window = &answer["saveWindow"];
        let live = match answer["status"].as_str() {
            Some("associated") => answer["phase"] == "active",
            Some("awaiting-host") => window["before"].is_null(),
            Some("unavailable") if answer["reason"] == "match-changing" => return None,
            _ => false,
        };
        Some(live.then(|| {
            Self {
                account: None,
                ids: ["matchId", "sessionId"]
                    .iter()
                    .filter_map(|key| answer[*key].as_str().map(str::to_owned))
                    .collect(),
                after: window["after"].as_u64(),
            }
        }))
    }

    pub(super) fn includes(&self, id: &str) -> bool {
        self.ids.iter().any(|key| key == id)
    }
    fn covers(&self, matches: &[String], at: u64) -> bool {
        matches.iter().any(|id| self.ids.contains(id))
            || self.after.is_some_and(|after| at >= after)
    }
}

/// Whether anyone else may have played. A save that can't be read may have others in it.
fn others(players: &[Player]) -> bool {
    players.is_empty() || players.iter().filter(|p| p.human != Some(false)).count() > 1
}

#[derive(PartialEq, Default)]
struct Shown {
    opened: u64,
    changes: u64,
    reading: bool,
    playing: Option<i64>,
    running: BTreeSet<String>,
    failed: BTreeSet<String>,
    live: Option<Live>,
    civ: (Option<u64>, bool),
    /// The server's last "no match" covers the newest game.
    over: bool,
}

type Parsed = Arc<Mutex<Option<(String, u64, Option<AnalysisFacts>)>>>;

pub(super) struct List {
    pub revision: u64,
    shown: Shown,
    told: Instant,
    pub opened: u64,
    pub index_at: Instant,
    analyses_at: Instant,
    analyses_left: bool,
    parsing: bool,
    parsed: Parsed,
    /// Analysis files that can't be read, by the version that failed.
    unreadable: HashSet<(String, u64)>,
    pub closed_at: Option<u64>,
    pub(super) live: Option<Live>,
    /// When the server last said this account is in no match.
    over: Option<u64>,
    pub playing: Option<i64>,
    /// When the running Civ started.
    pub(super) civ_since: Option<u64>,
    /// Civ has left the game it was in.
    out: bool,
}

impl Default for List {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            revision: 0,
            shown: Shown::default(),
            told: now,
            opened: 0,
            index_at: now,
            analyses_at: now,
            analyses_left: false,
            parsing: false,
            parsed: Parsed::default(),
            unreadable: HashSet::new(),
            closed_at: None,
            live: None,
            over: None,
            playing: None,
            civ_since: None,
            out: false,
        }
    }
}

impl List {
    /// What a match's own context says when it is linked or asked about again.
    pub(super) fn follow(&mut self, context: &CaptureContext) {
        let same = self
            .live
            .as_ref()
            .is_some_and(|live| live.ids.contains(&context.session_id));
        match context.phase.as_deref() {
            Some("active") if !same => self.live = Some(Live::of(context)),
            Some("reported") if same => {
                self.live = None;
                self.over = Some(now_ms());
            }
            _ => {}
        }
    }

    /// The game Civ is in now is the one saved last, if that was since Civ started.
    pub(super) fn follow_playing(
        &mut self,
        store: Option<&CaptureStore>,
        civ_since: Option<u64>,
        out: bool,
    ) {
        (self.civ_since, self.out) = (civ_since, out);
        self.playing = civ_since.filter(|_| !out).and_then(|since| {
            let (game, at) = store?.newest_game().ok()??;
            (at >= since).then_some(game)
        });
    }
}

pub(super) fn save_facts(header: Option<save_header::SaveHeader>) -> SaveFacts {
    let Some(header) = header else {
        return SaveFacts::default();
    };
    SaveFacts {
        turn: header.turn,
        seeds: header.seeds[0].zip(header.seeds[1]).map(Into::into),
        players: header
            .players
            .into_iter()
            .map(|player| Player {
                slot: player.slot,
                name: player.name,
                leader: player.leader,
                civilization: Some(player.civilization),
                team: None,
                human: player.human,
                steam_id: player.steam_id,
            })
            .collect(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Analysis {
    newest_save_at: Option<u64>,
    report: Report,
    #[serde(default)]
    builds: BTreeMap<u8, Value>,
}
#[derive(Deserialize)]
struct Report {
    #[serde(default)]
    contexts: Vec<Context>,
    #[serde(default)]
    captures: Vec<Capture>,
    #[serde(default)]
    coverage: Coverage,
    #[serde(default)]
    players: Vec<Seat>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    map_file: Option<String>,
    game_random_seed: Option<i64>,
    map_random_seed: Option<i64>,
}
#[derive(Deserialize)]
struct Capture {
    sha256: Option<String>,
}
#[derive(Deserialize, Default)]
struct Coverage {
    #[serde(default)]
    turns: Vec<u32>,
}
#[derive(Deserialize)]
struct Seat {
    slot: u8,
    classification: String,
    #[serde(default)]
    identities: Vec<Identity>,
}
#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
struct Identity {
    team: Option<i64>,
    player_name: Option<String>,
    leader: Option<String>,
    civilization: Option<String>,
    is_human: Option<bool>,
    observed_steam_id: Option<String>,
}

/// What the list keeps of an analysis file. `made` stands in for a time the report lacks.
pub(super) fn read_facts(path: &Path, made: u64) -> Option<AnalysisFacts> {
    let analysis: Analysis = super::model::load(path, ANALYSIS_LIMIT)?;
    let report = analysis.report;
    Some(AnalysisFacts {
        hashes: report
            .captures
            .into_iter()
            .filter_map(|c| c.sha256)
            .collect(),
        seeds: report.contexts.iter().find_map(|context| {
            // The report may hold a seed as a signed number.
            Some([
                context.game_random_seed? as u32,
                context.map_random_seed? as u32,
            ])
        }),
        at: analysis.newest_save_at.unwrap_or(made),
        turn: report.coverage.turns.last().copied(),
        map_file: report.contexts.into_iter().find_map(|c| c.map_file),
        players: report
            .players
            .into_iter()
            .filter(|seat| seat.classification == "major")
            .map(|seat| {
                let last = seat.identities.last().cloned().unwrap_or_default();
                Player {
                    slot: seat.slot,
                    name: last.player_name,
                    leader: last.leader,
                    civilization: last.civilization,
                    team: last.team,
                    human: last.is_human,
                    steam_id: last.observed_steam_id.and_then(|id| id.parse().ok()),
                }
            })
            .collect(),
        builds: analysis.builds,
    })
}

fn saved_game(
    game: Game,
    me: Option<u64>,
    playing: Option<i64>,
    hidden: bool,
    running: &HashSet<i64>,
    failed: &HashSet<i64>,
) -> Value {
    let analysis = game.analysis.filter(|_| !hidden);
    let state = if hidden {
        "none"
    } else if running.contains(&game.id) {
        "running"
    } else if analysis.is_some() {
        "done"
    } else if failed.contains(&game.id) {
        "failed"
    } else {
        "none"
    };
    let mut humans = game.players.iter().filter(|p| p.human == Some(true));
    let only = match (humans.next(), humans.next()) {
        (Some(player), None) => Some(player.slot),
        _ => None,
    };
    let own = game
        .players
        .iter()
        .find(|p| me.is_some() && p.steam_id == me)
        .map(|p| p.slot)
        .or(only);
    let players: Vec<_> = game
        .players
        .iter()
        .map(|p| {
            json!({"slot":p.slot,"name":p.name,"leader":p.leader,"civilization":p.civilization,
                "team":p.team.filter(|_| !hidden)})
        })
        .collect();
    json!({
        "id": game.id.to_string(),
        "at": game.at,
        "turn": game.turn,
        "mapFile": analysis.as_ref().and_then(|(_, facts)| facts.map_file.as_ref()),
        "playing": playing == Some(game.id),
        "name": game.name,
        "saves": game.saves,
        "reviewId": analysis.as_ref().map(|(id, _)| id),
        "analysis": state,
        "matchIds": game.match_ids,
        "outside": game.match_ids.is_empty() && (game.outside || !others(&game.players)),
        "practice": game.practice,
        "players": players,
        "self": own,
        "build": analysis.as_ref().and_then(|(_, facts)| facts.builds.get(&own?)),
    })
}

pub(super) fn stored_facts(root: &Path, id: &str) -> Result<AnalysisFacts> {
    let path = analysis::directory(root).join(format!("{id}.json"));
    analysis::stamp(&path)
        .and_then(|stamp| read_facts(&path, stamp))
        .ok_or_else(|| Failure::new("bundle_incomplete"))
}

fn missing() -> Failure {
    Failure::new("recording_missing")
}

impl Recorder {
    /// Puts copied saves and written analyses into the index, a little at a time.
    pub(super) fn index_step(&mut self) {
        let running = self.cadence.running() == Some(true);
        if let Err(error) = self
            .index_saves(running)
            .and_then(|_| self.index_analyses(running))
        {
            self.error = Some(error);
        }
        let waiting = self.reading_saves();
        self.list.index_at = Instant::now()
            + match (waiting, running) {
                (false, _) => Duration::from_millis(500),
                (true, false) => Duration::from_millis(100),
                (true, true) => Duration::from_secs(1),
            };
    }

    pub(super) fn reading_saves(&self) -> bool {
        self.list.analyses_left || self.store.as_ref().is_some_and(CaptureStore::reading)
    }

    fn index_saves(&mut self, running: bool) -> Result<()> {
        let closed_at = self.list.closed_at;
        let Some(store) = &mut self.store else {
            return Ok(());
        };
        let started = Instant::now();
        loop {
            // One at a time while Civ runs, so that the overlay isn't kept waiting.
            let unindexed = store.unindexed(if running { 1 } else { 8 })?;
            let new = !unindexed.is_empty();
            let mut saves: Vec<_> = unindexed.into_iter().map(|(hash, _)| hash).collect();
            // Saves indexed by an earlier version, once Civ is closed.
            if !new && !running {
                saves = store.uncounted(8)?;
            }
            if saves.is_empty() {
                return Ok(());
            }
            let facts: Vec<_> = saves
                .into_iter()
                .map(|hash| {
                    let header = super::automatic_recording::head(store, &hash)
                        .ok()
                        .and_then(|bytes| save_header::parse(&bytes));
                    (hash, save_facts(header))
                })
                .collect();
            if new {
                store.index_saves(&facts, closed_at)?;
            } else {
                store.count_humans(&facts)?;
            }
            if running || started.elapsed() > INDEX_BUDGET {
                return Ok(());
            }
        }
    }

    /// Reads one new or changed analysis file at a time, away from this thread.
    pub(super) fn index_analyses(&mut self, running: bool) -> Result<()> {
        let parsed = self
            .list
            .parsed
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some((id, stamp, facts)) = parsed {
            self.list.parsing = false;
            match (facts, &mut self.store) {
                (Some(facts), Some(store)) => store.index_analysis(&id, stamp, &facts)?,
                (None, _) => {
                    self.list.unreadable.insert((id, stamp));
                }
                (Some(_), None) => {}
            }
        } else if self.list.parsing
            || (!self.list.analyses_left && Instant::now() < self.list.analyses_at)
        {
            return Ok(());
        }
        let Some(store) = &mut self.store else {
            return Ok(());
        };
        self.list.analyses_at = Instant::now() + Duration::from_secs(if running { 10 } else { 2 });
        let mut known = store.analysis_stamps()?;
        let mut next = None;
        for row in analysis::list(&self.root) {
            let (Some(id), Some(stamp)) = (row["id"].as_str(), row["at"].as_u64()) else {
                continue;
            };
            if known.remove(id) != Some(stamp)
                && next.is_none()
                && !self.list.unreadable.contains(&(id.to_owned(), stamp))
            {
                next = Some((id.to_owned(), stamp));
            }
        }
        for id in known.keys() {
            store.drop_analysis(id)?;
        }
        self.list.analyses_left = next.is_some();
        if let Some((id, stamp)) = next {
            self.list.parsing = true;
            let path = analysis::directory(&self.root).join(format!("{id}.json"));
            let slot = self.list.parsed.clone();
            std::thread::spawn(move || {
                let facts = read_facts(&path, stamp);
                if let Ok(mut slot) = slot.lock() {
                    *slot = Some((id, stamp, facts));
                }
            });
        }
        Ok(())
    }

    /// Tells the page to read the list again when what it shows has changed.
    pub(super) fn list_changed(&mut self) {
        let reading = self.reading_saves();
        let (running, failed) = self.practice.analysing.keys();
        let newest = self
            .list
            .civ_since
            .and_then(|_| self.store.as_ref()?.newest_game().ok()?);
        let shown = Shown {
            opened: self.list.opened,
            changes: self.store.as_ref().map_or(0, CaptureStore::changes),
            reading,
            playing: self.list.playing,
            civ: (self.list.civ_since, self.list.out),
            running,
            failed,
            live: self.list.live.clone(),
            over: newest
                .zip(self.list.over)
                .is_some_and(|((_, at), over)| over + OVER_SLACK_MS >= at),
        };
        // Older saves go in many steps, which the page needn't follow one by one.
        if shown == self.list.shown
            || (reading && self.list.told.elapsed() < Duration::from_secs(1))
        {
            return;
        }
        self.list.shown = shown;
        self.list.told = Instant::now();
        self.list.revision += 1;
        if let Some(app) = &self.app {
            let _ = app.emit("companion-changed", json!({}));
        }
    }

    /// Takes in the server's answer about an account's match.
    pub(super) fn heard(&mut self, account: &str, answer: &Value) {
        let another = self
            .list
            .live
            .as_ref()
            .and_then(|live| live.account.as_deref())
            .is_some_and(|theirs| theirs != account);
        match Live::heard(answer) {
            None => return,
            Some(Some(live)) => {
                self.list.live = Some(Live {
                    account: Some(account.into()),
                    ..live
                });
                return;
            }
            Some(None) if another => return,
            Some(None) => {
                self.list.live = None;
                self.list.over = Some(now_ms());
            }
        }
        if answer.is_null() {
            if let Some(store) = &mut self.store {
                if let Err(error) = store.mark_outside(now_ms().saturating_sub(OVER_SLACK_MS)) {
                    self.error = Some(error.into());
                }
            }
        }
    }

    /// Whether showing this game's opponents would reveal them in a match being played: a known
    /// CivUp match, or one saved since Civ started until the server says it is over.
    fn hidden(&self, matches: &[String], players: &[Player], at: u64) -> bool {
        let live = self.list.live.as_ref();
        others(players)
            && (live.is_some_and(|live| live.covers(matches, at))
                || (!self.list.out
                    && self.list.civ_since.is_some_and(|since| at >= since)
                    && self.list.over.is_none_or(|over| over + OVER_SLACK_MS < at)))
    }

    fn allow(&self, matches: &[String], players: &[Player], at: u64) -> Result<()> {
        if self.hidden(matches, players, at) {
            return Err(Failure::new("game_not_completed"));
        }
        Ok(())
    }

    /// The same by what an analysis says, which may be of a game that is listed.
    fn allow_facts(&self, facts: &AnalysisFacts) -> Result<()> {
        let (mut matches, mut at) = (Vec::new(), facts.at);
        if let Some(store) = &self.store {
            matches = store.matches_for(&facts.hashes, facts.seeds)?;
            let game = store.find_game(&facts.hashes, facts.seeds, &facts.players)?;
            if let Some(found) = game.map(|game| store.game(game)).transpose()?.flatten() {
                at = at.max(found.at);
                matches.extend(found.match_ids);
            }
        }
        self.allow(&matches, &facts.players, at)
    }

    /// Civ's logs cover the game it is in, so they go along only when that shows nothing.
    fn logs_allowed(&mut self) -> Result<bool> {
        if self.list.live.is_some() {
            return Ok(false);
        }
        let Some(game) = self.list.playing else {
            return Ok(true);
        };
        let found = self.store()?.game(game)?;
        Ok(found.is_none_or(|found| !self.hidden(&found.match_ids, &found.players, found.at)))
    }

    /// One save of each game that must stay: the one being played, and any that a save there was
    /// no room for continues, while Civ still runs.
    pub(super) fn needed_saves(&self) -> Result<Vec<String>> {
        let Some(store) = &self.store else {
            return Ok(Vec::new());
        };
        let mut games: Vec<_> = self.list.playing.into_iter().collect();
        if let Some(since) = self.list.civ_since {
            let since = UNIX_EPOCH + Duration::from_millis(since);
            for path in store.refused_files() {
                let Ok(file) = File::open(path) else {
                    continue;
                };
                let written = file.metadata().and_then(|meta| meta.modified());
                if !written.is_ok_and(|at| at >= since) {
                    continue;
                }
                let header = automatic_recording::read_head(&file)
                    .ok()
                    .and_then(|bytes| save_header::parse(&bytes));
                let facts = save_facts(header);
                games.extend(store.find_game(&[], facts.seeds, &facts.players)?);
            }
        }
        let mut saves = Vec::new();
        for game in games {
            saves.extend(store.game_saves(game)?.into_iter().next().map(|s| s.hash));
        }
        Ok(saves)
    }

    fn games_of(&mut self, hashes: &BTreeSet<String>) -> Result<HashSet<i64>> {
        let store = self.store()?;
        let mut games = HashSet::new();
        for hash in hashes {
            games.extend(store.game_of(hash)?);
        }
        Ok(games)
    }

    pub(super) fn games(&mut self, limit: usize) -> Result<Value> {
        let (running, failed) = self.practice.analysing.keys();
        let (running, failed) = (self.games_of(&running)?, self.games_of(&failed)?);
        let playing = self.list.playing;
        let reading = self.reading_saves();
        let me = super::live_pace::steam_id();
        let (games, total) = self.store()?.games(limit.clamp(1, 1000), playing)?;
        let games: Vec<_> = games
            .into_iter()
            .map(|game| {
                let hidden = self.hidden(&game.match_ids, &game.players, game.at);
                saved_game(game, me, playing, hidden, &running, &failed)
            })
            .collect();
        Ok(json!({"games":games,"total":total,"reading":reading}))
    }

    /// Refuses to open a review of the match still being played.
    pub(super) fn allow_review(&mut self, id: &str) -> Result<()> {
        if self.list.live.is_none() && self.list.civ_since.is_none() {
            return Ok(());
        }
        if let Some(store) = &self.store {
            if let Some(game) = store.game_of_analysis(id)? {
                if let Some(game) = store.game(game)? {
                    return self.allow(&game.match_ids, &game.players, game.at);
                }
            }
        }
        // Not indexed yet, so the file has to say. One that is gone fails where it is read.
        if !analysis::directory(&self.root)
            .join(format!("{id}.json"))
            .exists()
        {
            return Ok(());
        }
        self.allow_facts(&stored_facts(&self.root, id)?)
    }

    /// The CivUp matches an analysed game was linked to.
    pub(super) fn matches_of_analysis(&self, id: &str) -> Vec<String> {
        self.store
            .as_ref()
            .and_then(|store| store.game(store.game_of_analysis(id).ok()??).ok()?)
            .map(|game| game.match_ids)
            .unwrap_or_default()
    }

    pub(super) fn saves_of(&mut self, game: i64) -> Result<Vec<civup_native::GameSave>> {
        let saves = self.store()?.game_saves(game)?;
        if saves.is_empty() {
            return Err(missing());
        }
        Ok(saves)
    }

    /// A game's saves oldest first, opened so that nothing drops them, and the newest one's hash.
    fn open_saves(&mut self, game: i64) -> Result<(String, Vec<Opened>)> {
        let saves = self.saves_of(game)?;
        let newest = saves[0].hash.clone();
        let store = self.store()?;
        let mut bad = Vec::new();
        let opened = saves
            .into_iter()
            .rev()
            .filter_map(|save| match store.open_export(&save.hash) {
                Ok(lease) => Some(Ok((lease, save.turn, save.at))),
                Err(civup_native::Error::ExportSourceChanged) => {
                    bad.push(save.turn);
                    None
                }
                Err(civup_native::Error::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
                    bad.push(save.turn);
                    None
                }
                Err(error) => Some(Err(Failure::from(error))),
            })
            .collect::<Result<Vec<_>>>()?;
        if !bad.is_empty() {
            store.mark_damaged(game)?;
            return Err(damaged(bad));
        }
        Ok((newest, opened))
    }

    fn analysis_saves(&mut self, game: i64) -> Result<(String, Vec<Opened>)> {
        let found = self.store()?.game(game)?.ok_or_else(missing)?;
        self.allow(&found.match_ids, &found.players, found.at)?;
        self.open_saves(game)
    }

    /// Keeps the analyses of added files, except those of the match still being played.
    /// Returns the newest kept one's id.
    fn keep_added(&mut self, id: &str, outputs: Vec<(PathBuf, AnalysisFacts)>) -> Result<String> {
        let dir = analysis::directory(&self.root);
        let mut newest: Option<(u64, String)> = None;
        let mut refused = missing();
        for (i, (path, facts)) in outputs.into_iter().enumerate() {
            if let Err(error) = self.allow_facts(&facts) {
                refused = error;
                continue;
            }
            let id = analysis::part_id(id, i);
            analysis::store_analysis(&path, &dir, &id)?;
            self.index_stored(&id, &facts)?;
            if newest.as_ref().is_none_or(|(at, _)| facts.at > *at) {
                newest = Some((facts.at, id));
            }
        }
        newest.map(|(_, id)| id).ok_or(refused)
    }

    /// Indexes an analysis just written, so that the next list has it.
    pub(super) fn index_stored(&mut self, id: &str, facts: &AnalysisFacts) -> Result<()> {
        let path = analysis::directory(&self.root).join(format!("{id}.json"));
        let Some(stamp) = analysis::stamp(&path) else {
            return Err(Failure::new("bundle_incomplete"));
        };
        Ok(self.store()?.index_analysis(id, stamp, facts)?)
    }

    /// Checks everything before removing anything.
    pub(super) fn delete_game(&mut self, game: i64) -> Result<()> {
        let roots = self.upload_roots()?;
        let running = self.practice.analysing.keys().0;
        let running = self.games_of(&running)?;
        let store = self.store()?;
        if store.game(game)?.is_none() {
            return Err(missing());
        }
        let hashes: HashSet<_> = store
            .game_saves(game)?
            .into_iter()
            .map(|s| s.hash)
            .collect();
        if self.list.playing == Some(game) {
            return Err(Failure::new("game_not_completed"));
        }
        if running.contains(&game) {
            return Err(Failure::new("recorder_busy"));
        }
        // A moderator's request holds its game, and so does one that can't be read.
        let asked = analysis::wanted(&self.root)
            .is_none_or(|wanted| wanted.iter().any(|hash| hashes.contains(hash)));
        if !hashes.is_empty() && (asked || super::receipt_store::protection(&roots, Some(&hashes))?)
        {
            return Err(Failure::new("recording_pinned"));
        }
        self.store()?.delete_game(game)?;
        self.forget_full();
        Ok(())
    }
}

#[cfg(test)]
impl Recorder {
    /// Deletes the game a save is in.
    pub(super) fn delete_saved(&mut self, hash: &str) -> Result<()> {
        self.index_step();
        let game = self.store()?.game_of(hash)?.ok_or_else(missing)?;
        self.delete_game(game)
    }
}

type Opened = (civup_native::ExportLease, Option<u32>, u64);

fn damaged(turns: Vec<Option<u32>>) -> Failure {
    Failure {
        turns: turns.into_iter().flatten().collect(),
        ..Failure::new("save_damaged")
    }
}

/// Each save rebuilt and checked, or the turns of those that are damaged.
fn whole(saves: &[Opened]) -> Result<Vec<&File>> {
    let (mut files, mut bad) = (Vec::new(), Vec::new());
    for (lease, turn, _) in saves {
        match lease.file() {
            Ok(file) => files.push(file),
            Err(civup_native::Error::ExportSourceChanged) => bad.push(*turn),
            Err(error) => return Err(error.into()),
        }
    }
    match bad.is_empty() {
        true => Ok(files),
        false => Err(damaged(bad)),
    }
}

/// A game found to be damaged is never removed to make room.
async fn note_damage<T>(actor: &Actor, game: i64, done: &Result<T>) {
    let codes = ["save_damaged", "log_damaged"];
    if matches!(done, Err(error) if codes.contains(&error.code.as_str())) {
        let noted = actor
            .call(move |r| Ok(r.store()?.mark_damaged(game)?))
            .await;
        if let Err(error) = noted {
            eprintln!("[companion:games] {}", error.code);
        }
    }
}

/// Writes the saves and Civ's logs into one ZIP, keeping when each save was written. There is
/// no ZIP unless all of them are whole, and a ZIP already there stays.
fn export(
    saves: Vec<Opened>,
    logs: &Path,
    destination: &Path,
    cancelled: impl Fn() -> bool,
) -> Result<()> {
    let failed = |e: io::Error| Failure::diagnostic("storage_failed", e);
    let parent = destination
        .parent()
        .ok_or_else(|| Failure::new("storage_failed"))?;
    let output = tempfile::NamedTempFile::new_in(parent).map_err(failed)?;
    let mut zip = zip::ZipWriter::new(output.as_file());
    let newest = saves.last().map_or(0, |(_, _, at)| *at);
    let mut bad_log = false;
    let files = whole(&saves)?;
    for (i, ((_, turn, at), mut file)) in saves.iter().zip(files).enumerate() {
        if cancelled() {
            return Err(Failure::new("export_cancelled"));
        }
        file.rewind().map_err(failed)?;
        let turn = turn.map_or_else(String::new, |turn| format!("_turn{turn}"));
        let options = analysis::zip_options_at(u32::try_from(at / 1000).ok())?;
        zip.start_file(format!("{:04}{turn}.Civ6Save", i + 1), options)
            .map_err(|e| Failure::diagnostic("storage_failed", e))?;
        io::copy(&mut file, &mut zip).map_err(failed)?;
    }
    for name in civup_native::log_names(logs)? {
        if cancelled() {
            return Err(Failure::new("export_cancelled"));
        }
        let options = analysis::zip_options_at(u32::try_from(newest / 1000).ok())?;
        let mut log = match civup_native::open_log(&logs.join(&name)) {
            Ok(log) => log,
            Err(civup_native::Error::ExportSourceChanged) => {
                bad_log = true;
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        zip.start_file(format!("logs/{name}"), options)
            .map_err(|e| Failure::diagnostic("storage_failed", e))?;
        io::copy(&mut log, &mut zip).map_err(failed)?;
    }
    if bad_log {
        return Err(Failure::new("log_damaged"));
    }
    zip.finish()
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    if cancelled() {
        return Err(Failure::new("export_cancelled"));
    }
    output.as_file().sync_all().map_err(failed)?;
    let stem = destination
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy();
    let mut output = output;
    let mut taken = destination.to_owned();
    for n in 2.. {
        match output.persist_noclobber(&taken) {
            Ok(_) => break,
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => output = e.file,
            Err(e) => return Err(failed(e.error)),
        }
        taken = destination.with_file_name(format!("{stem} ({n}).zip"));
    }
    Ok(())
}

/// The ZIP to analyse for what was picked: a folder, one ZIP, or saves. Civ's logs are left out of
/// a folder while a match is being played, since they cover it.
fn gather(picked: &[PathBuf], folder: bool, logs: bool, temp: &Path) -> Result<PathBuf> {
    let failed = |e: io::Error| Failure::diagnostic("bundle_failed", e);
    let is = |path: &Path, extension: &str| {
        path.extension()
            .is_some_and(|e| e.eq_ignore_ascii_case(extension))
    };
    let packed = temp.join("added.zip");
    let [first, rest @ ..] = picked else {
        return Err(missing());
    };
    if folder {
        if !first.symlink_metadata().map_err(failed)?.is_dir() {
            return Err(missing());
        }
        analysis::pack_folder(first, &packed, logs)?;
        return Ok(packed);
    }
    if picked.len() > MAX_SAVES {
        return Err(Failure::new("upload_limit"));
    }
    let zipped = rest.is_empty() && is(first, "zip");
    let mut left = PACK_LIMIT;
    for path in picked {
        let meta = path.symlink_metadata().map_err(failed)?;
        if !meta.is_file() || !(zipped || is(path, "Civ6Save")) {
            return Err(missing());
        }
        left = left
            .checked_sub(meta.len())
            .ok_or_else(|| Failure::new("upload_limit"))?;
    }
    if zipped {
        return Ok(first.clone());
    }
    let mut zip = zip::ZipWriter::new(File::create(&packed).map_err(failed)?);
    for (i, path) in picked.iter().enumerate() {
        let mut file = File::open(path).map_err(failed)?;
        let options = analysis::zip_options(&file.metadata().map_err(failed)?)?;
        zip.start_file(format!("{i}.Civ6Save"), options)
            .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        io::copy(&mut file, &mut zip).map_err(failed)?;
    }
    zip.finish()
        .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
    Ok(packed)
}

fn game_id(id: &str) -> Result<i64> {
    id.parse().map_err(|_| missing())
}

/// Asks the server what this account is playing now. Without an answer, what is known stays.
async fn ask_live(app: &tauri::AppHandle) {
    let asked = async {
        let lease = Lease::capture(app)?;
        let (account, _) = upload::identity(&lease).await?;
        let answer = lease
            .send(
                reqwest::Method::GET,
                "/api/games/current-capture-context",
                None,
                None,
            )
            .await?;
        app.state::<Companion>()
            .actor
            .call(move |r| {
                r.heard(&account, &answer);
                Ok(())
            })
            .await
    };
    if let Err(error) = asked.await {
        eprintln!("[companion:games] {}", error.code);
    }
}

fn busy(app: &tauri::AppHandle) -> Result<Busy> {
    let state = app.state::<Companion>();
    Busy::admitted(&state.analysis_busy, &state.lifecycle).map_err(|_| Failure::new("upload_busy"))
}

#[tauri::command]
pub async fn companion_games(app: tauri::AppHandle, limit: usize) -> Result<Value> {
    app.state::<Companion>()
        .actor
        .call(move |r| r.games(limit))
        .await
}

#[tauri::command]
pub async fn companion_game_saves(app: tauri::AppHandle, id: String) -> Result<Vec<Value>> {
    let game = game_id(&id)?;
    app.state::<Companion>()
        .actor
        .call(move |r| {
            Ok(r.saves_of(game)?
                .into_iter()
                .map(|save| json!({"id":save.hash,"turn":save.turn,"at":save.at}))
                .collect())
        })
        .await
}

#[tauri::command]
pub async fn companion_analyze_game(app: tauri::AppHandle, id: String) -> Result<String> {
    let game = game_id(&id)?;
    let state = app.state::<Companion>();
    let _priority = Busy::admitted(&state.player_analysis, &state.lifecycle)?;
    let _turn = state.analysis_turn.lock().await;
    let _busy = busy(&app)?;
    ask_live(&app).await;
    let actor = app.state::<Companion>().actor.clone();
    let (newest, saves, root, running, _hold) = actor
        .call(move |r| {
            let (newest, saves) = r.analysis_saves(game)?;
            let running = r.practice.analysing.start(&newest);
            let hold = r.store()?.hold_game(game);
            Ok((newest, saves, r.root.clone(), running, hold))
        })
        .await?;
    let id = newest.clone();
    let analysing = running.analysing().clone();
    let stored = tauri::async_runtime::spawn_blocking(move || {
        if let Ok(facts) = stored_facts(&root, &id) {
            return Ok(vec![(id, facts)]);
        }
        let files = whole(&saves)?
            .into_iter()
            .map(|file| {
                file.try_clone()
                    .map_err(|e| Failure::diagnostic("bundle_failed", e))
            })
            .collect::<Result<Vec<_>>>()?;
        let logs = root.join("logs").join(game.to_string());
        analysis::local(&root, &id, files, Some(&logs))?
            .into_iter()
            .map(|id| stored_facts(&root, &id).map(|facts| (id, facts)))
            .collect::<Result<Vec<_>>>()
    })
    .await
    .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
    note_damage(&actor, game, &stored).await;
    let done = match stored {
        Ok(analyses) => {
            actor
                .call(move |r| {
                    analyses
                        .iter()
                        .try_for_each(|(id, facts)| r.index_stored(id, facts))
                })
                .await
        }
        Err(error) => Err(error),
    };
    match &done {
        Ok(()) => analysing.succeeded(&newest),
        Err(_) => analysing.failed(&newest, now_ms()),
    }
    drop(running);
    let _ = app.emit("companion-changed", json!({}));
    done.map(|_| newest)
}

/// Shows `adding` while picked files are analysed.
struct Adding(tauri::AppHandle, Arc<AtomicBool>);
impl Adding {
    fn start(app: tauri::AppHandle, flag: Arc<AtomicBool>) -> Self {
        flag.store(true, Ordering::Release);
        let _ = app.emit("companion-changed", json!({}));
        Self(app, flag)
    }
}
impl Drop for Adding {
    fn drop(&mut self) {
        self.1.store(false, Ordering::Release);
        let _ = self.0.emit("companion-changed", json!({}));
    }
}

#[tauri::command]
pub async fn companion_add_game(app: tauri::AppHandle, folder: bool) -> Result<Option<String>> {
    let _busy = busy(&app)?;
    let picker = rfd::AsyncFileDialog::new();
    let picked = if folder {
        picker.pick_folder().await.map(|path| vec![path])
    } else {
        picker
            .add_filter("Civilization VI", &["zip", "Civ6Save"])
            .pick_files()
            .await
    };
    let Some(picked) = picked else {
        return Ok(None);
    };
    let picked: Vec<_> = picked.iter().map(|file| file.path().to_owned()).collect();
    let state = app.state::<Companion>();
    let _adding = Adding::start(app.clone(), state.adding.clone());
    ask_live(&app).await;
    let actor = state.actor.clone();
    let (root, logs) = actor
        .call(|r| {
            // What is added during a move would stay behind in the old folder.
            if r.work.moving.is_some() {
                return Err(Failure::new("recorder_busy"));
            }
            Ok((r.root.clone(), r.logs_allowed()?))
        })
        .await?;
    let mut hash = <sha2::Sha256 as sha2::Digest>::new();
    sha2::Digest::update(&mut hash, now_ms().to_le_bytes());
    for path in &picked {
        sha2::Digest::update(&mut hash, path.as_os_str().as_encoded_bytes());
    }
    let id = format!("{:x}", sha2::Digest::finalize(hash));
    let (temp, outputs) = tauri::async_runtime::spawn_blocking(move || {
        let packed = tempfile::tempdir().map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        let input = gather(&picked, folder, logs, packed.path())?;
        let (temp, outputs) =
            analysis::outputs(&input, &root, analysis::Mode::Local { imported: true })?;
        let outputs = outputs
            .into_iter()
            .map(|path| {
                let facts =
                    read_facts(&path, now_ms()).ok_or_else(|| Failure::new("bundle_incomplete"))?;
                Ok((path, facts))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok::<_, Failure>((temp, outputs))
    })
    .await
    .map_err(|e| Failure::diagnostic("bundle_failed", e))??;
    let kept = actor.call(move |r| r.keep_added(&id, outputs)).await;
    drop(temp);
    kept.map(Some)
}

#[tauri::command]
pub async fn companion_export_game(app: tauri::AppHandle, id: String) -> Result<bool> {
    let game = game_id(&id)?;
    let state = app.state::<Companion>();
    let dialog = Busy::admitted(&state.recording_dialog_busy, &state.lifecycle)
        .map_err(|_| Failure::new("recorder_busy"))?;
    let export_id = intent::opaque_id()?;
    let cancelled = Arc::new(AtomicBool::new(false));
    *state
        .export_active
        .lock()
        .map_err(|_| Failure::new("recorder_busy"))? = Some((export_id.clone(), cancelled.clone()));
    let _active = ExportActive {
        active: state.export_active.clone(),
        id: export_id,
    };
    let (saves, logs, hold) = state
        .actor
        .call(move |r| {
            let logs = r.root.join("logs").join(game.to_string());
            // Nothing may drop the game until the ZIP is written.
            let hold = r.store()?.hold_game(game);
            // An imported game may have nothing but its logs.
            let saves = if r.store()?.game_saves(game)?.is_empty()
                && !civup_native::log_names(&logs)?.is_empty()
            {
                Vec::new()
            } else {
                r.open_saves(game)?.1
            };
            Ok((saves, logs, hold))
        })
        .await?;
    let _ = app.emit("companion-changed", json!({}));
    let Some(destination) = rfd::AsyncFileDialog::new()
        .add_filter("ZIP", &["zip"])
        .set_file_name("recording.zip")
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let path = destination.path().to_path_buf();
    let lifecycle = state.lifecycle.clone();
    let done = tauri::async_runtime::spawn_blocking(move || {
        let (_dialog, _hold) = (dialog, hold);
        export(saves, &logs, &path, || {
            cancelled.load(Ordering::Acquire) || lifecycle.closed()
        })
    })
    .await
    .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    note_damage(&state.actor, game, &done).await;
    done?;
    Ok(true)
}

#[tauri::command]
pub async fn companion_delete_game(app: tauri::AppHandle, id: String) -> Result<()> {
    let game = game_id(&id)?;
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    state.actor.call(move |r| r.delete_game(game)).await
}

#[cfg(test)]
#[path = "games_tests.rs"]
mod tests;
