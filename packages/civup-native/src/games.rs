//! What the Saves page lists: saves grouped into games, with their analyses and match links.
use crate::store::{ours, tag};
use crate::{CaptureStore, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

/// A save written this soon after another without seeds may belong to the same game.
pub(crate) const SAME_GAME_MS: u64 = 20 * 60 * 1000;
/// When a save was written, or when it was copied if that isn't known.
const AT: &str = "COALESCE(a.modified,a.captured)";

/// New tables only, so that an older app still opens the store.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS games(id INTEGER PRIMARY KEY AUTOINCREMENT, seeds TEXT, players TEXT NOT NULL DEFAULT '[]', players_at INTEGER NOT NULL DEFAULT 0, outside INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS games_seeds ON games(seeds);
CREATE TABLE IF NOT EXISTS game_saves(hash TEXT PRIMARY KEY REFERENCES artifacts(hash) ON DELETE CASCADE, game INTEGER NOT NULL, turn INTEGER);
CREATE INDEX IF NOT EXISTS game_saves_game ON game_saves(game);
CREATE TABLE IF NOT EXISTS analyses(id TEXT PRIMARY KEY, game INTEGER NOT NULL, stamp INTEGER NOT NULL, facts TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS analyses_game ON analyses(game);
CREATE TABLE IF NOT EXISTS links(hash TEXT NOT NULL, match_id TEXT NOT NULL, at INTEGER NOT NULL, game INTEGER, PRIMARY KEY(hash,match_id));
CREATE INDEX IF NOT EXISTS links_game ON links(game);
CREATE TABLE IF NOT EXISTS outside_games(game INTEGER NOT NULL, server TEXT NOT NULL, PRIMARY KEY(game,server));
CREATE TABLE IF NOT EXISTS game_names(game INTEGER NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(game,name));
CREATE TABLE IF NOT EXISTS damaged_games(game INTEGER PRIMARY KEY);
";

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Player {
    pub slot: u8,
    pub name: Option<String>,
    pub leader: Option<String>,
    pub civilization: Option<String>,
    pub team: Option<i64>,
    pub human: Option<bool>,
    pub steam_id: Option<u64>,
}

/// What a save's header says.
#[derive(Debug, Default, Clone)]
pub struct SaveFacts {
    pub turn: Option<u32>,
    /// Game and map seed.
    pub seeds: Option<[u32; 2]>,
    pub players: Vec<Player>,
}

/// What the list needs from an analysis, so that it never reads the report.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct AnalysisFacts {
    #[serde(skip)]
    pub hashes: Vec<String>,
    #[serde(skip)]
    pub seeds: Option<[u32; 2]>,
    /// When the newest analysed save was written.
    pub at: u64,
    pub turn: Option<u32>,
    pub map_file: Option<String>,
    pub players: Vec<Player>,
    /// Each seat's build, by slot.
    pub builds: BTreeMap<u8, serde_json::Value>,
}

#[derive(Debug)]
pub struct Game {
    pub id: i64,
    pub at: u64,
    pub turn: Option<u32>,
    pub saves: u64,
    pub players: Vec<Player>,
    /// The server had said this account was in no match when a save arrived.
    pub outside: bool,
    /// Never a CivUp match, and one human in every save.
    pub practice: bool,
    /// Newest link first.
    pub match_ids: Vec<String>,
    /// What an imported game was called.
    pub name: Option<String>,
    /// The newest analysis.
    pub analysis: Option<(String, AnalysisFacts)>,
}

pub struct GameSave {
    pub hash: String,
    pub turn: Option<u32>,
    pub at: u64,
}

fn seed_key(seeds: Option<[u32; 2]>) -> Option<String> {
    seeds.map(|[game, map]| format!("{game}:{map}"))
}

fn players_of(text: &str) -> Vec<Player> {
    serde_json::from_str(text).unwrap_or_default()
}

fn json(value: &impl Serialize) -> Result<String> {
    Ok(serde_json::to_string(value).map_err(std::io::Error::other)?)
}

/// A game with these seeds, unless a seat has another leader in it.
fn seeded(db: &Connection, seeds: &str, players: &[Player]) -> Result<Option<i64>> {
    let mut query = db.prepare("SELECT id,players FROM games WHERE seeds=? ORDER BY id DESC")?;
    let games = query.query_map([seeds], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
    })?;
    for game in games {
        let (id, seated) = game?;
        let other = players_of(&seated).iter().any(|seated| {
            players.iter().any(|player| {
                player.slot == seated.slot
                    && player.leader.is_some()
                    && seated.leader.is_some()
                    && player.leader != seated.leader
            })
        });
        if !other {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Which leader each seat has.
fn leaders(players: &[Player]) -> BTreeSet<(u8, &str)> {
    players
        .iter()
        .filter_map(|player| Some((player.slot, player.leader.as_deref()?)))
        .collect()
}

/// A game with these seeds and the same leaders, so another part of the same game.
fn another_part(db: &Connection, saves: &[(String, SaveFacts)]) -> Result<Option<i64>> {
    for (_, facts) in saves {
        let Some(seeds) = seed_key(facts.seeds) else {
            continue;
        };
        let mut query =
            db.prepare("SELECT id,players FROM games WHERE seeds=? ORDER BY id DESC")?;
        let games = query.query_map([seeds], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        for game in games {
            let (id, seated) = game?;
            let same = leaders(&players_of(&seated)) == leaders(&facts.players);
            if same && !leaders(&facts.players).is_empty() {
                return Ok(Some(id));
            }
        }
    }
    Ok(None)
}

/// Moves what belongs to a game left with no save into the game that took them.
fn merge(db: &Connection, logs: &Path, from: i64, into: i64) -> Result<()> {
    crate::files::move_logs(&logs.join(from.to_string()), &logs.join(into.to_string()))?;
    for sql in [
        "UPDATE analyses SET game=?2 WHERE game=?1",
        "UPDATE links SET game=?2 WHERE game=?1",
        "INSERT OR IGNORE INTO game_names SELECT ?2,name,at FROM game_names WHERE game=?1",
        "INSERT OR IGNORE INTO outside_games SELECT ?2,server FROM outside_games WHERE game=?1",
        "INSERT OR IGNORE INTO damaged_games SELECT ?2 FROM damaged_games WHERE game=?1",
    ] {
        db.execute(sql, params![from, into])?;
    }
    db.execute("DELETE FROM game_names WHERE game=?", [from])?;
    Ok(())
}

/// The game holding any of these saves, else the one with these seeds and leaders.
fn find(
    db: &Connection,
    hashes: &[String],
    seeds: Option<[u32; 2]>,
    players: &[Player],
) -> Result<Option<i64>> {
    let holding = db
        .query_row(
            "SELECT game FROM game_saves WHERE hash IN (SELECT value FROM json_each(?)) LIMIT 1",
            [json(&hashes)?],
            |r| r.get(0),
        )
        .optional()?;
    match (holding, seed_key(seeds)) {
        (None, Some(seeds)) => seeded(db, &seeds, players),
        (holding, _) => Ok(holding),
    }
}

fn new_game(db: &Connection, seeds: Option<&str>) -> Result<i64> {
    db.execute("INSERT INTO games(seeds) VALUES(?)", [seeds])?;
    Ok(db.last_insert_rowid())
}

/// How many seats a save shows as people, or -1 when that can't be told.
fn humans(players: &[Player]) -> i64 {
    let known: Option<Vec<bool>> = players.iter().map(|player| player.human).collect();
    match known {
        Some(seats) if !seats.is_empty() => seats.iter().filter(|human| **human).count() as i64,
        _ => -1,
    }
}

/// Adds the index, and links what was queued for upload before links were kept.
pub(crate) fn open(db: &Connection) -> Result<()> {
    let linked = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='links')",
        [],
        |r| r.get::<_, bool>(0),
    )?;
    let fill = if linked {
        ""
    } else {
        "INSERT OR IGNORE INTO links(hash,match_id,at) SELECT u.hash,u.session,a.captured
         FROM uploads u JOIN artifacts a ON a.hash=u.hash;"
    };
    db.execute_batch(&format!("BEGIN; {SCHEMA} {fill} COMMIT;"))?;
    let counted =
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('game_saves') WHERE name='humans')";
    if !db.query_row(counted, [], |r| r.get::<_, bool>(0))? {
        db.execute_batch("ALTER TABLE game_saves ADD COLUMN humans INTEGER")?;
    }
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS game_saves_uncounted ON game_saves(hash) WHERE humans IS NULL",
    )?;
    prune(db)?;
    Ok(())
}

