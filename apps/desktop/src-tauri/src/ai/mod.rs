mod apps;
mod export;
mod http;
mod schema;
pub(crate) mod settings;
mod stats;
#[cfg(test)]
mod tests;
mod work;

use super::{capture_options, http::Lease, live_pace, Companion};
use crate::account::AccountState;
use civup_native::Game;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{AppHandle, Manager};

const IN_PROGRESS: &str = "game_in_progress";
type Answer = Result<Value, &'static str>;

enum Service {
    Desktop(AppHandle, Arc<()>),
    #[cfg(test)]
    Fixture(tests::Fixture),
}

#[derive(Clone, Copy, PartialEq)]
struct Safety {
    civ: Option<bool>,
    active: Option<bool>,
    revision: u64,
}

impl Safety {
    fn playing(self) -> Option<bool> {
        match (self.civ, self.active) {
            (Some(true), _) | (_, Some(true)) => Some(true),
            (Some(false), Some(false)) => Some(false),
            _ => None,
        }
    }
    fn blocked(self, name: &str) -> Option<Answer> {
        if name == "status" {
            return Some(Ok(json!({"playing":self.playing()})));
        }
        if matches!(name, "profile" | "leaders") {
            return None;
        }
        if self.civ == Some(true)
            && matches!(
                name,
                "review" | "turns" | "events" | "export" | "docs" | "benchmarks"
            )
        {
            return Some(Err("close_civ_first"));
        }
        if self.civ == Some(false)
            && (self.active == Some(false) || matches!(name, "docs" | "benchmarks"))
        {
            return None;
        }
        Some(Err(IN_PROGRESS))
    }
}

fn server_active(v: &Value) -> Option<bool> {
    match v["status"].as_str() {
        Some("associated") if !matches!(v["phase"].as_str(), Some("active" | "reported")) => None,
        Some("awaiting-host")
            if !v["saveWindow"]["before"].is_null() && !v["saveWindow"]["before"].is_u64() =>
        {
            None
        }
        Some("unavailable") if v["reason"].as_str().is_none() && v["phase"] != "reported" => None,
        Some("associated" | "awaiting-host" | "unavailable") => {
            super::games::Live::heard(v).map(|state| state.is_some())
        }
        _ if v.is_null() => Some(false),
        _ => None,
    }
}
async fn safety(app: &AppHandle, name: &str) -> Safety {
    if matches!(name, "profile" | "leaders" | "benchmarks" | "docs") {
        return Safety {
            civ: if matches!(name, "docs" | "benchmarks") {
                capture_options::running()
            } else {
                Some(false)
            },
            active: None,
            revision: 0,
        };
    }
    let account = app.state::<AccountState>();
    let unknown = Safety {
        civ: None,
        active: None,
        revision: 0,
    };
    let Ok((token, revision, _)) = account.snapshot() else {
        return unknown;
    };
    let signed = token.is_some();
    drop(token);
    let mut civ = capture_options::running();
    if civ != Some(false) {
        return Safety {
            civ,
            active: None,
            revision,
        };
    }
    let mut ended = None;
    let server = if signed {
        let Ok(lease) = Lease::capture(app) else {
            return unknown;
        };
        match lease
            .send(
                reqwest::Method::GET,
                "/api/games/current-capture-context",
                None,
                None,
            )
            .await
        {
            Ok(v) => {
                let active = server_active(&v);
                if active == Some(false) {
                    ended = v["sessionId"]
                        .as_str()
                        .filter(|s| super::model::valid_id(s))
                        .map(str::to_owned);
                }
                active
            }
            Err(_) => None,
        }
    } else {
        Some(false)
    };
    let local = app
        .state::<Companion>()
        .actor
        .call(move |r| {
            if r.reading_saves() || r.error.is_some() {
                return Err(super::Failure::new("unavailable"));
            }
            Ok(r.list
                .live
                .as_ref()
                .is_some_and(|live| !ended.as_ref().is_some_and(|id| live.includes(id)))
                || r.list.playing.is_some()
                || r.list.civ_since.is_some()
                || r.context.as_ref().is_some_and(|(c, _)| {
                    c.phase.as_deref() == Some("active") && ended.as_ref() != Some(&c.session_id)
                }))
        })
        .await
        .ok();
    civ = capture_options::running();
    if !account.is_revision(revision) {
        return unknown;
    }
    Safety {
        civ,
        active: server.zip(local).map(|(a, b)| a || b),
        revision,
    }
}

