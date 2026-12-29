//! Links, refreshes and follows the Civ lobby of the active match, whichever page is open or hidden.
use super::{
    actor::Actor,
    components::Busy,
    game::lobby::{Command, Outcome},
    http,
    intent::BridgeSelection,
    model::{now_ms, valid_id, Failure, Result},
    upload::{self, Transport},
    Companion,
};
use serde_json::Value;
use std::sync::atomic::Ordering;
use tauri::Manager;

const REFRESH_MS: u64 = 5_000;
const FIND_MS: u64 = 60_000;

/// The Civ lobby on screen right now. Absent without a lobby, a connected game or an account.
#[derive(Clone, PartialEq)]
pub(super) struct Open {
    pub generation: u64,
    pub selection: BridgeSelection,
    pub people: String,
}

/// What the loaded lobby still needs, which takes no request.
#[derive(Default)]
pub(super) struct Needs {
    pub link: Option<String>,
    pub follow: bool,
    pub hurry: bool,
}

#[derive(Default)]
pub(super) struct Watch {
    open: Option<Open>,
    hints: u64,
    session: Option<String>,
    /// Without an active match this stays empty until the lobby or the match changes.
    find_at: Option<u64>,
    found_at: u64,
    refresh_at: u64,
    failures: u32,
    /// Players are still changing seats, so look again soon.
    pub hurry: bool,
}

impl Watch {
    pub(super) async fn step<T: Transport>(
        &mut self,
        actor: &Actor,
        transport: &T,
        open: Open,
        hints: u64,
        now: u64,
    ) -> Result<()> {
        self.hurry = false;
        let same_lobby = self
            .open
            .as_ref()
            .is_some_and(|p| p.generation == open.generation && p.selection == open.selection);
        if !same_lobby {
            *self = Self::default();
        }
        if self.open.as_ref() != Some(&open) || self.hints != hints {
            let soon = now.max(self.found_at.saturating_add(REFRESH_MS));
            self.find_at = Some(self.find_at.map_or(soon, |at| at.min(soon)));
        }
        if self.hints != hints {
            self.refresh_at = now;
        }
        self.hints = hints;
        let generation = open.generation;
        self.open = Some(open);
        if self.find_at.is_some_and(|at| at <= now) {
            self.found_at = now;
            let session = match find(transport).await {
                Ok(session) => session,
                Err(error) => {
                    self.find_at = Some(now + self.failed(actor, generation).await);
                    return Err(error);
                }
            };
            self.find_at = session.is_some().then_some(now + FIND_MS);
            if session != self.session || session.is_none() {
                self.refresh_at = now;
                self.failures = 0;
                let missing = session.is_none();
                self.session = session;
                actor
                    .call(move |r| r.forget_lobby(generation, missing))
                    .await?;
            }
        }
        let Some(session) = self.session.clone() else {
            return Ok(());
        };
        if self.refresh_at <= now {
            if let Err(error) = refresh(actor, transport, &session, generation).await {
                let wait = self.failed(actor, generation).await;
                self.refresh_at = now + wait;
                if error.code == "request_failed" {
                    // The match may be over, or another one may have started.
                    self.find_at = Some(now + wait);
                }
                return Err(error);
            }
            self.refresh_at = now + REFRESH_MS;
            self.failures = 0;
        }
        let wanted = session.clone();
        let needs = actor.call(move |r| Ok(r.lobby_needs(&wanted))).await?;
        self.hurry = needs.hurry || needs.follow;
        let command = match needs.link {
            Some(key) => Command::Pair {
                key,
                automatic: true,
            },
            None if needs.follow => Command::Follow,
            None => return Ok(()),
        };
        run(actor, transport, &session, generation, None, command)
            .await
            .map(|_| ())
    }

    /// Counts a failed request and says how long to wait before the next one.
    async fn failed(&mut self, actor: &Actor, generation: u64) -> u64 {
        self.failures = self.failures.saturating_add(1);
        if self.failures > 1 {
            let _ = actor.call(move |r| r.lobby_failed(generation)).await;
        }
        (REFRESH_MS << self.failures.min(4)).min(FIND_MS)
    }
}