/// Returns how many saves it added.
fn index_save(
    db: &Connection,
    hash: &str,
    facts: &SaveFacts,
    closed_at: Option<u64>,
) -> Result<u64> {
    let at = db
        .query_row(
            &format!(
                "SELECT {AT} FROM artifacts a WHERE a.hash=? AND a.kind='save'
                 AND NOT EXISTS(SELECT 1 FROM game_saves s WHERE s.hash=a.hash)"
            ),
            [hash],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    let Some(at) = at else {
        return Ok(0);
    };
    let seeds = seed_key(facts.seeds);
    let found = match &seeds {
        Some(seeds) => seeded(db, seeds, &facts.players)?,
        None => {
            let near = db
                .query_row(
                    &format!(
                        "SELECT s.game,{AT} FROM game_saves s JOIN artifacts a ON a.hash=s.hash
                         JOIN games g ON g.id=s.game WHERE g.seeds IS NULL
                         AND {AT} BETWEEN ?1-?2 AND ?1+?2 ORDER BY ABS({AT}-?1) LIMIT 1"
                    ),
                    params![at, SAME_GAME_MS as i64],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)? as u64)),
                )
                .optional()?;
            let at = at as u64;
            near.filter(|&(_, other)| {
                closed_at.is_none_or(|closed| (at <= closed) == (other <= closed))
            })
            .map(|(game, _)| game)
        }
    };
    let game = match found {
        Some(game) => game,
        None => new_game(db, seeds.as_deref())?,
    };
    db.execute(
        "INSERT INTO game_saves(hash,game,turn,humans) VALUES(?,?,?,?)",
        params![hash, game, facts.turn, humans(&facts.players)],
    )?;
    if !facts.players.is_empty() {
        db.execute(
            "UPDATE games SET players=?,players_at=? WHERE id=? AND players_at<=?",
            params![json(&facts.players)?, at, game, at],
        )?;
    }
    db.execute("UPDATE links SET game=? WHERE hash=?", params![game, hash])?;
    Ok(1)
}

