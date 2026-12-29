use super::{
    http::{self, Request, Response, Saved},
    intent::{AudioGate, FeedReceipt, FeedState, Intent},
    ptt::{self, Ptt},
    requests::{Backoff, Flight, PolicyRead},
    sdk::{self, Event, Sdk},
    types::*,
    Command, FeedOwner, PlacementWitness, Signals,
};
use crate::account::AccountState;
use std::{
    collections::{HashMap, HashSet},
    sync::{atomic::Ordering, mpsc::Receiver, Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};

struct Actor {
    app: tauri::AppHandle,
    snapshot: Arc<Mutex<Snapshot>>,
    signals: Arc<Signals>,
    state: Snapshot,
    account_revision: u64,
    auth: u64,
    config: Option<Config>,
    saved: Option<Saved>,
    sdk: Option<Sdk>,
    ptt: Option<Ptt>,
    verifier: Option<String>,
    intent: Intent,
    call_serial: Option<u64>,
    call_room: Option<String>,
    session_epoch: u64,
    descriptor: Option<Descriptor>,
    feed_live: bool,
    observed_revision: Option<u64>,
    feeds: HashMap<String, FeedState>,
    retired_feed_generation: u64,
    operation: u64,
    descriptor_pending: bool,
    descriptor_again: bool,
    admission_requested: bool,
    admission_needs_read: bool,
    voice_admission_ready: bool,
    admission: Option<http::AdmissionAttempt>,
    admission_lease: Option<http::AdmissionLease>,
    config_pending: bool,
    social_read: PolicyRead,
    refresh_flight: Flight,
    retry: Backoff,
    explicit_enable: bool,
    social_ready: bool,
    visible: bool,
    call_wake: bool,
    controls: HashSet<String>,
    blocked_discord: HashSet<u64>,
    peer_settings: HashMap<u64, (bool, f32)>,
    members: HashMap<u64, String>,
    friends: HashMap<String, sdk::Friend>,
    invites: HashMap<String, sdk::InviteData>,
    speaking: HashMap<u64, bool>,
    accepted_match: Option<http::Match>,
    presence_epoch: u64,
    audio_gate: AudioGate,
    dirty: bool,
    last_emit: Instant,
    stopping_failed: bool,
    stop_handled: bool,
    ptt_locked: bool,
}
pub fn run(
    app: tauri::AppHandle,
    receiver: Receiver<Command>,
    snapshot: Arc<Mutex<Snapshot>>,
    signals: Arc<Signals>,
) {
    let revision = app
        .state::<AccountState>()
        .snapshot()
        .map(|(_, r, _)| r)
        .unwrap_or(0);
    let state = snapshot.lock().map(|v| v.clone()).unwrap_or_default();
    let mut actor = Actor {
        app,
        snapshot,
        signals,
        state,
        account_revision: revision,
        auth: 0,
        config: None,
        saved: None,
        sdk: None,
        ptt: None,
        verifier: None,
        intent: Intent::default(),
        call_serial: None,
        call_room: None,
        session_epoch: 0,
        descriptor: None,
        feed_live: false,
        observed_revision: None,
        feeds: HashMap::new(),
        retired_feed_generation: 0,
        operation: 0,
        descriptor_pending: false,
        descriptor_again: false,
        admission_requested: false,
        admission_needs_read: false,
        voice_admission_ready: false,
        admission: None,
        admission_lease: None,
        config_pending: false,
        social_read: PolicyRead::default(),
        refresh_flight: Flight::default(),
        retry: Backoff::default(),
        explicit_enable: false,
        social_ready: false,
        visible: false,
        call_wake: false,
        controls: HashSet::new(),
        blocked_discord: HashSet::new(),
        peer_settings: HashMap::new(),
        members: HashMap::new(),
        friends: HashMap::new(),
        invites: HashMap::new(),
        speaking: HashMap::new(),
        accepted_match: None,
        presence_epoch: 0,
        audio_gate: AudioGate::default(),
        dirty: true,
        last_emit: Instant::now(),
        stopping_failed: false,
        stop_handled: false,
        ptt_locked: false,
    };
    actor.restore_config();
    let mut pending = None;
    loop {
        actor.safety();
        if actor.stop_handled && !actor.stopping_failed {
            return;
        }
        if actor.stopping_failed {
            // Drop leases; never apply quarantined results. A failed teardown
            // stays on this owner thread, pumping releases without reuse/unload.
            let _ = actor.signals.completed.drain();
            if let Some(sdk) = actor.sdk.as_mut() {
                sdk.pump();
                let _ = sdk.events.drain();
            }
            std::thread::sleep(Duration::from_millis(10));
            continue;
        }
        let completions = actor.signals.completed.drain();
        let settled = !completions.is_empty();
        for command in completions {
            actor.command(command);
        }
        if settled && actor.social_read.needs_read() {
            actor.fetch_social();
        }
        // Bound command work so a burst cannot starve the callback pump.
        for command in pending
            .take()
            .into_iter()
            .chain(receiver.try_iter().take(32))
        {
            actor.command(command);
        }
        if let Some(sdk) = actor.sdk.as_mut() {
            sdk.pump();
            let events = sdk.events.drain();
            let overflow = sdk.events.overflow.swap(false, Ordering::AcqRel);
            if overflow {
                actor.fail_audio("sdk_failed");
            }
            // Completion/control events are still drained on a data overflow;
            // dropping EndCalls would strand the serialized move handshake.
            for event in events {
                if event.epoch == actor.auth {
                    actor.event(event.event);
                }
            }
        }
        actor.advance_call();
        actor.update_ptt();
        if actor.retry.due(Instant::now()) {
            if actor.config.is_none() {
                actor.restore_config();
            } else {
                actor.refresh();
            }
        }
        if actor.state.status == "ready"
            && actor
                .saved
                .as_ref()
                .is_some_and(|s| s.expires_at <= http::now() + 120)
        {
            actor.refresh();
        }
        actor.emit(false);
        // No fetch polling; the timeout solely drives SDK callback delivery, expiry
        // and retries. Commands and signals end the wait at once.
        let wait = next_wake(
            actor.sdk.is_some(),
            actor.in_call(),
            actor.dirty,
            actor.retry.remaining(Instant::now()),
        );
        pending = match wait {
            Some(wait) => receiver.recv_timeout(wait).ok(),
            None => receiver.recv().ok(),
        };
    }
}
/// How long the owner may sleep before it has something to do on its own.
fn next_wake(sdk: bool, in_call: bool, dirty: bool, retry: Option<Duration>) -> Option<Duration> {
    let pump = sdk.then(|| Duration::from_millis(if in_call { 10 } else { 100 }));
    let publish = dirty.then(|| Duration::from_millis(50));
    pump.into_iter().chain(publish).chain(retry).min()
}
/// The push-to-talk hook to keep installed, as "is it the mouse one".
fn wanted_hook(audio_mode: &str, call_status: &str, key: u32) -> Option<bool> {
    (audio_mode == "ptt" && matches!(call_status, "joining" | "moving" | "connected"))
        .then(|| ptt::mouse_button(key))
}
impl Actor {
    fn error(&mut self, code: &str) {
        self.state.error_code = Some(code.into());
        self.state.error_stage = None;
        self.state.sdk_error = None;
        self.dirty = true;
    }
    fn emit(&mut self, force: bool) {
        if self.state.account_id.is_some()
            && !self
                .app
                .state::<AccountState>()
                .is_revision(self.account_revision)
        {
            return;
        }
        if !self.dirty || (!force && self.last_emit.elapsed() < Duration::from_millis(50)) {
            return;
        }
        let Ok(gate) = self.signals.intent.lock() else {
            return;
        };
        self.state.voice_intent_ticket = gate.ticket.clone();
        self.state.account_revision = self.account_revision;
        self.state.revision = self
            .signals
            .snapshot_revision
            .fetch_add(1, Ordering::AcqRel)
            + 1;
        self.dirty = false;
        self.last_emit = Instant::now();
        if let Ok(mut target) = self.snapshot.lock() {
            *target = self.state.clone();
        }
        let _ = self.app.emit("discord-state", self.state.clone());
    }
    fn http(&mut self, work: Request, kind: &'static str) -> bool {
        let account = self.app.state::<AccountState>();
        let Ok(reservation) = account.reserve_credentials() else {
            self.error("sign_in_required");
            return false;
        };
        if reservation.revision != self.account_revision {
            return false;
        }
        let Some(permit) = self.signals.completed.reserve() else {
            self.error("voice_busy");
            return false;
        };
        let app = self.app.clone();
        let signals = self.signals.clone();
        let auth = self.auth;
        let revision = self.account_revision;
        let session_epoch = self.session_epoch;
        let feed = self.selected_feed();
        let presence_epoch = self.presence_epoch;
        // Use the generation installed by begin(), not a second ingress read:
        // an invalidation between begin and dispatch must still stale this GET.
        let policy_generation = self.social_read.generation().unwrap_or(0);
        tauri::async_runtime::spawn(async move {
            let result = http::run(app, reservation, work).await;
            if signals.stop.load(Ordering::Acquire)
                || auth != signals.auth_epoch.load(Ordering::Acquire)
            {
                return;
            }
            signals.completed.complete(
                permit,
                Command::Http {
                    auth,
                    revision,
                    session_epoch,
                    feed,
                    presence_epoch,
                    policy_generation,
                    kind,
                    result,
                },
            );
            signals.wake();
        });
        true
    }
    fn restore_config(&mut self) {
        let signed_in = self
            .app
            .state::<AccountState>()
            .snapshot()
            .is_ok_and(|(token, _, _)| token.is_some());
        if signed_in && self.state.available && !self.config_pending {
            self.config_pending = true;
            if !self.http(Request::Config, "config") {
                self.config_pending = false;
            }
        }
    }
    fn safety(&mut self) {
        let changed = !self
            .app
            .state::<AccountState>()
            .is_revision(self.account_revision);
        if changed {
            self.signals.auth_epoch.fetch_add(1, Ordering::AcqRel);
            // Publish an empty new owner before waiting for provider teardown;
            // another account must never see the old account's social cache.
            self.state.account_id = None;
            self.state.player_id = None;
            self.state.friends.clear();
            self.state.invites.clear();
            self.state.rooms.clear();
            self.state.disconnected.clear();
            self.state.input_devices.clear();
            self.state.output_devices.clear();
            self.state.settings = Settings::default();
            self.state.call_status = "disconnected".into();
            self.state.room_key = None;
            self.state.ptt_active = false;
            self.state.self_muted = false;
            self.state.self_deafened = false;
            self.reset_owner(false);
            self.state.status = "stopping".into();
            self.emit(true);
            let _ = self.close(false);
            self.account_revision = self
                .app
                .state::<AccountState>()
                .snapshot()
                .map(|(_, r, _)| r)
                .unwrap_or(self.account_revision + 1);
            self.auth = self.signals.auth_epoch.load(Ordering::Acquire);
            self.config = None;
            self.state.account_id = None;
            self.state.player_id = None;
            self.restore_config();
        }
        if self.signals.leave.swap(false, Ordering::AcqRel) {
            self.clear_voice_intent();
        }
        let (revision, auth, losses) = self
            .signals
            .safety
            .lock()
            .map(|mut safety| safety.drain())
            .unwrap_or_default();
        self.apply_safety(revision, auth, losses);
        if self.signals.disconnect.swap(false, Ordering::AcqRel) {
            self.state.friends.clear();
            self.state.invites.clear();
            self.state.rooms.clear();
            self.state.disconnected.clear();
            self.reset_owner(true);
            self.state.status = "stopping".into();
            self.emit(true);
            let _ = self.close(true);
            self.auth = self.signals.auth_epoch.load(Ordering::Acquire);
        }
        if self.signals.stop.load(Ordering::Acquire) && !self.stop_handled {
            let result = self.close(false);
            self.state.status = "stopping".into();
            self.emit(true);
            self.stop_handled = true;
            if let Ok(mut stopped) = self.signals.stopped.lock() {
                *stopped = Some(result);
            }
            self.signals.stopped_notify.notify_waiters();
        }
    }
    fn apply_safety(
        &mut self,
        revision: u64,
        auth: Option<u64>,
        losses: Vec<(String, FeedOwner, bool)>,
    ) {
        if revision == self.account_revision {
            if auth.is_some_and(|auth| auth >= self.auth) {
                self.fail_audio("sdk_failed");
                self.invalidate_social();
            }
            for (session, feed, permanent) in losses {
                if self
                    .feeds
                    .get(&session)
                    .is_none_or(|current| feed >= current.owner)
                {
                    self.retired_feed_generation =
                        self.retired_feed_generation.max(feed.generation);
                    if self.feeds.contains_key(&session) || self.feeds.len() < 8 {
                        let mut tombstone = FeedState::new(feed);
                        tombstone.lost(feed, permanent);
                        self.feeds.insert(session.clone(), tombstone);
                    }
                    if self.state.session_id.as_deref() == Some(&session) {
                        self.lose_feed();
                    }
                }
            }
        }
    }
    fn reset_owner(&mut self, keep_feeds: bool) {
        let owner = opaque_id();
        if let Some(operation) = self.signals.rotate_owner(owner.clone()) {
            self.operation = operation;
        }
        self.state.owner_id = owner;
        self.state.session_id = None;
        self.descriptor = None;
        self.accepted_match = None;
        if !keep_feeds {
            self.feeds.clear();
        }
        self.signals.connected_operation.store(0, Ordering::Release);
        self.feed_live = false;
        self.observed_revision = None;
        self.session_epoch += 1;
        self.intent.select_session();
        self.members.clear();
        self.peer_settings.clear();
        self.dirty = true;
    }
    fn command(&mut self, command: Command) {
        match command {
            Command::Wake => {}
            Command::CheckIdle(reply) => {
                let _ = reply.send(
                    !self.in_call()
                        && self.intent.desired.is_none()
                        && self.state.room_key.is_none()
                        && self.state.call_status == "disconnected",
                );
            }
            _ if self.signals.stop.load(Ordering::Acquire) => {}
            Command::Action {
                owner,
                revision,
                auth,
                leave,
                ticket,
                operation,
                action,
            } => {
                if revision != self.account_revision
                    || auth != self.auth
                    || owner != self.state.owner_id
                    || !self.app.state::<AccountState>().is_revision(revision)
                {
                    return;
                }
                if matches!(
                    action,
                    Action::Join { .. } | Action::Move { .. } | Action::SelectSession { .. }
                ) {
                    if leave != self.signals.leave_epoch.load(Ordering::Acquire)
                        || !self
                            .signals
                            .intent
                            .lock()
                            .is_ok_and(|g| g.accepts(&ticket, operation))
                    {
                        return;
                    }
                    self.operation = operation;
                }
                self.action(action);
            }
            Command::Http {
                auth,
                revision,
                session_epoch,
                feed,
                presence_epoch,
                policy_generation,
                kind,
                result,
            } => {
                if auth != self.auth
                    || auth != self.signals.auth_epoch.load(Ordering::Acquire)
                    || revision != self.account_revision
                    || !self.app.state::<AccountState>().is_revision(revision)
                {
                    return;
                }
                if matches!(kind, "descriptor" | "admit" | "match")
                    && session_epoch != self.session_epoch
                {
                    return;
                }
                if kind == "match" && !self.match_completion_current(feed, presence_epoch) {
                    return;
                }
                if kind == "social"
                    && !self.social_read.complete(
                        policy_generation,
                        self.signals.social_generation.load(Ordering::Acquire),
                    )
                {
                    self.invalidate_social();
                    return;
                }
                self.response(kind, result);
            }
            Command::View {
                revision,
                feed,
                witness,
                view,
            } => {
                if revision != self.account_revision
                    || self.state.session_id.as_deref() != Some(&view.session_id)
                    || !self.feed_active(&view.session_id, feed)
                {
                    return;
                }
                self.feed_live = true;
                self.call_wake = true;
                let rooms_changed = self.descriptor.as_ref().is_some_and(|d| {
                    d.view.room_keys.iter().collect::<HashSet<_>>()
                        != view.room_keys.iter().collect::<HashSet<_>>()
                });
                if rooms_changed {
                    self.leave();
                }
                if !view.can_join
                    || view.removed
                    || !matches!(view.venue, Venue::Native)
                    || terminal(&view.phase)
                {
                    self.leave();
                }
                if terminal(&view.phase) {
                    self.accepted_match = None;
                    self.publish_presence();
                }
                // Apply the trusted transition immediately. Fetching a descriptor
                // later must not turn a disconnected-at-transition join into a split.
                self.placement(&view, Some(witness));
                if self.observed_revision.is_none_or(|r| view.revision > r) {
                    self.observed_revision = Some(view.revision);
                    self.audio_gate.invalidate();
                    self.apply_mute();
                    self.fetch_descriptor(false);
                }
            }
            Command::MatchState {
                revision,
                feed,
                summary,
            } => {
                if revision == self.account_revision
                    && self.state.session_id.as_deref() == Some(&summary.session_id)
                    && self.feed_active(&summary.session_id, feed)
                    && self
                        .accepted_match
                        .as_ref()
                        .is_none_or(|m| m.session.version <= summary.version)
                {
                    if self
                        .accepted_match
                        .as_ref()
                        .is_some_and(|m| m.session.mode != summary.mode)
                    {
                        self.leave();
                    }
                    if terminal(&summary.phase) {
                        self.leave();
                    }
                    self.accepted_match = Some(http::Match { session: summary });
                    self.publish_presence();
                    self.rebuild_friends();
                }
            }
            Command::FeedOpened {
                revision,
                feed,
                session,
            } => {
                // Consume a pause/loss and its quick resume atomically with
                // checking the new open. Otherwise the only resume command can
                // be rejected merely because its older loss is still latched.
                let (open, (lost_revision, auth, losses)) = self
                    .signals
                    .safety
                    .lock()
                    .map(|mut s| {
                        if s.is_open_receipt(revision, &session, feed) {
                            (true, s.drain())
                        } else {
                            Default::default()
                        }
                    })
                    .unwrap_or_default();
                self.apply_safety(lost_revision, auth, losses);
                if revision != self.account_revision || !open {
                    return;
                }
                let was_current = self.feed_live && self.selected_feed() == Some(feed);
                let accepted = if let Some(current) = self.feeds.get_mut(&session) {
                    current.adopt(feed)
                } else {
                    if feed.owner.generation <= self.retired_feed_generation {
                        return;
                    }
                    if self.feeds.len() >= 8 {
                        let old = self
                            .feeds
                            .iter()
                            .filter(|(_, value)| !value.live)
                            .min_by_key(|(_, value)| value.owner.generation)
                            .map(|(key, value)| (key.clone(), value.owner.generation));
                        if let Some((old, generation)) = old {
                            self.feeds.remove(&old);
                            self.retired_feed_generation =
                                self.retired_feed_generation.max(generation);
                        }
                    }
                    if self.feeds.len() < 8 {
                        let mut current = FeedState::new(feed.owner);
                        current.adopt(feed);
                        self.feeds.insert(session.clone(), current);
                        true
                    } else {
                        false
                    }
                };
                if accepted && self.state.session_id.as_deref() == Some(&session) {
                    if !was_current {
                        if self.call_serial.is_some() {
                            self.fail_audio("voice_changed");
                        }
                        self.presence_epoch += 1;
                        self.accepted_match = None;
                        self.publish_presence();
                    }
                    self.feed_live = true;
                    self.call_wake = true;
                    if !was_current {
                        self.fetch_match();
                    }
                }
            }
            Command::SocialChanged { revision } => {
                if revision != self.account_revision {
                    return;
                }
                self.invalidate_social();
            }
        }
    }
    fn action(&mut self, action: Action) {
        self.state.begin_action(&action);
        self.dirty = true;
        if matches!(
            action,
            Action::Settings { .. }
                | Action::Relationship { .. }
                | Action::FriendRequest { .. }
                | Action::Invite { .. }
        ) && self.sdk.as_ref().is_some_and(|sdk| !sdk.can_issue())
        {
            self.error("voice_busy");
            return;
        }
        match action {
            Action::Enable {} => {
                if !self.state.available {
                    let code = self
                        .state
                        .unavailable_reason
                        .clone()
                        .unwrap_or_else(|| "sdk_missing".into());
                    self.error(&code);
                    return;
                }
                if !self
                    .app
                    .state::<AccountState>()
                    .snapshot()
                    .is_ok_and(|(token, _, _)| token.is_some())
                {
                    self.error("sign_in_required");
                    return;
                }
                if self.stopping_failed {
                    self.error("shutdown_failed");
                    return;
                }
                if self.sdk.is_some() {
                    if self.state.status != "error" {
                        return;
                    }
                    self.auth = self.signals.auth_epoch.fetch_add(1, Ordering::AcqRel) + 1;
                    if self.close(true).is_err() {
                        self.error("shutdown_failed");
                        return;
                    }
                }
                self.explicit_enable = true;
                self.config = None;
                self.restore_config();
            }
            Action::Disconnect {} | Action::Leave {} => {} // Priority ingress handles these.
            Action::SelectSession { session_id } => {
                if session_id
                    .as_ref()
                    .is_some_and(|s| !crate::transport::valid_id(s))
                {
                    self.error("invalid_voice_request");
                    return;
                }
                if self.state.session_id == session_id {
                    if self.intent.connected {
                        self.signals
                            .connected_operation
                            .store(self.operation, Ordering::Release);
                    }
                    return;
                }
                if self.intent.desired.is_some() {
                    self.error("voice_changed");
                    return;
                }
                self.remove_admission();
                self.admission = None;
                self.session_epoch += 1;
                self.state.session_id = session_id;
                self.descriptor = None;
                self.accepted_match = None;
                self.feed_live = self
                    .state
                    .session_id
                    .as_ref()
                    .is_some_and(|id| self.feeds.get(id).is_some_and(|feed| feed.live));
                self.observed_revision = None;
                self.descriptor_pending = false;
                self.descriptor_again = false;
                self.intent.select_session();
                self.members.clear();
                self.speaking.clear();
                self.peer_settings.clear();
                self.state.rooms.clear();
                self.state.disconnected.clear();
                self.publish_presence();
                self.fetch_descriptor(false);
                self.fetch_match();
            }
            Action::Join { room_key } => {
                if self.state.status != "ready" {
                    self.error("sdk_authorization_required");
                    return;
                }
                if self.state.session_id.is_none() {
                    self.error("voice_changed");
                    return;
                }
                if self.intent.desired.is_some() {
                    if self.intent.connected {
                        self.signals
                            .connected_operation
                            .store(self.operation, Ordering::Release);
                    }
                    return;
                }
                let room = room_key.unwrap_or_else(|| "all".into());
                if self
                    .descriptor
                    .as_ref()
                    .is_some_and(|descriptor| !descriptor.offers_room(&room))
                {
                    self.error("voice_changed");
                    return;
                }
                self.intent.join(Some(room));
                self.descriptor = None;
                self.admission_needs_read = true;
                self.voice_admission_ready = false;
                self.call_wake = true;
                self.state.call_status = "joining".into();
                self.fetch_social();
                self.fetch_descriptor(true);
            }
            Action::Move { room_key: key } => {
                if !room_key(&key) || self.intent.desired.is_none() || !self.allowed_room(&key) {
                    self.error("voice_changed");
                    return;
                }
                self.intent.move_to(key);
                self.call_wake = true;
                self.state.call_status = "moving".into();
                self.end_current();
            }
            Action::SelfMute { muted } => {
                self.state.self_muted = muted;
                self.apply_mute();
            }
            Action::SelfDeafen { deafened } => {
                self.state.self_deafened = deafened;
                self.apply_mute();
            }
            Action::Peer {
                member_id,
                muted,
                volume,
            } => {
                if !volume.is_finite() || !(0. ..=200.).contains(&volume) {
                    self.error("invalid_voice_request");
                    return;
                }
                let id = self
                    .members
                    .iter()
                    .find(|(_, v)| **v == member_id)
                    .map(|(id, _)| *id);
                let Some(id) = id else {
                    self.error("voice_changed");
                    return;
                };
                let actual = self
                    .sdk
                    .as_mut()
                    .is_some_and(|s| s.call_participants().iter().any(|p| p.user_id == id));
                if !actual || self.state.call_status != "connected" {
                    self.error("voice_changed");
                    return;
                }
                self.peer_settings.insert(id, (muted, volume));
                self.rebuild_rooms();
            }
            Action::Settings { settings } => {
                if !settings.valid()
                    || (settings.audio_mode == "ptt" && !self.state.capabilities.ptt)
                    || settings
                        .input_device_id
                        .as_ref()
                        .is_some_and(|id| !self.state.input_devices.iter().any(|d| &d.id == id))
                    || settings
                        .output_device_id
                        .as_ref()
                        .is_some_and(|id| !self.state.output_devices.iter().any(|d| &d.id == id))
                {
                    self.error("invalid_voice_request");
                    return;
                }
                if let Some(ptt) = self.ptt.as_ref() {
                    ptt.state.configure(settings.ptt_key);
                }
                if let Some(sdk) = self.sdk.as_mut() {
                    sdk.ptt(false);
                    sdk.settings(&settings);
                }
                self.state.ptt_active = false;
                self.state.settings = settings.clone();
                if let Some(saved) = self.saved.as_mut() {
                    saved.settings = settings;
                }
                self.persist();
            }
            Action::Relationship {
                relationship_id,
                operation,
            } => {
                if self.state.status != "ready" {
                    self.error("sdk_authorization_required");
                    return;
                }
                let Some(friend) = self.friends.get(&relationship_id) else {
                    self.error("voice_changed");
                    return;
                };
                if !friend.row.operations.contains(&operation) {
                    self.error("invalid_voice_request");
                    return;
                }
                let id = friend.user_id;
                if operation == "invite" {
                    if !self.joinable_presence() {
                        self.error("voice_forbidden");
                        return;
                    }
                    if let Some(sdk) = self.sdk.as_mut() {
                        sdk.send_invite(id);
                    }
                } else if operation == "joinRequest" {
                    if let Some(sdk) = self.sdk.as_mut() {
                        sdk.send_join_request(id);
                    }
                } else if let Some(sdk) = self.sdk.as_mut() {
                    sdk.relationship(id, &operation);
                }
            }
            Action::FriendRequest { username } => {
                let username = username.trim();
                if self.state.status != "ready"
                    || username.is_empty()
                    || username.len() > 64
                    || username.chars().any(char::is_control)
                {
                    self.error("invalid_voice_request");
                    return;
                }
                if let Some(sdk) = self.sdk.as_mut() {
                    sdk.friend_request(username);
                }
            }
            Action::Invite {
                invite_id,
                operation,
            } => {
                if operation != "accept" || self.state.status != "ready" {
                    self.error("invalid_voice_request");
                    return;
                }
                let Some(invite) = self.invites.get(&invite_id).filter(|i| i.valid) else {
                    self.error("voice_changed");
                    return;
                };
                if invite.kind == 5 && !self.joinable_presence() {
                    self.error("voice_forbidden");
                    return;
                }
                if let Some(sdk) = self.sdk.as_mut() {
                    sdk.accept_invite(invite);
                }
            }
            Action::Privacy { visible } => {
                self.visible = false;
                self.publish_presence();
                if visible {
                    self.fetch_social();
                }
            }
        }
    }
    fn enable(&mut self) {
        let Some(config) = self.config.as_ref() else {
            return;
        };
        if !config.enabled {
            self.error("voice_unavailable");
            self.explicit_enable = false;
            return;
        }
        let Some(application) = config.application_id.as_ref().and_then(|s| snowflake(s)) else {
            self.error("voice_unavailable");
            return;
        };
        if config.redirect_uri != "http://127.0.0.1/callback"
            || !["openid", "sdk.social_layer", "identify"]
                .iter()
                .all(|s| config.scopes.iter().any(|v| v == s))
        {
            self.error("voice_unavailable");
            return;
        }
        match Sdk::load(application, self.auth) {
            Ok(mut sdk) => {
                if let Some(saved) = self.saved.as_ref() {
                    self.state.settings = saved.settings.clone();
                }
                self.state.capabilities.ptt = true;
                if let Some(saved) = self.saved.as_ref() {
                    self.state.settings = saved.settings.clone();
                    self.state.status = "connecting".into();
                    if saved.expires_at > http::now() + 120 {
                        sdk.install_token(&saved.tokens.access_token);
                    }
                } else if self.explicit_enable {
                    self.state.status = "authorizing".into();
                    self.verifier = Some(sdk.authorize());
                }
                self.sdk = Some(sdk);
                self.explicit_enable = false;
                if self
                    .saved
                    .as_ref()
                    .is_some_and(|s| s.expires_at <= http::now() + 120)
                {
                    self.refresh();
                }
                self.dirty = true;
            }
            Err(code) => {
                self.state.available = false;
                self.state.unavailable_reason = Some(code.into());
                self.state.capabilities = Capabilities {
                    voice: false,
                    devices: false,
                    ptt: false,
                    friends: false,
                    presence: false,
                    invites: false,
                    microphone_test: false,
                };
                self.state.status = "error".into();
                self.error(code);
            }
        }
    }
    fn fetch_descriptor(&mut self, admit: bool) {
        let Some(session) = self.state.session_id.clone() else {
            return;
        };
        if admit {
            self.admission_requested = true;
        }
        if self.descriptor_pending {
            self.descriptor_again = true;
            return;
        }
        let mut attempt = None;
        let force_read = self.admission_requested && self.admission_needs_read;
        if force_read {
            self.admission_needs_read = false;
        }
        if self.admission_requested && !force_read && self.intent.desired.is_some() {
            if self.admission_lease.is_none() {
                self.fail_audio("voice_changed");
                return;
            }
            if let Some(descriptor) = self.descriptor.as_ref() {
                let value = http::AdmissionAttempt {
                    session: session.clone(),
                    attempt_id: opaque_id(),
                    expected_generation: descriptor.admission_generation.clone(),
                };
                // Capture and durably retain the exact attempt/ticket BEFORE POST
                // can arrive. Disconnect can cancel it even before the grant.
                let Some(config) = self.config.as_ref() else {
                    return;
                };
                if let Err(code) =
                    http::journal_admission(&self.app, self.account_revision, config, value.clone())
                {
                    http::cleanup(&self.app, self.account_revision, config, None);
                    self.fail_audio(&code);
                    return;
                }
                self.admission = Some(value.clone());
                attempt = Some(value);
                self.admission_requested = false;
            }
        }
        self.descriptor_pending = true;
        let kind = if attempt.is_some() {
            "admit"
        } else {
            "descriptor"
        };
        let lease = self.admission_lease.take();
        if !self.http(
            Request::Descriptor {
                session,
                attempt,
                lease,
            },
            kind,
        ) {
            self.descriptor_pending = false;
            self.fail_audio("voice_busy");
        }
    }
    fn fetch_match(&mut self) {
        if let Some(session) = self.state.session_id.clone() {
            self.http(Request::Match { session }, "match");
        }
    }
    fn fetch_social(&mut self) {
        let generation = self.signals.social_generation.load(Ordering::Acquire);
        if self.sdk.is_some()
            && self.social_read.begin(generation)
            && !self.http(Request::Social, "social")
        {
            self.social_read.cancel_unissued();
        }
    }
    fn invalidate_social(&mut self) {
        self.social_read.invalidate();
        self.visible = false;
        self.social_ready = false;
        self.audio_gate.invalidate();
        self.apply_mute();
        self.publish_presence();
        self.fetch_social();
    }
    fn refresh(&mut self) {
        if self.retry.waiting(Instant::now()) {
            return;
        }
        let Some(saved) = self.saved.as_ref() else {
            return;
        };
        let refresh = saved.tokens.refresh_token.clone();
        if self.refresh_flight.begin() && !self.http(Request::Refresh { refresh }, "refresh") {
            self.refresh_flight.finish();
            self.retry.fail(Instant::now());
        }
    }
    fn persist(&mut self) -> bool {
        if !matches!(&*self.state.status, "ready" | "connecting")
            || self.auth != self.signals.auth_epoch.load(Ordering::Acquire)
        {
            return false;
        }
        let signals = self.signals.clone();
        let result = {
            let Ok(_gate) = signals.intent.lock() else {
                return false;
            };
            if self.auth != signals.auth_epoch.load(Ordering::Acquire) {
                return false;
            }
            let (Some(config), Some(saved)) = (self.config.as_ref(), self.saved.as_ref()) else {
                return false;
            };
            http::save(&self.app, self.account_revision, config, saved)
        };
        if result.is_err() {
            self.error("sdk_failed");
            false
        } else {
            true
        }
    }
    fn response(&mut self, kind: &str, response: Result<Response, String>) {
        if kind == "config" {
            self.config_pending = false;
        }
        if matches!(kind, "descriptor" | "admit") {
            self.descriptor_pending = false;
        }
        let response = match response {
            Ok(v) => v,
            Err(code) => {
                if kind == "refresh" {
                    self.refresh_flight.finish();
                }
                if kind == "social" {
                    self.social_read.failed();
                    self.social_ready = false;
                    self.visible = false;
                    self.publish_presence();
                }
                // Only a refused login is forgotten. Anything else keeps it for a later retry.
                let refused = kind == "refresh"
                    && matches!(
                        code.as_str(),
                        "sdk_authorization_required" | "sdk_account_mismatch"
                    );
                if matches!(kind, "descriptor" | "admit" | "social") || refused {
                    self.fail_audio(&code);
                }
                if kind == "config" {
                    self.explicit_enable = false;
                }
                if (kind == "refresh" && !refused)
                    || (kind == "config"
                        && matches!(code.as_str(), "voice_unavailable" | "voice_rate_limited"))
                {
                    self.retry.fail(Instant::now());
                }
                // A lost grant response or another client can rotate the CAS
                // ticket. Read once for a later deliberate retry, never rejoin.
                if kind == "admit" {
                    self.descriptor = None;
                    self.fetch_descriptor(false);
                }
                if refused {
                    self.state.status = "error".into();
                    self.saved = None;
                    if let Some(c) = self.config.as_ref() {
                        let _ = http::remove(&self.app, self.account_revision, c);
                    }
                }
                if kind == "exchange" {
                    self.state.status = "error".into();
                }
                self.error(&code);
                self.state.error_stage = match kind {
                    "exchange" => Some(ConnectionStage::TokenExchange),
                    "refresh" => Some(ConnectionStage::TokenRefresh),
                    _ => None,
                };
                return;
            }
        };
        match response {
            Response::Config(config) => {
                self.state.error_code = None;
                self.state.account_id = Some(config.identity.account_id.clone());
                self.state.player_id = Some(config.identity.player_id.clone());
                self.saved = http::read(&self.app, self.account_revision, &config);
                // Migrate the original combined record before token removal can
                // become possible. New writes never put debt back into tokens.
                if let Some(attempt) = self.saved.as_ref().and_then(|s| s.admission.clone()) {
                    if let Err(code) =
                        http::journal_admission(&self.app, self.account_revision, &config, attempt)
                    {
                        self.error(&code);
                        return;
                    }
                    if let Some(saved) = self.saved.as_mut() {
                        saved.admission = None;
                    }
                }
                self.admission = None;
                self.config = Some(config);
                self.remove_admission(); // Retry prior process's exact cancellation, never a newer grant.
                if self.saved.is_some() || self.explicit_enable {
                    self.enable();
                }
                self.fetch_descriptor(false);
            }
            Response::Tokens(tokens) => {
                let Some(config) = self.config.as_ref() else {
                    return;
                };
                if !tokens.matches(config) {
                    self.fail_audio("sdk_account_mismatch");
                    let _ = self.close(true);
                    self.error("sdk_account_mismatch");
                    return;
                }
                self.saved = Some(Saved {
                    expires_at: http::now() + tokens.expires_in,
                    tokens,
                    settings: self.state.settings.clone(),
                    admission: None,
                });
                if let (Some(sdk), Some(saved)) = (self.sdk.as_mut(), self.saved.as_ref()) {
                    sdk.install_token(&saved.tokens.access_token);
                }
                // A retry after a failed install is connecting again, so the new token is saved.
                if kind == "refresh" && self.state.status == "error" {
                    self.state.status = "connecting".into();
                }
                // A rotated refresh token is saved before the connection succeeds.
                self.persist();
                // The refresh flight remains held through UpdateToken completion.
            }
            Response::Descriptor { descriptor, lease } => {
                let valid = self
                    .config
                    .as_ref()
                    .is_some_and(|c| c.identity == descriptor.identity)
                    && self.state.session_id.as_deref() == Some(&descriptor.view.session_id)
                    && descriptor.rooms.len() <= 3
                    && descriptor.members.len() <= 1000
                    && !descriptor.admission_generation.is_empty()
                    && descriptor.admission_generation.len() <= 128
                    && descriptor
                        .rooms
                        .iter()
                        .all(|r| room_key(&r.key) && snowflake(&r.lobby_id).is_some());
                if !valid {
                    self.fail_audio("voice_changed");
                    return;
                }
                if kind == "admit"
                    && self.admission.as_ref().is_some_and(|a| {
                        descriptor.admission_attempt_id.as_deref() != Some(&a.attempt_id)
                    })
                {
                    self.fail_audio("voice_changed");
                    return;
                }
                let confirmed = descriptor.admission == "admitted"
                    && self.admission.as_ref().is_some_and(|a| {
                        descriptor.admission_attempt_id.as_deref() == Some(&a.attempt_id)
                    });
                if self.admission_requested && self.intent.desired.is_some() {
                    self.admission_lease = Some(lease);
                } else {
                    drop(lease);
                }
                if self
                    .observed_revision
                    .is_some_and(|r| descriptor.view.revision < r)
                {
                    self.descriptor_again = true;
                } else {
                    if self.intent.desired.as_ref().is_some_and(|room| {
                        !descriptor.offers_room(room)
                            || (descriptor.admission == "admitted" && !descriptor.has_room(room))
                    }) {
                        self.fail_audio("voice_changed");
                    }
                    if let Some(key) = self.call_room.as_ref() {
                        let old = self
                            .descriptor
                            .as_ref()
                            .and_then(|d| d.rooms.iter().find(|r| &r.key == key))
                            .map(|r| r.lobby_id.as_str());
                        let new = descriptor
                            .rooms
                            .iter()
                            .find(|r| &r.key == key)
                            .map(|r| r.lobby_id.as_str());
                        if super::intent::room_binding_changed(old, new) {
                            self.fail_audio("voice_changed");
                        }
                    }
                    self.placement(&descriptor.view, None);
                    if !descriptor.view.can_join
                        || descriptor.view.removed
                        || !matches!(descriptor.view.venue, Venue::Native)
                        || terminal(&descriptor.view.phase)
                        || descriptor.admission == "denied"
                    {
                        self.leave();
                    }
                    self.voice_admission_ready = self.intent.desired.is_some()
                        && !self.admission_requested
                        && descriptor.admission == "admitted"
                        && self.admission.as_ref().is_some_and(|attempt| {
                            descriptor.admission_attempt_id.as_deref() == Some(&attempt.attempt_id)
                        });
                    self.descriptor = Some(descriptor);
                    self.call_wake = true;
                    self.rebuild_rooms();
                }
                if confirmed && !self.admission_requested {
                    if let Some(config) = self.config.as_ref() {
                        http::cleanup(
                            &self.app,
                            self.account_revision,
                            config,
                            self.admission.as_ref(),
                        );
                    }
                }
                if self.descriptor_again || self.admission_requested {
                    self.descriptor_again = false;
                    self.fetch_descriptor(false);
                }
            }
            Response::Removed(attempt) => {
                if self.admission.as_ref() == Some(&attempt) {
                    self.admission = None;
                }
            }
            Response::Social(social) => {
                self.controls = social
                    .controls
                    .into_iter()
                    .filter(|c| c.muted || c.blocked)
                    .map(|c| c.player_id)
                    .collect();
                self.social_ready = true;
                self.visible = social.visible;
                self.call_wake = true;
                self.rebuild_rooms();
                self.publish_presence();
                self.rebuild_friends();
            }
            Response::Match(info) => {
                if self.state.session_id.as_deref() != Some(&info.session.session_id) {
                    return;
                }
                if self
                    .accepted_match
                    .as_ref()
                    .is_none_or(|m| m.session.version <= info.session.version)
                {
                    self.accepted_match = Some(info);
                    self.publish_presence();
                    self.rebuild_friends();
                }
            }
        }
        self.dirty = true;
    }
    fn feed_active(&self, session: &str, feed: FeedReceipt) -> bool {
        self.feeds
            .get(session)
            .is_some_and(|current| current.accepts_receipt(feed))
            && self
                .signals
                .safety
                .lock()
                .is_ok_and(|s| s.accepts_receipt(self.account_revision, session, feed))
    }
    fn selected_feed(&self) -> Option<FeedReceipt> {
        let session = self.state.session_id.as_ref()?;
        self.feeds
            .get(session)
            .map(|f| FeedReceipt {
                owner: f.owner,
                serial: f.receipt,
            })
            .filter(|receipt| self.feed_active(session, *receipt))
    }
    fn match_completion_current(&self, feed: Option<FeedReceipt>, epoch: u64) -> bool {
        self.feed_live
            && super::intent::match_receipt_current(
                feed,
                self.selected_feed(),
                epoch,
                self.presence_epoch,
            )
    }
    fn lose_feed(&mut self) {
        self.feed_live = false;
        self.presence_epoch += 1;
        self.accepted_match = None;
        self.publish_presence();
        self.rebuild_friends();
        self.fail_audio("voice_changed");
    }
    fn descriptor_current(&self) -> bool {
        self.feed_live
            && self.selected_feed().is_some()
            && super::intent::revision_current(
                self.descriptor.as_ref().map(|d| d.view.revision),
                self.observed_revision,
            )
    }
    fn audio_authorized(&self) -> bool {
        self.audio_gate.can_open(
            self.descriptor_current(),
            self.social_current(),
            self.intent.connected,
            self.voice_admission_ready,
        ) && self.auth == self.signals.auth_epoch.load(Ordering::Acquire)
            && self
                .signals
                .intent
                .lock()
                .is_ok_and(|g| g.operation == self.operation)
            && self.sdk.as_ref().is_some_and(Sdk::settings_applied)
    }
    fn placement(&mut self, view: &View, witness: Option<PlacementWitness>) {
        if let Some(placement) = view.placement.as_ref() {
            let valid = witness.is_some_and(|w| {
                self.signals.intent.lock().is_ok_and(|g| {
                    super::intent::placement_is_current(
                        w.operation,
                        self.operation,
                        g.operation,
                        w.connected_operation,
                    )
                })
            });
            let room = self
                .state
                .player_id
                .as_ref()
                .and_then(|id| placement.rooms_by_player_id.get(id))
                .filter(|s| room_key(s))
                .filter(|_| valid);
            if self
                .intent
                .placement(&placement.epoch, room.map(String::as_str))
            {
                self.call_wake = true;
                self.state.call_status = "moving".into();
                self.end_current();
            }
        }
    }
    fn allowed_room(&self, key: &str) -> bool {
        self.descriptor.as_ref().is_some_and(|d| {
            d.admission == "admitted"
                && self.admission.as_ref().is_some_and(|attempt| {
                    d.admission_attempt_id.as_deref() == Some(&attempt.attempt_id)
                })
                && d.view.can_join
                && !d.view.removed
                && matches!(d.view.venue, Venue::Native)
                && !terminal(&d.view.phase)
                && d.has_room(key)
        })
    }
    fn end_current(&mut self) {
        if let Some(ptt) = self.ptt.as_ref() {
            ptt.state.release();
        }
        self.state.ptt_active = false;
        self.state.input_detected = None;
        self.intent.connected = false;
        self.audio_gate.invalidate();
        self.signals.connected_operation.store(0, Ordering::Release);
        self.call_room = None;
        self.call_serial = None;
        self.speaking.clear();
        if self.intent.ending.is_none() {
            if let Some(sdk) = self.sdk.as_mut() {
                let serial = self.intent.serial;
                self.intent.ending = Some(serial);
                if !sdk.end_calls(serial) {
                    // No callback can arrive for a rejected request. Stay silent
                    // and require recovery instead of inventing an ack.
                    self.intent.ending = None;
                    self.intent.desired = None;
                    self.state.status = "error".into();
                    self.error("sdk_failed");
                }
            }
        }
        self.state.room_key = None;
        self.rebuild_rooms();
        self.dirty = true;
    }
    fn leave(&mut self) {
        // Authority/provider loss also invalidates already-issued UI tickets.
        // Explicit Leave has already done this at its IPC boundary and uses the
        // clearing helper directly, so its receipt remains usable for a later Join.
        if let Ok(mut gate) = self.signals.intent.lock() {
            gate.ticket = opaque_id();
            gate.operation += 1;
            self.operation = gate.operation;
        }
        self.clear_voice_intent();
    }
    fn clear_voice_intent(&mut self) {
        self.admission_lease = None;
        self.admission_requested = false;
        self.admission_needs_read = false;
        self.voice_admission_ready = false;
        self.intent.leave();
        self.end_current();
        self.state.call_status = "disconnected".into();
    }
    fn fail_audio(&mut self, code: &str) {
        self.leave();
        self.state.call_status = "error".into();
        self.error(code);
    }
    fn advance_call(&mut self) {
        if !self
            .signals
            .intent
            .lock()
            .is_ok_and(|g| g.operation == self.operation)
        {
            return;
        }
        if self.signals.leave.load(Ordering::Acquire)
            || self.signals.disconnect.load(Ordering::Acquire)
            || self.signals.stop.load(Ordering::Acquire)
        {
            return;
        }
        if !self.voice_admission_ready
            || !self.call_wake
            || self.state.status != "ready"
            || self.intent.ending.is_some()
            || self.call_serial.is_some()
            || !self.feed_live
            || !self.social_current()
            || !self.descriptor_current()
            || self.sdk.as_ref().is_some_and(|sdk| !sdk.can_start_call())
        {
            return;
        }
        let Some(_admission) = crate::companion::admit(&self.app) else {
            return;
        };
        self.call_wake = false;
        let Some(room) = self.intent.desired.clone() else {
            return;
        };
        if !self.allowed_room(&room) {
            return;
        }
        let Some(lobby) = self
            .descriptor
            .as_ref()
            .and_then(|d| d.rooms.iter().find(|r| r.key == room))
            .and_then(|r| snowflake(&r.lobby_id))
        else {
            return;
        };
        let Some(sdk) = self.sdk.as_mut() else {
            return;
        };
        if !sdk.lobby_ready(lobby) {
            return;
        } // SDK lobby event will wake the pending intent; no extra fetch.
        let account = self.app.state::<AccountState>();
        let started = account
            .at_revision(self.account_revision, || {
                sdk.start_call(lobby, self.intent.serial)
            })
            .unwrap_or(false);
        if !started {
            self.fail_audio("sdk_failed");
            return;
        }
        self.call_serial = Some(self.intent.serial);
        self.call_room = Some(room);
        sdk.settings(&self.state.settings);
        let status = sdk.call_status();
        if status == 4 {
            self.call_status(status);
        } else {
            self.state.call_status = "joining".into();
        }
        self.dirty = true;
    }
    fn call_status(&mut self, status: i32) {
        match status {
            4 => {
                self.intent.connected = true;
                self.signals
                    .connected_operation
                    .store(self.operation, Ordering::Release);
                self.state.call_status = "connected".into();
                self.state.room_key = self.call_room.clone();
                self.rebuild_rooms();
                // Keep SDK global overrides on until actual participants have
                // their saved local blocks/mutes, then open the configured call.
                self.apply_mute();
            }
            0 => self.fail_audio("sdk_failed"),
            _ => {
                self.intent.connected = false;
                self.state.call_status = "joining".into();
                self.state.room_key = None;
                if let Some(sdk) = self.sdk.as_mut() {
                    sdk.ptt(false);
                    sdk.silence();
                }
                self.state.ptt_active = false;
            }
        }
        self.dirty = true;
    }
    fn apply_mute(&mut self) {
        if self.audio_authorized() {
            if let Some(sdk) = self.sdk.as_mut() {
                let account = self.app.state::<AccountState>();
                if account
                    .at_revision(self.account_revision, || {
                        sdk.self_mute(self.state.self_muted, self.state.self_deafened)
                    })
                    .is_none()
                {
                    sdk.silence();
                    return;
                }
                if let Some((mute, deaf)) = sdk.effective_mute() {
                    self.state.self_muted = mute;
                    self.state.self_deafened = deaf;
                }
            }
        } else if let Some(sdk) = self.sdk.as_mut() {
            sdk.ptt_safety_release();
            sdk.silence();
            self.state.ptt_active = false;
        }
        self.dirty = true;
    }
    fn in_call(&self) -> bool {
        matches!(
            self.state.call_status.as_str(),
            "joining" | "moving" | "connected"
        ) || self.intent.ending.is_some()
            || self.call_serial.is_some()
    }
    fn update_hook(&mut self) {
        let key = self.state.settings.ptt_key;
        let wanted = self.sdk.as_ref().and_then(|_| {
            wanted_hook(
                &self.state.settings.audio_mode,
                &self.state.call_status,
                key,
            )
        });
        if wanted == self.ptt.as_ref().map(|p| p.mouse) {
            return;
        }
        self.ptt = None; // The old hook thread has to end before a new one starts.
        self.ptt = wanted.map(|_| Ptt::start(key));
        if self.sdk.is_some() {
            // A hook that failed before says nothing about the next one.
            self.state.capabilities.ptt = self.ptt.as_ref().is_none_or(|p| p.state.available());
            self.dirty = true;
        }
    }
    fn update_ptt(&mut self) {
        self.update_hook();
        let locked = self.ptt.as_ref().is_some_and(|ptt| ptt.state.locked());
        let released = self
            .ptt
            .as_ref()
            .is_some_and(|ptt| ptt.state.take_safety_release());
        if released || (locked && !self.ptt_locked) {
            if let Some(sdk) = self.sdk.as_mut() {
                sdk.ptt_safety_release();
            }
            self.state.ptt_active = false;
        }
        self.ptt_locked = locked;
        let active = self.state.settings.audio_mode == "ptt"
            && self.intent.connected
            && self.audio_authorized()
            && !self.state.self_muted
            && !self.state.self_deafened
            && self.ptt.as_ref().is_some_and(|p| p.state.pressed());
        if active != self.state.ptt_active {
            if let Some(sdk) = self.sdk.as_mut() {
                if active {
                    sdk.ptt_release_delay(self.state.settings.ptt_release_delay);
                }
                sdk.ptt(active);
            }
            self.state.ptt_active = active;
            self.dirty = true;
        }
    }
    fn event(&mut self, event: Event) {
        if self.auth != self.signals.auth_epoch.load(Ordering::Acquire)
            || !self
                .app
                .state::<AccountState>()
                .is_revision(self.account_revision)
        {
            return;
        }
        if matches!(
            event,
            Event::CallChanged(..) | Event::Participants(_) | Event::Speaking(..)
        ) && (self.signals.leave.load(Ordering::Acquire)
            || self.signals.stop.load(Ordering::Acquire)
            || !self
                .signals
                .intent
                .lock()
                .is_ok_and(|g| g.operation == self.operation))
        {
            return;
        }
        match event {
            Event::Authorized {
                ok,
                code,
                redirect,
                failure,
            } => {
                let Some(verifier) = self.verifier.take() else {
                    return;
                };
                if let Some(stage) = authorization_failure(ok, &code, &redirect) {
                    self.state.status = "error".into();
                    self.error("sdk_authorization_required");
                    self.state.error_stage = Some(stage);
                    self.state.sdk_error = failure;
                    return;
                }
                if !self.http(
                    Request::Exchange {
                        code,
                        verifier,
                        redirect,
                    },
                    "exchange",
                ) {
                    self.state.status = "error".into();
                }
            }
            Event::TokenUpdated(ok) => {
                self.refresh_flight.finish();
                if !ok {
                    self.fail_audio("sdk_authorization_required");
                    self.state.error_stage = Some(ConnectionStage::TokenInstall);
                    self.state.status = "error".into();
                    self.retry.fail(Instant::now());
                    return;
                }
                if let Some(sdk) = self.sdk.as_mut() {
                    if sdk.status() != 3 {
                        let _ = self
                            .app
                            .state::<AccountState>()
                            .at_revision(self.account_revision, || sdk.connect());
                        self.state.status = "connecting".into();
                    } else {
                        self.ready();
                    }
                }
            }
            Event::Status(3) => self.ready(),
            Event::Status(0) => {
                self.fail_audio("sdk_failed");
                if self.state.status != "authorizing" {
                    if self.saved.is_some() {
                        self.state.status = "connecting".into();
                        self.retry.fail(Instant::now());
                    } else {
                        self.state.status = "error".into();
                    }
                }
            }
            Event::Status(4 | 5) => {
                self.fail_audio("sdk_failed");
                if self.state.status != "authorizing" {
                    self.state.status = "connecting".into();
                }
            }
            Event::Status(_) => {}
            Event::Expiring => self.refresh(),
            Event::Ended(serial) => {
                if self.intent.ended(serial) {
                    self.call_wake = true;
                    self.rebuild_rooms();
                }
            }
            Event::RoomsChanged => {
                self.call_wake = true;
                let lobby = self
                    .call_room
                    .as_ref()
                    .and_then(|key| {
                        self.descriptor
                            .as_ref()
                            .and_then(|d| d.rooms.iter().find(|r| &r.key == key))
                    })
                    .and_then(|r| snowflake(&r.lobby_id));
                if let (Some(lobby), Some(sdk)) = (lobby, self.sdk.as_mut()) {
                    if !sdk.lobby_ready(lobby) {
                        self.fail_audio("voice_changed");
                    }
                }
                self.rebuild_rooms();
            }
            Event::CallChanged(serial, status) => {
                if self.call_serial == Some(serial) {
                    self.call_status(status);
                }
            }
            Event::Participants(serial) => {
                if self.call_serial == Some(serial) {
                    self.rebuild_rooms();
                }
            }
            Event::Speaking(serial, id, speaking) => {
                if self.call_serial == Some(serial) && self.intent.connected {
                    if self.speaking.len() < 1000
                        && self.sdk.as_mut().is_some_and(|sdk| {
                            sdk.call_participants().iter().any(|p| p.user_id == id)
                        })
                    {
                        self.speaking.insert(id, speaking);
                    }
                    self.rebuild_rooms();
                }
            }
            Event::Devices(input, devices) => {
                if input {
                    self.state.input_devices = devices;
                } else {
                    self.state.output_devices = devices;
                }
                // A removed selected device cannot leave a held key transmitting.
                if let Some(ptt) = self.ptt.as_ref() {
                    ptt.state.release();
                }
                if let Some(sdk) = self.sdk.as_mut() {
                    sdk.ptt_safety_release();
                }
                self.state.ptt_active = false;
            }
            Event::DeviceResult(tag) => {
                match self.sdk.as_mut().and_then(|sdk| sdk.device_result(tag)) {
                    Some(false) => {
                        let failure = self.sdk.as_ref().and_then(|sdk| sdk.device_failure(tag));
                        self.fail_audio("device_failed");
                        if let Some(failure) = failure {
                            self.state.error_stage = Some(if failure.input {
                                ConnectionStage::InputDevice
                            } else {
                                ConnectionStage::OutputDevice
                            });
                            self.state.sdk_error = failure.error;
                        }
                    }
                    Some(true) => self.rebuild_rooms(),
                    None => {}
                }
            }
            Event::Input(detected) => {
                self.state.input_detected = self.intent.connected.then_some(detected);
            }
            Event::SocialChanged => self.rebuild_friends(),
            Event::SocialResult(false) => self.error("sdk_failed"),
            Event::SocialResult(true) => self.rebuild_friends(),
            Event::Invite(invite) => {
                let app_id = self
                    .config
                    .as_ref()
                    .and_then(|c| c.application_id.as_ref())
                    .and_then(|id| snowflake(id));
                if app_id != Some(invite.application) || !matches!(invite.kind, 1 | 5) {
                    return;
                }
                let id = self
                    .invites
                    .iter()
                    .find(|(_, i)| i.message == invite.message && i.channel == invite.channel)
                    .map(|(id, _)| id.clone())
                    .unwrap_or_else(opaque_id);
                if !invite.valid {
                    self.invites.remove(&id);
                } else if self.invites.len() < 100 {
                    self.invites.insert(id, invite);
                }
                self.rebuild_invites();
            }
            Event::Join(secret) | Event::AcceptedInvite(secret) => {
                // A bounded locator goes through the existing ordinary match
                // opening/admission flow. No lobby secret or audio autojoin.
                if let Some(link) = crate::protocol::match_link(&secret) {
                    crate::protocol::dispatch(&self.app, [link]);
                }
            }
        }
        self.dirty = true;
    }
    fn ready(&mut self) {
        let actual = self.sdk.as_mut().and_then(Sdk::current_user);
        let expected = self
            .config
            .as_ref()
            .and_then(|c| snowflake(&c.identity.discord_id));
        if actual.is_none() || expected.is_none() {
            let _ = self.close(false);
            self.error("sdk_failed");
            return;
        }
        if actual != expected {
            let _ = self.close(true);
            self.error("sdk_account_mismatch");
            return;
        }
        self.state.status = "ready".into();
        self.retry = Backoff::default();
        self.state.error_code = None;
        self.state.error_stage = None;
        self.state.sdk_error = None;
        // A provider recovery may expose calls the actor never adopted. End
        // them under the global silence overrides before any new explicit Join.
        if self.call_serial.is_none() && self.intent.ending.is_none() {
            self.end_current();
        }
        self.persist();
        if let Some(sdk) = self.sdk.as_mut() {
            sdk.settings(&self.state.settings);
            sdk.refresh_devices();
        }
        self.call_wake = true;
        self.rebuild_friends();
        self.rebuild_rooms();
        self.fetch_social();
        self.dirty = true;
    }
    fn rebuild_friends(&mut self) {
        if self.state.status != "ready" {
            return;
        }
        let Some(sdk) = self.sdk.as_mut() else {
            return;
        };
        let previous: HashMap<_, _> = self
            .friends
            .values()
            .map(|f| (f.user_id, f.row.relationship_id.clone()))
            .collect();
        let mut friends = sdk.friends();
        self.blocked_discord.clear();
        for friend in friends.iter_mut() {
            if let Some(id) = previous.get(&friend.user_id) {
                friend.row.relationship_id = id.clone();
            }
            if friend.row.kind == "blocked" {
                self.blocked_discord.insert(friend.user_id);
            }
            if !self.joinable_presence() {
                friend.row.operations.retain(|op| op != "invite");
            }
        }
        self.friends = friends
            .into_iter()
            .map(|f| (f.row.relationship_id.clone(), f))
            .collect();
        self.state.friends = self.friends.values().map(|f| f.row.clone()).collect();
        self.state
            .friends
            .sort_by(|a, b| a.display_name.cmp(&b.display_name));
        self.rebuild_rooms();
        self.dirty = true;
    }
    fn rebuild_invites(&mut self) {
        self.state.invites = self
            .invites
            .iter()
            .map(|(id, i)| Invite {
                invite_id: id.clone(),
                display_name: self
                    .friends
                    .values()
                    .find(|f| f.user_id == i.sender)
                    .map(|f| f.row.display_name.clone())
                    .unwrap_or_default(),
                kind: if i.kind == 5 { "joinRequest" } else { "join" }.into(),
                operations: vec!["accept".into()],
            })
            .collect();
        self.dirty = true;
    }
    fn rebuild_rooms(&mut self) {
        self.audio_gate.invalidate();
        let authority_current = self.descriptor_current();
        let Some(descriptor) = self.descriptor.as_ref() else {
            self.state.rooms.clear();
            self.state.disconnected.clear();
            self.apply_mute();
            return;
        };
        let mut rooms = vec![];
        let mut present = HashSet::new();
        let observation_live = authority_current
            && self.state.status == "ready"
            && self.sdk.as_mut().is_some_and(|sdk| sdk.status() == 3)
            && self
                .observed_revision
                .is_none_or(|revision| descriptor.view.revision >= revision);
        let current = self
            .sdk
            .as_mut()
            .filter(|_| observation_live)
            .map(Sdk::call_participants)
            .unwrap_or_default();
        let mut peers_to_apply = vec![];
        // CallInfo can seed later than the active Call's participant list. Apply
        // restrictions from the actual call first; never unmute a blocked peer
        // merely because the all-room observation has not arrived yet.
        for participant in &current {
            let id = participant.user_id;
            let person = descriptor
                .members
                .iter()
                .find(|member| snowflake(&member.discord_id) == Some(id));
            let (muted, volume) = self
                .peer_settings
                .get(&id)
                .copied()
                .unwrap_or((false, 100.));
            let muted = muted
                || self.blocked_discord.contains(&id)
                || person.is_none_or(|member| self.controls.contains(&member.player_id));
            peers_to_apply.push((id, muted, volume));
        }
        for room in &descriptor.rooms {
            let is_local = self.call_room.as_deref() == Some(&room.key) && self.intent.connected;
            let ids = if observation_live && is_local {
                Some(current.iter().map(|p| p.user_id).collect::<Vec<_>>())
            } else if observation_live {
                self.sdk
                    .as_mut()
                    .and_then(|s| s.room_participants(snowflake(&room.lobby_id).unwrap_or(0)))
            } else {
                None
            };
            // SDK arrival can race the authoritative admission descriptor. A
            // filtered-out unknown identity must not turn a nonempty room into
            // a falsely confirmed empty one.
            let observed = ids.as_ref().is_some_and(|ids| {
                ids.iter().all(|id| {
                    descriptor
                        .members
                        .iter()
                        .any(|member| snowflake(&member.discord_id) == Some(*id))
                })
            });
            let mut members = vec![];
            for id in ids.unwrap_or_default() {
                let Some(person) = descriptor
                    .members
                    .iter()
                    .find(|m| snowflake(&m.discord_id) == Some(id))
                else {
                    continue;
                };
                present.insert(person.player_id.clone());
                let member_id = self.members.entry(id).or_insert_with(opaque_id).clone();
                let actual = current
                    .iter()
                    .find(|p| p.user_id == id)
                    .filter(|_| is_local);
                let (muted, volume) = self
                    .peer_settings
                    .get(&id)
                    .copied()
                    .unwrap_or((false, 100.));
                let muted = muted
                    || self.controls.contains(&person.player_id)
                    || self.blocked_discord.contains(&id);
                if actual.is_some() {
                    peers_to_apply.push((id, muted, volume));
                }
                members.push(Member {
                    roster: live_roster(
                        person,
                        self.sdk.as_mut().and_then(|sdk| sdk.user_profile(id)),
                    ),
                    member_id,
                    self_muted: actual.and_then(|p| p.muted),
                    self_deafened: actual.and_then(|p| p.deafened),
                    speaking: if is_local {
                        self.speaking.get(&id).copied()
                    } else {
                        None
                    },
                    locally_muted: muted,
                    volume,
                });
            }
            rooms.push(RoomState {
                key: room.key.clone(),
                observed,
                members,
            });
        }
        if let Some(sdk) = self.sdk.as_mut() {
            for (id, mute, volume) in peers_to_apply {
                sdk.peer(id, mute, volume);
            }
        }
        let all_observed = !rooms.is_empty() && rooms.iter().all(|room| room.observed);
        self.state.rooms = rooms;
        self.state.disconnected = if all_observed {
            descriptor
                .members
                .iter()
                .filter(|m| !present.contains(&m.player_id))
                .map(|member| {
                    live_roster(
                        member,
                        snowflake(&member.discord_id)
                            .and_then(|id| self.sdk.as_mut().and_then(|sdk| sdk.user_profile(id))),
                    )
                })
                .collect()
        } else {
            vec![]
        };
        let policy_installed = observation_live
            && self.social_current()
            && self
                .call_room
                .as_ref()
                .is_some_and(|room| self.allowed_room(room));
        self.audio_gate.install(policy_installed);
        self.apply_mute();
        self.dirty = true;
    }
    fn social_current(&self) -> bool {
        self.social_ready
            && self
                .social_read
                .current(self.signals.social_generation.load(Ordering::Acquire))
    }
    fn joinable_presence(&self) -> bool {
        self.visible
            && self.social_current()
            && self.feed_live
            && self.selected_feed().is_some()
            && self
                .accepted_match
                .as_ref()
                .is_some_and(|m| !terminal(&m.session.phase))
    }
    fn publish_presence(&mut self) {
        let info = self.accepted_match.as_ref().filter(|_| {
            self.visible
                && self.social_current()
                && self.feed_live
                && self.selected_feed().is_some()
                && self.state.status == "ready"
        });
        if let Some(sdk) = self.sdk.as_mut() {
            sdk.presence(info.map(|m| {
                (
                    m.session.session_id.as_str(),
                    m.session.phase.as_str(),
                    m.session.participant_count,
                    m.session.target_size,
                    !terminal(&m.session.phase),
                )
            }));
        }
    }
    fn remove_admission(&mut self) {
        self.admission_lease = None;
        if let Some(config) = self.config.as_ref() {
            http::cleanup(&self.app, self.account_revision, config, None);
        }
    }
    fn close(&mut self, forget: bool) -> Result<(), ()> {
        if self.stopping_failed {
            return Err(());
        }
        self.intent.leave();
        self.admission_requested = false;
        self.admission_needs_read = false;
        self.voice_admission_ready = false;
        self.explicit_enable = false;
        self.verifier = None;
        if let Some(ptt) = self.ptt.as_ref() {
            ptt.state.release();
        }
        // Silence on the owner BEFORE joining the key-hook thread, touching
        // Credential Manager, or scheduling best-effort remote cleanup.
        if let Some(sdk) = self.sdk.as_mut() {
            sdk.ptt(false);
            sdk.silence();
            sdk.abort_authorize();
        }
        let _ = self.signals.completed.drain();
        self.ptt.take();
        self.state.ptt_active = false;
        self.state.input_detected = None;
        self.remove_admission();
        if forget {
            if let Some(config) = self.config.as_ref() {
                if http::remove(&self.app, self.account_revision, config).is_err() {
                    self.error("sdk_failed");
                }
            }
        }
        let mut result = Ok(());
        if let Some(mut sdk) = self.sdk.take() {
            sdk.abort_authorize();
            sdk.silence();
            let end_requested = sdk.end_calls(u64::MAX);
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut ended = false;
            while end_requested && Instant::now() < deadline {
                sdk.pump();
                for event in sdk.events.drain() {
                    if matches!(event.event, Event::Ended(u64::MAX)) {
                        ended = true;
                    }
                }
                if ended {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            sdk.begin_disconnect();
            let deadline = Instant::now() + Duration::from_secs(3);
            while sdk.status() != 0 && Instant::now() < deadline {
                sdk.pump();
                let _ = sdk.events.drain();
                std::thread::sleep(Duration::from_millis(10));
            }
            if !ended || sdk.status() != 0 {
                // No documented quiescence barrier exists. Quarantine rather than
                // freeing a live client or acknowledging an unsafe update.
                sdk.silence();
                self.sdk = Some(sdk);
                result = Err(());
                self.stopping_failed = true;
            } else {
                drop(sdk);
            }
        }
        self.saved = None;
        self.admission = None;
        self.state.status = "disabled".into();
        self.state.call_status = "disconnected".into();
        self.state.room_key = None;
        self.intent = Intent::default();
        self.call_serial = None;
        self.call_room = None;
        self.config_pending = false;
        self.descriptor_pending = false;
        self.social_read = PolicyRead::default();
        self.refresh_flight.finish();
        self.retry = Backoff::default();
        self.social_ready = false;
        self.visible = false;
        self.controls.clear();
        self.blocked_discord.clear();
        self.friends.clear();
        self.invites.clear();
        self.members.clear();
        self.speaking.clear();
        self.state.friends.clear();
        self.state.invites.clear();
        self.state.rooms.clear();
        self.state.disconnected.clear();
        self.state.input_devices.clear();
        self.state.output_devices.clear();
        self.dirty = true;
        if result.is_err() {
            self.error("shutdown_failed");
        }
        result
    }
}
fn live_roster(member: &AdmittedMember, profile: Option<sdk::UserProfile>) -> RosterMember {
    let mut row = RosterMember::from(member);
    if let Some(profile) = profile {
        if !profile.display_name.trim().is_empty() {
            row.display_name = profile.display_name;
        }
        if profile.avatar_url.is_some() {
            row.avatar_url = profile.avatar_url;
        }
    }
    row
}
fn terminal(phase: &str) -> bool {
    matches!(phase, "reported" | "cancelled")
}
fn authorization_failure(ok: bool, code: &str, redirect: &str) -> Option<ConnectionStage> {
    if !ok {
        Some(ConnectionStage::AuthorizeResult)
    } else if code.is_empty() {
        Some(ConnectionStage::AuthorizeCode)
    } else if redirect.is_empty() {
        Some(ConnectionStage::AuthorizeRedirectEmpty)
    } else if !valid_redirect(redirect) {
        Some(ConnectionStage::AuthorizeRedirect)
    } else {
        None
    }
}
fn valid_redirect(value: &str) -> bool {
    tauri::Url::parse(value).is_ok_and(|url| {
        url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.path() == "/callback"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_owner_only_wakes_on_its_own_when_it_has_work() {
        assert_eq!(next_wake(false, false, false, None), None);
        let retry = Duration::from_secs(5);
        assert_eq!(next_wake(false, false, false, Some(retry)), Some(retry));
        let connected = next_wake(true, false, false, None).unwrap();
        let in_call = next_wake(true, true, false, None).unwrap();
        assert!(in_call < connected);
        assert!(next_wake(false, false, true, None).is_some());
    }
    #[test]
    fn key_hooks_exist_only_for_push_to_talk_in_a_call() {
        assert_eq!(wanted_hook("open", "connected", 0x56), None);
        assert_eq!(wanted_hook("ptt", "disconnected", 0x56), None);
        assert_eq!(wanted_hook("ptt", "joining", 0x56), Some(false));
        assert_eq!(wanted_hook("ptt", "connected", 5), Some(true));
    }
    #[test]
    fn authorization_failure_identifies_the_stage_without_exposing_callback_values() {
        let redirect = "http://127.0.0.1:43210/callback";
        assert_eq!(
            authorization_failure(false, "", ""),
            Some(ConnectionStage::AuthorizeResult)
        );
        assert_eq!(
            authorization_failure(true, "", redirect),
            Some(ConnectionStage::AuthorizeCode)
        );
        assert_eq!(
            authorization_failure(true, "synthetic-code", ""),
            Some(ConnectionStage::AuthorizeRedirectEmpty)
        );
        assert_eq!(
            authorization_failure(true, "synthetic-code", "https://example.com/callback"),
            Some(ConnectionStage::AuthorizeRedirect)
        );
        assert_eq!(
            authorization_failure(true, "synthetic-code", redirect),
            None
        );
    }
    #[test]
    fn sdk_redirect_is_exact_loopback_not_gau_or_arbitrary_endpoint() {
        assert!(valid_redirect("http://127.0.0.1:43210/callback"));
        for s in [
            "https://127.0.0.1/callback",
            "http://localhost/callback",
            "http://127.0.0.1/callback?code=x",
            "http://user@127.0.0.1/callback",
            "civup://oauth/callback",
        ] {
            assert!(!valid_redirect(s));
        }
    }
}