/// Loads the seats and settings everyone in the match agreed on, and adds who this player is in Civ.
async fn refresh<T: Transport>(
    actor: &Actor,
    transport: &T,
    session: &str,
    generation: u64,
) -> Result<()> {
    let recipe = transport
        .send(
            reqwest::Method::GET,
            &format!("/api/games/{session}/lobby-context"),
            None,
            None,
        )
        .await?;
    let preview = |recipe| {
        run(
            actor,
            transport,
            session,
            generation,
            Some(recipe),
            Command::Preview,
        )
    };
    let Some(change) = preview(recipe).await?.save else {
        return Ok(());
    };
    let saved = transport
        .send(
            reqwest::Method::POST,
            &format!("/api/games/{session}/civ-lobby"),
            Some(change),
            None,
        )
        .await?;
    preview(saved).await.map(|_| ())
}

async fn run<T: Transport>(
    actor: &Actor,
    transport: &T,
    session: &str,
    generation: u64,
    recipe: Option<Value>,
    command: Command,
) -> Result<Outcome> {
    let credentials = transport.queued_credentials();
    let session = session.to_owned();
    actor
        .call(move |r| {
            credentials()?;
            r.watch_lobby(&session, generation, recipe, command)
        })
        .await
}

/// The player's newest match that is still being played.
async fn find<T: Transport>(transport: &T) -> Result<Option<String>> {
    let value = transport
        .send(
            reqwest::Method::GET,
            "/api/games/current-capture-context",
            None,
            None,
        )
        .await?;
    if value.is_null()
        || value["status"] == "unavailable"
        || value["phase"] == "reported"
        || !value["saveWindow"]["before"].is_null()
    {
        return Ok(None);
    }
    value["sessionId"]
        .as_str()
        .filter(|id| valid_id(id))
        .map(|id| Some(id.to_owned()))
        .ok_or_else(|| Failure::new("association_required"))
}

/// The supervisor looks for the last match once, which finds nothing before the network is up.
async fn restore_last_match(app: tauri::AppHandle) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        let state = app.state::<Companion>();
        if state.lifecycle.closed() {
            return;
        }
        let expected = state.actor.epoch.load(Ordering::Acquire);
        let previous = state
            .actor
            .call(|r| Ok(r.remembered_context.clone().filter(|_| r.context.is_none())))
            .await;
        let Ok(Some(previous)) = previous else {
            return;
        };
        let Ok(lease) = http::Lease::capture(&app) else {
            continue;
        };
        if upload::identity(&lease).await.is_err() {
            continue;
        }
        // The server answers, so whatever it says about that match now is final.
        if let Ok(fresh) = lease.context(&previous.session_id).await {
            if fresh.same_attempt(&previous) {
                let revision = lease.revision;
                let _ = state
                    .actor
                    .call(move |r| r.associate(fresh, revision, expected))
                    .await;
            }
        }
        return;
    }
}

pub fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(restore_last_match(app.clone()));
    tauri::async_runtime::spawn(async move {
        let mut watch = Watch::default();
        loop {
            let state = app.state::<Companion>();
            let wait = std::time::Duration::from_millis(if watch.hurry { 200 } else { 1000 });
            let _ = tokio::time::timeout(wait, state.lobby_wake.notified()).await;
            if state.lifecycle.closed() {
                break;
            }
            let open = match state.actor.call(|r| Ok(r.open_lobby())).await {
                Ok(Some(open)) => open,
                Ok(None) => {
                    watch = Watch::default();
                    continue;
                }
                Err(_) => continue,
            };
            let Ok(_busy) = Busy::admitted(&state.game_busy, &state.lifecycle) else {
                continue;
            };
            let Ok(lease) = http::Lease::capture(&app) else {
                continue;
            };
            if lease.revision != open.generation {
                continue;
            }
            let hints = state.lobby_hints.load(Ordering::Acquire);
            if let Err(error) = watch
                .step(&state.actor, &lease, open, hints, now_ms())
                .await
            {
                eprintln!("[companion:lobby] {}", error.code);
            }
        }
    });
}