fn owner(game: &Game) -> Option<u8> {
    owner_for(game, live_pace::steam_id())
}
fn owner_for(game: &Game, me: Option<u64>) -> Option<u8> {
    let mut humans = game.players.iter().filter(|p| p.human == Some(true));
    game.players
        .iter()
        .find(|p| me.is_some() && p.steam_id == me)
        .map(|p| p.slot)
        .or_else(|| {
            if !game.practice {
                return None;
            }
            let only = humans.next()?;
            humans.next().is_none().then_some(only.slot)
        })
}
fn game_view(game: &Game, row: Option<&Value>, own: Option<u8>) -> Value {
    let players:Vec<_>=game.players.iter().map(|p|json!({"slot":p.slot,"name":p.name,"leader":p.leader,"civilization":p.civilization,"team":p.team})).collect();
    let map = game
        .analysis
        .as_ref()
        .and_then(|(_, facts)| facts.map_file.as_deref())
        .and_then(|s| s.rsplit(['/', '\\']).next());
    let mine = game.players.iter().find(|p| Some(p.slot) == own);
    let row = row.unwrap_or(&Value::Null);
    let result = winner(game, row);
    let mode = row["gameMode"]
        .as_str()
        .map(mode_name)
        .or_else(|| local_mode(game));
    json!({"id":game.id.to_string(),"name":game.name,"date":game.at,"lastTurn":game.turn,"map":map,"players":players,
        "ownerSlot":own,"leader":mine.and_then(|p|p.leader.as_ref()),"mode":mode,"matchId":row["id"],"result":result,
        "practice":game.practice,"reviewReady":game.analysis.is_some()})
}
fn local_mode(game: &Game) -> Option<&'static str> {
    let mut teams = std::collections::HashMap::new();
    for player in &game.players {
        *teams.entry(player.team?).or_insert(0) += 1;
    }
    match teams.len() {
        2 if teams.values().all(|n| *n == 1) => Some("duel"),
        2 if teams.values().all(|n| *n == 2) => Some("duo"),
        2 if teams.values().all(|n| *n >= 3) => Some("squad"),
        n if n > 2 && n == game.players.len() => Some("ffa"),
        _ => None,
    }
}
fn mode_name(value: &str) -> &str {
    match value {
        "1v1" => "duel",
        "2v2" => "duo",
        "3v3" | "4v4" | "5v5" | "6v6" => "squad",
        s => s,
    }
}
static TYPES: std::sync::LazyLock<std::collections::BTreeMap<String, String>> =
    std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/ai-leaders.json"))).unwrap()
    });
