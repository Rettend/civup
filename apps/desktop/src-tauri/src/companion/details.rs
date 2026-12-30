use super::{
    actor::Recorder,
    civ_closed,
    components::Busy,
    http::Lease,
    model::{self, Result},
    session_idle, upload, Companion,
};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::Manager;

const HOUR: u64 = 3_600_000;

#[derive(Default)]
pub(super) struct Sharing {
    check_after: AtomicU64,
    enabled_until: AtomicU64,
    paused: Mutex<HashMap<String, u64>>,
}

impl Sharing {
    pub fn enabled(&self) -> bool {
        self.enabled_until.load(Ordering::Acquire) > model::now_ms()
    }

    pub fn unavailable(&self) {
        self.enabled_until.store(0, Ordering::Release);
        let next = model::now_ms() + 6 * HOUR;
        self.check_after.store(next, Ordering::Release);
    }

    async fn available(&self, lease: &Lease) -> bool {
        if self.enabled() {
            return true;
        }
        let now = model::now_ms();
        if self.check_after.load(Ordering::Acquire) > now {
            return false;
        }
        self.check_after.store(now + HOUR / 4, Ordering::Release);
        // An empty request for a nonexistent attempt reaches the route only when sharing is enabled.
        let Ok(reply) = lease
            .send_raw(
                reqwest::Method::POST,
                "/api/games/upload-check/attempts/upload-check/analysis",
                None,
                None,
            )
            .await
        else {
            return false;
        };
        if accepts(reply.status) {
            self.enabled_until.store(now + HOUR, Ordering::Release);
            return true;
        }
        if disabled(reply.status, &reply.body) {
            self.unavailable();
        }
        false
    }

    fn next(&self, sessions: Vec<String>, now: u64) -> Option<String> {
        let mut paused = self.paused.lock().ok()?;
        paused.retain(|_, until| *until > now);
        sessions
            .into_iter()
            .find(|id| model::valid_id(id) && !paused.contains_key(id))
    }
}

fn accepts(status: u16) -> bool {
    status == 409
}

pub(super) fn disabled(status: u16, body: &serde_json::Value) -> bool {
    matches!(status, 404 | 405 | 501 | 503) || (status == 413 && body["code"] == "uploads_disabled")
}

fn quiet(r: &Recorder) -> bool {
    r.preferences.auto_upload
        && r.list.live.is_none()
        && r.list.playing.is_none()
        && r.store
            .as_ref()
            .is_some_and(|s| s.status().is_ok_and(|v| v.pending_copies == 0))
}

pub(super) async fn idle(app: &tauri::AppHandle) -> bool {
    let state = app.state::<Companion>();
    civ_closed()
        && !state.lifecycle.closed()
        && session_idle(app, true).await == Some(true)
        && crate::discord::idle_for_update(app).await
        && state.actor.call(|r| Ok(quiet(r))).await.unwrap_or(false)
        && civ_closed()
}

pub(super) async fn tick(app: &tauri::AppHandle, lease: &Lease, owner: String) -> Result<()> {
    let state = app.state::<Companion>();
    if !civ_closed()
        || state.upload_busy.load(Ordering::Acquire)
        || state.sharing.check_after.load(Ordering::Acquire) > model::now_ms()
            && !state.sharing.enabled()
    {
        return Ok(());
    }
    let (automatic, pending) = state
        .actor
        .call(move |r| {
            let Some(store) = &r.store else {
                return Ok((false, vec![]));
            };
            if !r.preferences.auto_upload && store.status()?.pending_uploads == 0 {
                return Ok((false, vec![]));
            }
            Ok((
                quiet(r) && !r.reading_saves(),
                store.pending_game_details(&owner)?,
            ))
        })
        .await?;
    let Some(session) = state.sharing.next(pending, model::now_ms()) else {
        return Ok(());
    };
    let was_enabled = state.sharing.enabled();
    if !state.sharing.available(lease).await {
        return Ok(());
    }
    if !automatic || !idle(app).await {
        if !was_enabled {
            state.actor.notify();
        }
        return Ok(());
    }
    lease.current()?;
    let busy = Busy::admitted(&state.upload_busy, &state.lifecycle)?;
    let expected = state.actor.epoch.load(Ordering::Acquire);
    let mut lease = lease.clone();
    lease.background = true;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Companion>();
        let admission = busy.clone();
        let mut changed = lease.changed();
        let result = tokio::select! {
            _ = changed.changed() => return,
            result = upload::automatic_run(state.actor.clone(), lease, session.clone(), state.uploads.clone(),
                expected, Arc::new(Mutex::new(upload::Progress::default())), Some(busy)) => result,
        };
        drop(admission);
        if let Err(error) = result {
            if matches!(
                error.code.as_str(),
                "details_deferred" | "upload_cancelled" | "details_disabled"
            ) {
                return;
            }
            if let Ok(mut paused) = state.sharing.paused.lock() {
                let delay =
                    if matches!(error.code.as_str(), "upload_interrupted" | "request_failed") {
                        HOUR / 4
                    } else {
                        24 * HOUR
                    };
                paused.insert(session, model::now_ms() + delay);
            }
        }
        state.actor.notify();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn disabled_servers_cool_down_until_restart_or_the_next_check() {
        assert!(disabled(413, &json!({"code":"uploads_disabled"})));
        assert!(!disabled(413, &json!({"error":"large"})));
        assert!(disabled(404, &json!(null)));
        assert!(!accepts(503) && !accepts(413) && accepts(409));
        let sharing = Sharing::default();
        sharing
            .enabled_until
            .store(model::now_ms() + HOUR, Ordering::Release);
        sharing.unavailable();
        assert_eq!(Sharing::default().check_after.load(Ordering::Acquire), 0);
        assert!(!sharing.enabled());
        assert!(sharing.check_after.load(Ordering::Acquire) > model::now_ms() + HOUR);
    }

    #[test]
    fn a_failed_match_does_not_hold_up_earlier_games() {
        let sharing = Sharing::default();
        let sessions = || vec!["new".into(), "older".into()];
        assert_eq!(sharing.next(sessions(), 0).as_deref(), Some("new"));
        sharing.paused.lock().unwrap().insert("new".into(), 5);
        assert_eq!(sharing.next(sessions(), 1).as_deref(), Some("older"));
        assert_eq!(sharing.next(sessions(), 5).as_deref(), Some("new"));
    }
}