/// Removes games with neither a save nor an analysis left, and links to what is gone.
pub(crate) fn prune(db: &Connection) -> Result<usize> {
    let gone = db.execute(
        "DELETE FROM games WHERE NOT EXISTS(SELECT 1 FROM game_saves s WHERE s.game=games.id)
         AND NOT EXISTS(SELECT 1 FROM analyses a WHERE a.game=games.id)
         AND NOT EXISTS(SELECT 1 FROM game_names n WHERE n.game=games.id)",
        [],
    )?;
    db.execute(
        "DELETE FROM links WHERE CASE WHEN game IS NULL
         THEN NOT EXISTS(SELECT 1 FROM artifacts a WHERE a.hash=links.hash)
         ELSE NOT EXISTS(SELECT 1 FROM games g WHERE g.id=links.game) END",
        [],
    )?;
    for table in ["outside_games", "damaged_games"] {
        db.execute(
            &format!("DELETE FROM {table} WHERE game NOT IN (SELECT id FROM games)"),
            [],
        )?;
    }
    Ok(gone)
}

impl CaptureStore {
    /// Goes up whenever what the list shows may have changed.
    pub fn changes(&self) -> u64 {
        self.changes
    }

    /// Saves not in a game yet, newest first, with when each was copied.
    pub fn unindexed(&mut self, limit: usize) -> Result<Vec<(String, u64)>> {
        if !self.unread {
            return Ok(Vec::new());
        }
        let mut query = self.db.prepare(&format!(
            "SELECT a.hash,a.captured FROM artifacts a WHERE a.kind='save'
             AND NOT EXISTS(SELECT 1 FROM game_saves s WHERE s.hash=a.hash)
             ORDER BY {AT} DESC,a.hash LIMIT ?"
        ))?;
        let saves = query
            .query_map([limit as i64], |r| {
                Ok((r.get(0)?, r.get::<_, i64>(1)? as u64))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        self.unread = !saves.is_empty();
        Ok(saves)
    }

    /// Whether older saves are still being put into games.
    pub fn reading(&self) -> bool {
        self.unread
    }

    /// Puts saves into their games. `closed_at` is when Civ was last seen to close.
    pub fn index_saves(
        &mut self,
        saves: &[(String, SaveFacts)],
        closed_at: Option<u64>,
    ) -> Result<()> {
        let tx = self.db.transaction()?;
        let mut added = 0;
        for (hash, facts) in saves {
            added += index_save(&tx, hash, facts, closed_at)?;
        }
        tx.commit()?;
        self.changes += added;
        Ok(())
    }

    /// Saves put in a game before their seats were counted.
    pub fn uncounted(&self, limit: usize) -> Result<Vec<String>> {
        let mut query = self
            .db
            .prepare("SELECT hash FROM game_saves WHERE humans IS NULL LIMIT ?")?;
        let rows = query.query_map([limit as i64], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn count_humans(&mut self, saves: &[(String, SaveFacts)]) -> Result<()> {
        let tx = self.db.transaction()?;
        for (hash, facts) in saves {
            tx.execute(
                "UPDATE game_saves SET humans=? WHERE hash=?",
                params![humans(&facts.players), hash],
            )?;
        }
        tx.commit()?;
        self.changes += 1;
        Ok(())
    }

    /// Notes that the server says this account is in no match, for saves written since then.
    pub fn mark_outside(&mut self, since_ms: u64) -> Result<()> {
        self.changes += self.db.execute(
            "INSERT OR IGNORE INTO outside_games(game,server)
             SELECT s.game,?1 FROM game_saves s JOIN artifacts a ON a.hash=s.hash WHERE a.modified>=?2",
            params![self.config.server, since_ms as i64],
        )? as u64;
        Ok(())
    }

    /// The matches linked to any of these saves, or to a game with these seeds.
    pub fn matches_for(&self, hashes: &[String], seeds: Option<[u32; 2]>) -> Result<Vec<String>> {
        let mut query = self.db.prepare(&format!(
            "SELECT DISTINCT substr(match_id,length(?1)+1) FROM links
             WHERE (hash IN (SELECT value FROM json_each(?2))
             OR game IN (SELECT id FROM games WHERE seeds=?3)) AND {}",
            ours("match_id")
        ))?;
        let rows = query.query_map(
            params![tag(&self.config.server), json(&hashes)?, seed_key(seeds)],
            |r| r.get(0),
        )?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// The game holding any of these saves, else the one with these seeds and leaders.
    pub fn find_game(
        &self,
        hashes: &[String],
        seeds: Option<[u32; 2]>,
        players: &[Player],
    ) -> Result<Option<i64>> {
        find(&self.db, hashes, seeds, players)
    }

    /// The newest save of a turn that was uploaded, or waits to be, for an attempt.
    pub fn attempt_save(&self, attempt: &str, turn: u32) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row(
                &format!(
                    "SELECT u.hash FROM uploads u JOIN game_saves s ON s.hash=u.hash
                     JOIN artifacts a ON a.hash=u.hash WHERE u.attempt=?2 AND s.turn=?3 AND {}
                     ORDER BY {AT} DESC LIMIT 1",
                    ours("u.account")
                ),
                params![tag(&self.config.server), attempt, turn],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// The analyses in the index, with the file version each was read from.
    pub fn analysis_stamps(&self) -> Result<HashMap<String, u64>> {
        let mut query = self.db.prepare("SELECT id,stamp FROM analyses")?;
        let rows = query.query_map([], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64)))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Joins the game holding any of the analysed saves, else the one with its seeds.
    pub fn index_analysis(&mut self, id: &str, stamp: u64, facts: &AnalysisFacts) -> Result<()> {
        let tx = self.db.transaction()?;
        let mut found = find(&tx, &facts.hashes, facts.seeds, &facts.players)?;
        let seeds = seed_key(facts.seeds);
        if found.is_none() && seeds.is_none() {
            found = tx
                .query_row("SELECT game FROM analyses WHERE id=?", [id], |r| r.get(0))
                .optional()?;
        }
        let game = match found {
            Some(game) => game,
            None => {
                let game = new_game(&tx, seeds.as_deref())?;
                tx.execute(
                    "UPDATE games SET players=? WHERE id=?",
                    params![json(&facts.players)?, game],
                )?;
                game
            }
        };
        tx.execute(
            "INSERT INTO analyses(id,game,stamp,facts) VALUES(?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET game=excluded.game,stamp=excluded.stamp,facts=excluded.facts",
            params![id, game, stamp as i64, json(facts)?],
        )?;
        prune(&tx)?;
        tx.commit()?;
        self.changes += 1;
        Ok(())
    }

    /// Forgets an analysis whose file is gone.
    pub fn drop_analysis(&mut self, id: &str) -> Result<()> {
        if self.db.execute("DELETE FROM analyses WHERE id=?", [id])? > 0 {
            prune(&self.db)?;
            self.changes += 1;
        }
        Ok(())
    }

    /// Notes which saves belong to a match, and which of them no longer do.
    pub fn link(
        &mut self,
        match_id: &str,
        add: &[String],
        remove: &[String],
        now_ms: u64,
    ) -> Result<()> {
        let match_id = format!("{}{match_id}", tag(&self.config.server));
        let tx = self.db.transaction()?;
        let mut changed = tx.execute(
            "DELETE FROM links WHERE match_id=? AND hash IN (SELECT value FROM json_each(?))",
            params![match_id, json(&remove)?],
        )?;
        changed += tx.execute(
            "INSERT OR IGNORE INTO links(hash,match_id,at,game)
             SELECT a.hash,?,?,s.game FROM artifacts a LEFT JOIN game_saves s ON s.hash=a.hash
             WHERE a.hash IN (SELECT value FROM json_each(?))",
            params![match_id, now_ms as i64, json(&add)?],
        )?;
        tx.commit()?;
        self.changes += changed as u64;
        Ok(())
    }

    /// Every shared save must belong to one multiplayer game.
    pub fn multiplayer_saves(&self, hashes: &[String]) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT COUNT(*) = json_array_length(?1) AND COUNT(DISTINCT game)=1 AND MAX(humans)>=2
             FROM game_saves WHERE hash IN (SELECT value FROM json_each(?1))",
            [json(&hashes)?],
            |r| Ok(r.get::<_, Option<bool>>(0)?.unwrap_or(false)),
        )?)
    }

    /// Saved matches on this server, including links made before sharing was enabled.
    pub fn pending_game_details(&self, account: &str) -> Result<Vec<String>> {
        let prefix = tag(&self.config.server);
        let mut query = self.db.prepare(&format!(
            "WITH pending(session,at) AS (
                SELECT u.session,{AT} FROM uploads u JOIN artifacts a ON a.hash=u.hash
                WHERE u.account=?2 AND u.done=0 AND a.kind='save'
                UNION ALL
                SELECT substr(l.match_id,length(?1)+1),{AT} FROM links l JOIN artifacts a ON a.hash=l.hash
                WHERE {} AND a.kind='save' AND NOT EXISTS(SELECT 1 FROM uploads u WHERE u.hash=l.hash)
             ) SELECT session FROM pending GROUP BY session ORDER BY MAX(at) DESC,session",
            ours("l.match_id")
        ))?;
        let rows = query.query_map(params![prefix, format!("{prefix}{account}")], |row| {
            row.get(0)
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn match_analyses(&self, id: &str) -> Result<Vec<String>> {
        let mut query = self.db.prepare(
            "SELECT a.id FROM analyses a WHERE a.game IN (SELECT game FROM links WHERE match_id=?1)
             ORDER BY a.stamp DESC,a.id",
        )?;
        let rows = query.query_map([format!("{}{id}", tag(&self.config.server))], |row| {
            row.get(0)
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    fn match_ids(&self, game: i64) -> Result<Vec<String>> {
        let mut query = self.db.prepare(&format!(
            "SELECT substr(match_id,length(?1)+1) FROM links WHERE game=?2 AND {}
             GROUP BY match_id ORDER BY MAX(at) DESC,MAX(rowid) DESC",
            ours("match_id")
        ))?;
        let rows = query.query_map(params![tag(&self.config.server), game], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Every game's newest time and number of saves, and its newest analysis.
    fn index(&self) -> Result<HashMap<i64, (u64, u64, Option<(String, AnalysisFacts)>)>> {
        let mut games = HashMap::new();
        let mut query = self.db.prepare(&format!(
            "SELECT s.game,MAX({AT}),COUNT(*) FROM game_saves s JOIN artifacts a ON a.hash=s.hash GROUP BY s.game"
        ))?;
        for row in query.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)? as u64,
                r.get::<_, i64>(2)? as u64,
            ))
        })? {
            let (game, at, saves) = row?;
            games.insert(game, (at, saves, None));
        }
        let mut query = self
            .db
            .prepare("SELECT game,id,facts FROM analyses ORDER BY stamp,id")?;
        for row in query.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })? {
            let (game, id, facts) = row?;
            let facts: AnalysisFacts = serde_json::from_str(&facts).unwrap_or_default();
            let entry = games.entry(game).or_insert((0, 0, None));
            if entry.1 == 0 {
                entry.0 = entry.0.max(facts.at);
            }
            entry.2 = Some((id, facts));
        }
        // An imported game may have nothing but its logs.
        let mut query = self
            .db
            .prepare("SELECT game,MAX(at) FROM game_names GROUP BY game")?;
        for row in query.query_map([], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)? as u64))
        })? {
            let (game, at) = row?;
            games.entry(game).or_insert((at, 0, None));
        }
        Ok(games)
    }

    fn game_row(
        &self,
        id: i64,
        (at, saves, analysis): (u64, u64, Option<(String, AnalysisFacts)>),
    ) -> Result<Game> {
        let (players, outside) = self.db.query_row(
            "SELECT players,EXISTS(SELECT 1 FROM outside_games o WHERE o.game=games.id AND o.server=?2)
             FROM games WHERE id=?1",
            params![id, self.config.server],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
        )?;
        let mut players = players_of(&players);
        if let Some((_, facts)) = &analysis {
            if players.is_empty() {
                players.clone_from(&facts.players);
            }
            for player in &mut players {
                player.team = facts
                    .players
                    .iter()
                    .find(|other| other.slot == player.slot)
                    .and_then(|other| other.team);
            }
        }
        let turn = if saves == 0 {
            analysis.as_ref().and_then(|(_, facts)| facts.turn)
        } else {
            self.db.query_row(
                &format!(
                    "SELECT s.turn FROM game_saves s JOIN artifacts a ON a.hash=s.hash
                     WHERE s.game=? ORDER BY {AT} DESC,s.hash DESC LIMIT 1"
                ),
                [id],
                |r| r.get(0),
            )?
        };
        // A link from any server counts as a match. Read from the index alone.
        let practice = self.db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM links WHERE game=?1)
              AND COUNT(*)>0 AND COUNT(humans)=COUNT(*) AND MIN(humans)=1 AND MAX(humans)=1
             FROM game_saves WHERE game=?1",
            [id],
            |r| Ok(r.get::<_, Option<bool>>(0)? == Some(true)),
        )?;
        Ok(Game {
            practice,
            id,
            at,
            turn,
            saves,
            players,
            outside,
            match_ids: self.match_ids(id)?,
            name: self.db.query_row(
                "SELECT group_concat(name,', ') FROM game_names WHERE game=?",
                [id],
                |r| r.get(0),
            )?,
            analysis,
        })
    }

    /// Up to `limit` games, newest first with `first` ahead of them, and how many there are.
    pub fn games(&self, limit: usize, first: Option<i64>) -> Result<(Vec<Game>, usize)> {
        let mut games: Vec<_> = self.index()?.into_iter().collect();
        let total = games.len();
        games.sort_by_key(|(id, (at, ..))| std::cmp::Reverse((Some(*id) == first, *at, *id)));
        games.truncate(limit);
        let games = games
            .into_iter()
            .map(|(id, entry)| self.game_row(id, entry))
            .collect::<Result<_>>()?;
        Ok((games, total))
    }

    pub fn game(&self, id: i64) -> Result<Option<Game>> {
        match self.index()?.remove(&id) {
            Some(entry) => Ok(Some(self.game_row(id, entry)?)),
            None => Ok(None),
        }
    }

    /// The game of the save written last, and when that was.
    pub fn newest_game(&self) -> Result<Option<(i64, u64)>> {
        Ok(self
            .db
            .query_row(
                &format!(
                    "SELECT s.game,{AT} FROM game_saves s JOIN artifacts a ON a.hash=s.hash
                     ORDER BY {AT} DESC LIMIT 1"
                ),
                [],
                |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64)),
            )
            .optional()?)
    }

    pub fn game_of(&self, hash: &str) -> Result<Option<i64>> {
        Ok(self
            .db
            .query_row("SELECT game FROM game_saves WHERE hash=?", [hash], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn game_of_analysis(&self, id: &str) -> Result<Option<i64>> {
        Ok(self
            .db
            .query_row("SELECT game FROM analyses WHERE id=?", [id], |r| r.get(0))
            .optional()?)
    }

    /// Newest first.
    pub fn game_saves(&self, game: i64) -> Result<Vec<GameSave>> {
        let mut query = self.db.prepare(&format!(
            "SELECT s.hash,s.turn,{AT} FROM game_saves s JOIN artifacts a ON a.hash=s.hash
             WHERE s.game=? ORDER BY {AT} DESC,s.hash DESC"
        ))?;
        let rows = query.query_map([game], |r| {
            Ok(GameSave {
                hash: r.get(0)?,
                turn: r.get(1)?,
                at: r.get::<_, i64>(2)? as u64,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn game_analyses(&self, game: i64) -> Result<Vec<String>> {
        let mut query = self.db.prepare("SELECT id FROM analyses WHERE game=?")?;
        let rows = query.query_map([game], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Removes a game's saves, links and index entries. The caller has checked that none is needed.
    /// A game being exported, uploaded or analysed stays.
    pub fn delete_game(&mut self, game: i64) -> Result<()> {
        let saves = self.game_saves(game)?;
        let hashes: Vec<_> = saves.iter().map(|save| save.hash.as_str()).collect();
        let read = crate::export::being_read();
        let root = &self.root;
        if read.contains(&root.join("logs").join(game.to_string()))
            || hashes
                .iter()
                .any(|hash| read.contains(&root.join("blobs").join(hash)))
        {
            return Err(crate::Error::InUse);
        }
        self.remove(&hashes, &[game])
    }

    /// The game holding the newest save uploaded, or waiting to be, for an attempt.
    pub fn attempt_game(&self, attempt: &str) -> Result<Option<i64>> {
        Ok(self
            .db
            .query_row(
                &format!(
                    "SELECT s.game FROM uploads u JOIN game_saves s ON s.hash=u.hash
                     JOIN artifacts a ON a.hash=u.hash WHERE u.attempt=?2 AND {}
                     ORDER BY {AT} DESC LIMIT 1",
                    ours("u.account")
                ),
                params![tag(&self.config.server), attempt],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn imported_game(&self, name: &str, at_ms: u64) -> Result<Option<i64>> {
        Ok(self
            .db
            .query_row(
                "SELECT game FROM game_names WHERE name=? AND at=?",
                params![name, at_ms as i64],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Puts an imported game's saves into the game that already holds most of them, else another
    /// part of the same game, else a new one, and notes what it was called.
    pub fn import_game(
        &mut self,
        name: &str,
        at_ms: u64,
        saves: &[(String, SaveFacts)],
    ) -> Result<i64> {
        let named = self.imported_game(name, at_ms)?;
        let tx = self.db.transaction()?;
        let mut held = BTreeMap::<i64, usize>::new();
        for (hash, _) in saves {
            let game = tx
                .query_row("SELECT game FROM game_saves WHERE hash=?", [hash], |r| {
                    r.get(0)
                })
                .optional()?;
            if let Some(game) = game {
                *held.entry(game).or_default() += 1;
            }
        }
        let most = held.iter().max_by_key(|(_, count)| **count);
        let game = match most.map(|(game, _)| *game).or(named) {
            Some(game) => game,
            None => match another_part(&tx, saves)? {
                Some(game) => game,
                None => new_game(&tx, None)?,
            },
        };
        // A ZIP is one game, so saves already sorted elsewhere move to it.
        for (hash, facts) in saves {
            tx.execute(
                "INSERT INTO game_saves(hash,game,turn,humans) VALUES(?1,?2,?3,?4)
                 ON CONFLICT(hash) DO UPDATE SET game=?2,humans=?4",
                params![hash, game, facts.turn, humans(&facts.players)],
            )?;
            tx.execute(
                "UPDATE links SET game=?1 WHERE hash=?2",
                params![game, hash],
            )?;
            // So that loading one of them again continues this game.
            tx.execute(
                "UPDATE games SET seeds=COALESCE(seeds,?) WHERE id=?",
                params![seed_key(facts.seeds), game],
            )?;
            if !facts.players.is_empty() {
                tx.execute(
                    &format!(
                        "UPDATE games SET players=?1,players_at=(SELECT {AT} FROM artifacts a WHERE a.hash=?3)
                         WHERE id=?2 AND players_at<=(SELECT {AT} FROM artifacts a WHERE a.hash=?3)"
                    ),
                    params![json(&facts.players)?, game, hash],
                )?;
            }
        }
        let logs = self.root.join("logs");
        let mut emptied = Vec::new();
        for &old in held.keys().filter(|&&old| old != game) {
            let kept = "SELECT EXISTS(SELECT 1 FROM game_saves WHERE game=?)";
            if !tx.query_row(kept, [old], |r| r.get::<_, bool>(0))? {
                merge(&tx, &logs, old, game)?;
                emptied.push(old);
            }
        }
        tx.execute(
            "INSERT OR IGNORE INTO game_names(game,name,at) VALUES(?,?,?)",
            params![game, name, at_ms as i64],
        )?;
        prune(&tx)?;
        tx.commit()?;
        for old in emptied {
            crate::files::remove_logs(&logs.join(old.to_string()))?;
        }
        self.changes += 1;
        Ok(game)
    }
}