fn leader_id(value: &str) -> &str {
    TYPES
        .iter()
        .find(|(_, leader)| leader.as_str() == value)
        .map_or(value, |(id, _)| id)
}
fn leader_matches(local: Option<&str>, id: &str) -> bool {
    local.is_some_and(|leader| leader_id(leader) == leader_id(id))
}
fn by_leader(game: &Game, own: Option<u8>, leader: &str, any: bool) -> bool {
    game.players
        .iter()
        .any(|p| (any || Some(p.slot) == own) && leader_matches(p.leader.as_deref(), leader))
}
fn normalize(value: &mut Value) {
    match value {
        Value::Array(a) => a.iter_mut().for_each(normalize),
        Value::Object(o) => {
            for (k, v) in o {
                match (k.as_str(), v.as_str()) {
                    ("leader" | "leaderId" | "partnerId", Some(s)) if s.starts_with("LEADER_") => {
                        *v = json!(leader_id(s))
                    }
                    ("mode" | "gameMode" | "scope", Some(s)) => *v = json!(mode_name(s)),
                    _ => normalize(v),
                }
            }
        }
        _ => {}
    }
}
fn winner(game: &Game, row: &Value) -> Value {
    let Some(players) = row["participants"].as_array() else {
        return Value::Null;
    };
    let mut slots = vec![];
    for p in players.iter().filter(|p| p["placement"] == 1) {
        let Some(leader) = p["leaderId"].as_str() else {
            return Value::Null;
        };
        let mut matching = game
            .players
            .iter()
            .filter(|s| leader_matches(s.leader.as_deref(), leader));
        let Some(player) = matching.next() else {
            return Value::Null;
        };
        if matching.next().is_some() || slots.contains(&player.slot) {
            return Value::Null;
        }
        slots.push(player.slot);
    }
    if slots.is_empty() {
        Value::Null
    } else {
        json!({"winnerSlots":slots})
    }
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LeftOut {
    in_progress: usize,
    too_recent: usize,
    unavailable: usize,
}

const WAIT: u64 = 12 * 60 * 60 * 1000;
fn covers_save(game: &Game, row: &Value) -> bool {
    const FINAL_AUTOSAVE_MS: u64 = 5 * 60 * 1000;
    game.at > 0
        && row["completedAt"]
            .as_u64()
            .is_some_and(|at| at > 0 && game.at <= at.saturating_add(FINAL_AUTOSAVE_MS))
}
fn readable(game: &Game, completed: bool, now: u64) -> Result<(), &'static str> {
    if game.practice || completed {
        return Ok(());
    }
    if game.at == 0 {
        return Err("unavailable");
    }
    if now.saturating_sub(game.at) >= WAIT {
        Ok(())
    } else {
        Err(IN_PROGRESS)
    }
}
async fn finished_game(app: &AppHandle, game: &Game) -> Answer {
    let mut failed = false;
    let mut latest = Value::Null;
    for id in &game.match_ids {
        match stats::finished(app, id).await {
            Ok(row) if covers_save(game, &row) => return Ok(winner(game, &row)),
            Ok(row) => {
                if latest.is_null() || row["completedAt"].as_u64() > latest["completedAt"].as_u64()
                {
                    latest = row;
                }
            }
            Err(IN_PROGRESS) => {}
            Err(_) => failed = true,
        }
    }
    readable(game, false, super::model::now_ms()).map_err(|e| {
        if failed {
            "unavailable"
        } else {
            e
        }
    })?;
    Ok(winner(game, &latest))
}

