mod abi;
mod admission;
mod http;
mod intent;
mod ptt;
mod requests;
mod sdk;
mod types;
mod worker;

use intent::{FeedReceipt, IntentGate, SafetyLane};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, SyncSender},
        Arc, Mutex,
    },
};
use tauri::{Emitter, Manager};
use types::{Action, Error, Snapshot};

#[derive(Default)]
pub(super) struct Signals {
    pub auth_epoch: AtomicU64,
    pub leave_epoch: AtomicU64,
    pub leave: AtomicBool,
    pub disconnect: AtomicBool,
    pub stop: AtomicBool,
    pub safety: Mutex<SafetyLane>,
    pub stopped: Mutex<Option<Result<(), ()>>>,
    pub stopped_notify: tokio::sync::Notify,
    pub intent: Mutex<IntentGate>,
    pub snapshot_revision: AtomicU64,
    pub connected_operation: AtomicU64,
    pub social_generation: AtomicU64,
    pub completed: requests::CompletionLane<Command>,
    pub waker: std::sync::OnceLock<SyncSender<Command>>,
}
impl Signals {
    /// The owner thread blocks on its mailbox, so work left elsewhere has to wake it.
    pub fn wake(&self) {
        if let Some(waker) = self.waker.get() {
            // A full mailbox means the owner is already awake.
            let _ = waker.try_send(Command::Wake);
        }
    }
    fn rotate_owner(&self, owner: String) -> Option<u64> {
        let mut gate = self.intent.lock().ok()?;
        gate.owner = owner;
        gate.ticket = types::opaque_id();
        gate.operation += 1;
        // Flags accepted before this rotation belong to the old owner. Ingress
        // sets them under this lock too, so none can cross into the new owner.
        self.leave.store(false, Ordering::Release);
        self.disconnect.store(false, Ordering::Release);
        Some(gate.operation)
    }
    fn priority(
        &self,
        gate: &IntentGate,
        owner: &str,
        disconnect: bool,
    ) -> Result<(), &'static str> {
        if !gate.owns(owner) {
            return Err("voice_changed");
        }
        self.leave_epoch.fetch_add(1, Ordering::AcqRel);
        self.leave.store(true, Ordering::Release);
        if disconnect {
            self.auth_epoch.fetch_add(1, Ordering::AcqRel);
            self.disconnect.store(true, Ordering::Release);
        }
        self.wake();
        Ok(())
    }
    fn overflow_feed(&self, revision: u64, feed: FeedReceipt, session: &str) {
        if let Ok(mut safety) = self.safety.lock() {
            safety.lost_receipt(revision, session, feed);
        }
        self.wake();
    }
    pub(super) fn overflow_auth(&self, revision: u64, auth: u64) {
        if let Ok(mut safety) = self.safety.lock() {
            safety.auth_lost(revision, auth);
        }
        self.wake();
    }
}
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct FeedOwner {
    pub generation: u64,
    pub epoch: u64,
}
#[derive(Clone, Copy)]
pub(super) struct PlacementWitness {
    pub operation: u64,
    pub connected_operation: u64,
}
// Both lanes are bounded; keep owned responses and admission leases inline rather
// than adding a separate allocation to every HTTP completion.
#[allow(clippy::large_enum_variant)]
pub(super) enum Command {
    Wake,
    CheckIdle(tokio::sync::oneshot::Sender<bool>),
    Action {
        owner: String,
        revision: u64,
        auth: u64,
        leave: u64,
        ticket: String,
        operation: u64,
        action: Action,
    },
    Http {
        auth: u64,
        revision: u64,
        session_epoch: u64,
        feed: Option<FeedReceipt>,
        presence_epoch: u64,
        policy_generation: u64,
        kind: &'static str,
        result: Result<http::Response, String>,
    },
    View {
        revision: u64,
        feed: FeedReceipt,
        witness: PlacementWitness,
        view: types::View,
    },
    MatchState {
        revision: u64,
        feed: FeedReceipt,
        summary: http::Summary,
    },
    FeedOpened {
        revision: u64,
        feed: FeedReceipt,
        session: String,
    },
    SocialChanged {
        revision: u64,
    },
}
pub struct Discord {
    snapshot: Arc<Mutex<Snapshot>>,
    sender: SyncSender<Command>,
    signals: Arc<Signals>,
    actions: Mutex<VecDeque<(String, String)>>,
}
pub fn start(app: &tauri::AppHandle) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let snapshot = Arc::new(Mutex::new(Snapshot::default()));
    let signals = Arc::<Signals>::default();
    let _ = signals.waker.set(sender.clone());
    if let Ok(reservation) = app
        .state::<crate::account::AccountState>()
        .reserve_credentials()
    {
        let signals = signals.clone();
        let mut changed = reservation.changed;
        tauri::async_runtime::spawn(async move {
            while changed.changed().await.is_ok() {
                signals.wake();
            }
        });
    }
    if let (Ok(snapshot), Ok(mut gate)) = (snapshot.lock(), signals.intent.lock()) {
        gate.ticket = snapshot.voice_intent_ticket.clone();
        gate.owner = snapshot.owner_id.clone();
    }
    app.manage(Discord {
        snapshot: snapshot.clone(),
        sender: sender.clone(),
        signals: signals.clone(),
        actions: Mutex::default(),
    });
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("discord-social".into())
        .spawn(move || worker::run(app, receiver, snapshot, signals));
}
#[tauri::command]
pub fn discord_snapshot(
    state: tauri::State<'_, Discord>,
    account: tauri::State<'_, crate::account::AccountState>,
) -> Result<Snapshot, Error> {
    let snapshot = state
        .snapshot
        .lock()
        .map_err(|_| Error::from("sdk_failed"))?;
    if snapshot.account_id.is_some() && !account.is_revision(snapshot.account_revision) {
        return Err("voice_changed".into());
    }
    Ok(snapshot.clone())
}
#[tauri::command]
pub fn discord_action(
    app: tauri::AppHandle,
    state: tauri::State<'_, Discord>,
    account: tauri::State<'_, crate::account::AccountState>,
    owner_id: String,
    action_id: String,
    voice_intent_ticket: Option<String>,
    action: Action,
) -> Result<ActionReceipt, Error> {
    if state.signals.stop.load(Ordering::Acquire) {
        return Err("shutdown_failed".into());
    }
    if !action.bounded() {
        return Err("invalid_voice_request".into());
    }
    if !crate::transport::valid_id(&action_id) || action_id.len() < 8 {
        return Err("invalid_voice_request".into());
    }
    let current_owner = state
        .snapshot
        .lock()
        .map_err(|_| Error::from("sdk_failed"))?
        .owner_id
        .clone();
    if owner_id != current_owner {
        return Err("voice_changed".into());
    }
    let mut actions = state
        .actions
        .lock()
        .map_err(|_| Error::from("sdk_failed"))?;
    let mut gate = state
        .signals
        .intent
        .lock()
        .map_err(|_| Error::from("sdk_failed"))?;
    // Owner rotation uses this same lock. The earlier snapshot read is only an
    // early rejection; it is not authority for priority actions.
    if !gate.owns(&owner_id) {
        return Err("voice_changed".into());
    }
    if actions
        .iter()
        .any(|(o, a)| o == &owner_id && a == &action_id)
    {
        return Ok(ActionReceipt {
            voice_intent_ticket: gate.ticket.clone(),
            revision: state.signals.snapshot_revision.load(Ordering::Acquire),
        });
    }
    let reservation = account
        .reserve_credentials()
        .map_err(|_| Error::from("sign_in_required"))?;
    let fenced = matches!(
        action,
        Action::Join { .. } | Action::Move { .. } | Action::SelectSession { .. }
    );
    let _admission = if fenced {
        Some(crate::companion::admit(&app).ok_or_else(|| Error::from("voice_busy"))?)
    } else {
        None
    };
    let (new_ticket, operation) = gate
        .prepare(
            voice_intent_ticket.as_deref(),
            fenced,
            matches!(action, Action::Leave { .. } | Action::Disconnect { .. }),
        )
        .map_err(Error::from)?;
    // Priority safety signals cannot be starved by a full UI/HTTP mailbox.
    if matches!(action, Action::Leave { .. } | Action::Disconnect { .. }) {
        state
            .signals
            .priority(
                &gate,
                &owner_id,
                matches!(action, Action::Disconnect { .. }),
            )
            .map_err(Error::from)?;
    } else {
        state
            .sender
            .try_send(Command::Action {
                owner: owner_id.clone(),
                revision: reservation.revision,
                auth: state.signals.auth_epoch.load(Ordering::Acquire),
                leave: state.signals.leave_epoch.load(Ordering::Acquire),
                ticket: new_ticket.clone(),
                operation,
                action,
            })
            .map_err(|_| Error::from("voice_busy"))?;
    }
    if gate.ticket != new_ticket {
        gate.ticket = new_ticket.clone();
        gate.operation = operation;
        if let Ok(mut snapshot) = state.snapshot.lock() {
            snapshot.voice_intent_ticket = new_ticket.clone();
            snapshot.revision = state
                .signals
                .snapshot_revision
                .fetch_add(1, Ordering::AcqRel)
                + 1;
            let _ = app.emit("discord-state", snapshot.clone());
        }
    }
    if actions.len() >= 256 {
        actions.pop_front();
    }
    actions.push_back((owner_id, action_id));
    Ok(ActionReceipt {
        voice_intent_ticket: new_ticket,
        revision: state.signals.snapshot_revision.load(Ordering::Acquire),
    })
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionReceipt {
    pub voice_intent_ticket: String,
    pub revision: u64,
}

/// Called exclusively by native authenticated transport before JS forwarding.
pub fn observe_socket(
    app: &tauri::AppHandle,
    revision: u64,
    generation: u64,
    epoch: u64,
    path: &str,
    text: &str,
) {
    let Some(state) = app.try_state::<Discord>() else {
        return;
    };
    let Some(session) = path
        .strip_prefix("/parties/session/")
        .filter(|v| crate::transport::valid_id(v))
    else {
        return;
    };
    let owner = FeedOwner { generation, epoch };
    let Some(feed) = state
        .signals
        .safety
        .lock()
        .ok()
        .and_then(|s| s.receipt(revision, session, owner))
    else {
        return;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return;
    };
    let operation = state
        .signals
        .intent
        .lock()
        .map(|g| g.operation)
        .unwrap_or(u64::MAX);
    let witness = PlacementWitness {
        operation,
        connected_operation: state.signals.connected_operation.load(Ordering::Acquire),
    };
    if value.get("type").and_then(serde_json::Value::as_str) == Some("voice-state") {
        if let Some(view) = value
            .get("voice")
            .and_then(|v| serde_json::from_value::<types::View>(v.clone()).ok())
            .filter(|v| v.session_id == session)
        {
            if state
                .sender
                .try_send(Command::View {
                    revision,
                    feed,
                    witness,
                    view,
                })
                .is_err()
            {
                state.signals.overflow_feed(revision, feed, session);
            }
        }
    } else if value.get("type").and_then(serde_json::Value::as_str) == Some("session-state") {
        if let Some(summary) = value
            .pointer("/snapshot/session")
            .and_then(|v| serde_json::from_value::<http::Summary>(v.clone()).ok())
            .filter(|v| v.session_id == session)
        {
            if state
                .sender
                .try_send(Command::MatchState {
                    revision,
                    feed,
                    summary,
                })
                .is_err()
            {
                state.signals.overflow_feed(revision, feed, session);
            }
        }
    }
}
pub fn observe_socket_opened(
    app: &tauri::AppHandle,
    revision: u64,
    generation: u64,
    epoch: u64,
    path: &str,
) {
    let Some(state) = app.try_state::<Discord>() else {
        return;
    };
    let Some(session) = path
        .strip_prefix("/parties/session/")
        .filter(|v| crate::transport::valid_id(v))
    else {
        return;
    };
    let owner = FeedOwner { generation, epoch };
    let Some(feed) = state.signals.safety.lock().ok().and_then(|mut s| {
        if !s.open(revision, session, owner) {
            return None;
        }
        s.receipt(revision, session, owner)
    }) else {
        return;
    };
    if state
        .sender
        .try_send(Command::FeedOpened {
            revision,
            feed,
            session: session.into(),
        })
        .is_err()
    {
        state.signals.overflow_feed(revision, feed, session);
    }
}
pub fn observe_socket_closed(
    app: &tauri::AppHandle,
    revision: u64,
    generation: u64,
    epoch: u64,
    path: &str,
) {
    feed_lost(app, revision, generation, epoch, path, true);
}
pub fn observe_socket_paused(
    app: &tauri::AppHandle,
    revision: u64,
    generation: u64,
    epoch: u64,
    path: &str,
) {
    feed_lost(app, revision, generation, epoch, path, false);
}
fn feed_lost(
    app: &tauri::AppHandle,
    revision: u64,
    generation: u64,
    epoch: u64,
    path: &str,
    permanent: bool,
) {
    let Some(state) = app.try_state::<Discord>() else {
        return;
    };
    let Some(session) = path
        .strip_prefix("/parties/session/")
        .filter(|v| crate::transport::valid_id(v))
    else {
        return;
    };
    if let Ok(mut safety) = state.signals.safety.lock() {
        safety.lost(
            revision,
            session,
            FeedOwner { generation, epoch },
            permanent,
        );
    };
    state.signals.wake();
}
pub fn observe_social_change(app: &tauri::AppHandle, revision: u64, path: &str) {
    if path == "/api/social/privacy" || path.starts_with("/api/social/controls/") {
        if let Some(state) = app.try_state::<Discord>() {
            if app
                .state::<crate::account::AccountState>()
                .at_revision(revision, || {
                    state
                        .signals
                        .social_generation
                        .fetch_add(1, Ordering::AcqRel)
                })
                .is_none()
            {
                return;
            }
            if state
                .sender
                .try_send(Command::SocialChanged { revision })
                .is_err()
            {
                state
                    .signals
                    .overflow_auth(revision, state.signals.auth_epoch.load(Ordering::Acquire));
            }
        }
    }
}
pub async fn idle_for_update(app: &tauri::AppHandle) -> bool {
    let (reply, ready) = tokio::sync::oneshot::channel();
    let state = app.state::<Discord>();
    state.sender.try_send(Command::CheckIdle(reply)).is_ok() && ready.await.unwrap_or(false)
}
pub fn request_stop(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<Discord>() {
        state.signals.auth_epoch.fetch_add(1, Ordering::AcqRel);
        state.signals.stop.store(true, Ordering::Release);
        state.signals.wake();
    }
}
/// Host must require this AND companion's completion proof for normal exit.
pub fn shutdown_complete(app: &tauri::AppHandle) -> bool {
    app.try_state::<Discord>().is_none_or(|state| {
        state
            .signals
            .stopped
            .lock()
            .is_ok_and(|result| *result == Some(Ok(())))
    })
}
pub fn prepare_application_update(
    app: tauri::AppHandle,
) -> futures_util::future::BoxFuture<'static, Result<(), ()>> {
    Box::pin(async move {
        let Some(state) = app.try_state::<Discord>() else {
            return Ok(());
        };
        state.signals.stop.store(true, Ordering::Release);
        state.signals.auth_epoch.fetch_add(1, Ordering::AcqRel);
        state.signals.wake();
        tokio::time::timeout(std::time::Duration::from_secs(8), async {
            let notified = state.signals.stopped_notify.notified();
            if let Some(result) = *state.signals.stopped.lock().map_err(|_| ())? {
                return result;
            }
            notified.await;
            state
                .signals
                .stopped
                .lock()
                .map_err(|_| ())?
                .unwrap_or(Err(()))
        })
        .await
        .map_err(|_| ())?
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn full_command_mailbox_cannot_discard_native_http_handshake_completions() {
        let signals = Signals::default();
        let (sender, receiver) = mpsc::sync_channel(1);
        assert!(sender
            .try_send(Command::SocialChanged { revision: 1 })
            .is_ok());
        assert!(sender
            .try_send(Command::SocialChanged { revision: 1 })
            .is_err());
        for kind in ["config", "descriptor", "social", "refresh"] {
            let permit = signals.completed.reserve().unwrap();
            signals.completed.complete(
                permit,
                Command::Http {
                    auth: 1,
                    revision: 1,
                    session_epoch: 0,
                    feed: None,
                    presence_epoch: 0,
                    policy_generation: 1,
                    kind,
                    result: Err("voice_unavailable".into()),
                },
            );
        }
        assert_eq!(signals.completed.drain().len(), 4);
        assert!(receiver.try_recv().is_ok());
    }
    #[test]
    fn priority_owner_check_and_rotation_share_the_ticket_lock_without_a_mailbox() {
        let signals = Signals::default();
        signals.rotate_owner("old-owner".into()).unwrap();
        {
            let gate = signals.intent.lock().unwrap();
            signals.priority(&gate, "old-owner", true).unwrap();
        }
        assert!(signals.leave.load(Ordering::Acquire));
        assert!(signals.disconnect.load(Ordering::Acquire));
        signals.rotate_owner("new-owner".into()).unwrap();
        assert!(!signals.leave.load(Ordering::Acquire));
        assert!(!signals.disconnect.load(Ordering::Acquire));
        let gate = signals.intent.lock().unwrap();
        assert!(signals.priority(&gate, "old-owner", true).is_err());
        assert!(!signals.disconnect.load(Ordering::Acquire));
        signals.priority(&gate, "new-owner", false).unwrap();
        assert!(signals.leave.load(Ordering::Acquire));
    }
}