fn list_page(
    rows: &[Game],
    links: &stats::Links,
    input: &Value,
    now: u64,
    me: Option<u64>,
) -> Answer {
    let skip = input["cursor"].as_u64().unwrap_or(0) as usize;
    let limit = input["limit"].as_u64().unwrap_or(20) as usize;
    let mut shown = vec![];
    let mut left = LeftOut::default();
    let mut next = None;
    let mut size = 0;
    for (index, game) in rows.iter().enumerate().skip(skip) {
        if input["practice"]
            .as_bool()
            .is_some_and(|p| p != game.practice)
        {
            continue;
        }
        let row = links.find(game);
        if let Err(reason) = readable(game, row.is_some_and(|r| covers_save(game, r)), now) {
            if reason == "unavailable" || links.unavailable && !game.match_ids.is_empty() {
                left.unavailable += 1;
            } else {
                left.too_recent += 1;
            }
            continue;
        }
        if next.is_some() {
            continue;
        }
        if shown.len() == limit {
            next = Some(index);
            continue;
        }
        let own = owner_for(game, me);
        if input["leader"]
            .as_str()
            .is_some_and(|id| !by_leader(game, own, id, input["anyPlayer"] == true))
        {
            continue;
        }
        let view = game_view(game, row, own);
        if input["mode"]
            .as_str()
            .is_some_and(|m| m != "all" && view["mode"] != mode_name(m))
        {
            continue;
        }
        size += view.to_string().len();
        if !shown.is_empty() && size > 80000 {
            next = Some(index);
            continue;
        }
        shown.push(view);
    }
    let filtered = input.get("leader").is_some()
        || input.get("mode").is_some()
        || input.get("practice").is_some();
    if !filtered && shown.is_empty() && left.unavailable > 0 {
        return Err("unavailable");
    }
    if !filtered && shown.is_empty() && left.too_recent > 0 {
        return Err(IN_PROGRESS);
    }
    Ok(json!({"games":shown,"leftOut":left,"next":next}))
}
async fn games(app: &AppHandle, input: &Value) -> Answer {
    let actor = app.state::<Companion>().actor.clone();
    let (rows, revision) = actor
        .call(|r| {
            let store = r.store()?;
            Ok((store.games(usize::MAX, None)?.0, store.changes()))
        })
        .await
        .map_err(|_| "unavailable")?;
    let skip = input["cursor"].as_u64().unwrap_or(0) as usize;
    let links = stats::links(app, rows.get(skip..).unwrap_or_default()).await;
    let answer = list_page(
        &rows,
        &links,
        input,
        super::model::now_ms(),
        live_pace::steam_id(),
    )?;
    if actor.call(|r| Ok(r.store()?.changes())).await.ok() != Some(revision) {
        return Err("unavailable");
    }
    Ok(answer)
}
async fn local(
    app: &AppHandle,
    access: &Arc<()>,
    name: &str,
    input: &Value,
    pending: export::Pending,
) -> Answer {
    let id = input["game"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or("invalid_request")?;
    let actor = app.state::<Companion>().actor.clone();
    let load = || {
        actor.call(move |r| {
            let store = r.store()?;
            Ok((
                store.game(id)?,
                store
                    .game_saves(id)?
                    .into_iter()
                    .map(|s| s.hash)
                    .collect::<Vec<_>>(),
            ))
        })
    };
    let (Some(game), changes) = load().await.map_err(|_| IN_PROGRESS)? else {
        return Err(IN_PROGRESS);
    };
    let result = finished_game(app, &game).await?;
    let answer = work::call(app, access, name, input, Some(&game), result, pending).await?;
    let (Some(after), now) = load().await.map_err(|_| IN_PROGRESS)? else {
        return Err(IN_PROGRESS);
    };
    if changes != now || after.match_ids != game.match_ids || after.at != game.at {
        return Err(IN_PROGRESS);
    }
    finished_game(app, &after).await?;
    Ok(answer)
}
fn protect(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            fields.retain(|key, _| {
                let key = key.replace('_', "").to_ascii_lowercase();
                !key.contains("steamid")
                    && !key.ends_with("seed")
                    && !key.ends_with("seeds")
                    && !key.ends_with("hash")
                    && !key.ends_with("hashes")
                    && !key.ends_with("sha256")
                    && !matches!(
                        key.as_str(),
                        "path" | "folder" | "mods" | "modlist" | "modifications"
                    )
            });
            for child in fields.values_mut() {
                protect(child);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(protect),
        Value::String(s)
            if s.contains(":\\")
                || s.starts_with("\\\\")
                || s.starts_with('/')
                || s.as_bytes()
                    .windows(17)
                    .any(|w| w.starts_with(b"7656119") && w.iter().all(u8::is_ascii_digit))
                || s.split(|c: char| !c.is_ascii_hexdigit())
                    .any(|part| part.len() >= 64) =>
        {
            *value = Value::Null;
        }
        _ => {}
    }
}
impl Service {
    async fn safety(&self, name: &str) -> Safety {
        match self {
            Self::Desktop(app, _) => safety(app, name).await,
            #[cfg(test)]
            Self::Fixture(f) => f.safety(),
        }
    }
    async fn call(&self, name: &str, input: &Value) -> Answer {
        let before = self.safety(name).await;
        if let Some(answer) = before.blocked(name) {
            return answer;
        }
        let pending = export::Pending::default();
        let mut answer = match self {
            Self::Desktop(app, access) => match name {
                "games" => games(app, input).await,
                "review" | "turns" | "events" | "export" => {
                    local(app, access, name, input, pending.clone()).await
                }
                "benchmarks" | "docs" => {
                    work::call(app, access, name, input, None, Value::Null, pending.clone()).await
                }
                _ => stats::call(app, name, input).await,
            },
            #[cfg(test)]
            Self::Fixture(f) => f.answer(),
        };
        if name != "export" {
            if let Ok(value) = &mut answer {
                normalize(value);
                protect(value);
            }
        }
        let after = self.safety(name).await;
        if let Some(blocked) = after.blocked(name) {
            return blocked;
        }
        if before.revision != after.revision {
            return Err(IN_PROGRESS);
        }
        if answer.is_ok() {
            pending.publish();
        }
        answer
    }
}
