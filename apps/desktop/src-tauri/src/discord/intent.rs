use super::FeedOwner;

pub struct IntentGate {
    pub owner: String,
    pub ticket: String,
    pub operation: u64,
}
impl Default for IntentGate {
    fn default() -> Self {
        Self {
            owner: String::new(),
            ticket: super::types::opaque_id(),
            operation: 0,
        }
    }
}
impl IntentGate {
    pub fn owns(&self, owner: &str) -> bool {
        self.owner == owner
    }
    pub fn prepare(
        &self,
        expected: Option<&str>,
        fenced: bool,
        safety: bool,
    ) -> Result<(String, u64), &'static str> {
        if fenced && expected != Some(self.ticket.as_str()) {
            return Err("voice_changed");
        }
        Ok((
            if fenced || safety {
                super::types::opaque_id()
            } else {
                self.ticket.clone()
            },
            self.operation + u64::from(fenced || safety),
        ))
    }
    pub fn accepts(&self, ticket: &str, operation: u64) -> bool {
        self.ticket == ticket && self.operation == operation
    }
}
pub fn placement_is_current(witness: u64, operation: u64, gate: u64, connected: u64) -> bool {
    witness == operation && witness == gate && witness == connected
}
pub fn room_binding_changed(previous: Option<&str>, current: Option<&str>) -> bool {
    previous != current
}
pub fn revision_current(descriptor: Option<u64>, observed: Option<u64>) -> bool {
    descriptor.is_some_and(|d| observed.is_none_or(|r| d >= r))
}
#[derive(Default)]
pub struct AudioGate {
    installed: bool,
}
impl AudioGate {
    pub fn invalidate(&mut self) {
        self.installed = false;
    }
    pub fn install(&mut self, current: bool) {
        self.installed = current;
    }
    pub fn can_open(
        &self,
        descriptor_current: bool,
        social_ready: bool,
        connected: bool,
        admission_ready: bool,
    ) -> bool {
        self.installed && descriptor_current && social_ready && connected && admission_ready
    }
}
pub fn match_receipt_current(
    captured: Option<FeedReceipt>,
    current: Option<FeedReceipt>,
    captured_epoch: u64,
    epoch: u64,
) -> bool {
    captured.is_some() && captured == current && captured_epoch == epoch
}
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct FeedReceipt {
    pub owner: FeedOwner,
    pub serial: u64,
}

/// Native ingress owns these bounded lifecycle slots, independently of the
/// ordinary mailbox. A pending loss is never evicted, even after a quick resume.
#[derive(Default)]
pub struct SafetyLane {
    revision: u64,
    auth: Option<u64>,
    feeds: HashMap<String, (FeedState, Option<(FeedOwner, bool)>)>,
    retired: u64,
    next_receipt: u64,
}
impl SafetyLane {
    fn revision(&mut self, revision: u64) -> bool {
        if revision < self.revision {
            return false;
        }
        if revision > self.revision {
            *self = Self {
                revision,
                next_receipt: self.next_receipt,
                ..Self::default()
            };
        }
        true
    }
    pub fn auth_lost(&mut self, revision: u64, auth: u64) {
        if self.revision(revision) {
            self.auth = Some(self.auth.unwrap_or(0).max(auth));
        }
    }
    pub fn open(&mut self, revision: u64, session: &str, owner: FeedOwner) -> bool {
        if !self.revision(revision) {
            return false;
        }
        if let Some((feed, _)) = self.feeds.get_mut(session) {
            if !feed.open(owner) {
                return false;
            }
            self.next_receipt += 1;
            feed.receipt = self.next_receipt;
            return true;
        }
        if owner.generation <= self.retired {
            return false;
        }
        if self.feeds.len() >= 8 {
            let old = self
                .feeds
                .iter()
                .filter(|(_, (feed, loss))| !feed.live && loss.is_none())
                .min_by_key(|(_, (feed, _))| feed.owner)
                .map(|(session, (feed, _))| (session.clone(), feed.owner.generation));
            if let Some((session, generation)) = old {
                self.feeds.remove(&session);
                self.retired = self.retired.max(generation);
            }
        }
        if self.feeds.len() >= 8 {
            return false;
        }
        self.next_receipt += 1;
        let mut feed = FeedState::new(owner);
        feed.receipt = self.next_receipt;
        self.feeds.insert(session.into(), (feed, None));
        true
    }
    pub fn lost(&mut self, revision: u64, session: &str, owner: FeedOwner, permanent: bool) {
        if !self.revision(revision) {
            return;
        }
        if let Some((feed, loss)) = self.feeds.get_mut(session) {
            if feed.lost(owner, permanent) {
                let permanent =
                    permanent || loss.is_some_and(|(old, permanent)| old == owner && permanent);
                *loss = Some((owner, permanent));
            }
        }
    }
    pub fn accepts(&self, revision: u64, session: &str, owner: FeedOwner) -> bool {
        revision == self.revision
            && self
                .feeds
                .get(session)
                .is_some_and(|(feed, loss)| loss.is_none() && feed.accepts(owner))
    }
    pub fn is_open(&self, revision: u64, session: &str, owner: FeedOwner) -> bool {
        revision == self.revision
            && self
                .feeds
                .get(session)
                .is_some_and(|(feed, _)| feed.accepts(owner))
    }
    pub fn receipt(&self, revision: u64, session: &str, owner: FeedOwner) -> Option<FeedReceipt> {
        if !self.is_open(revision, session, owner) {
            return None;
        }
        Some(FeedReceipt {
            owner,
            serial: self.feeds.get(session)?.0.receipt,
        })
    }
    pub fn is_open_receipt(&self, revision: u64, session: &str, receipt: FeedReceipt) -> bool {
        self.receipt(revision, session, receipt.owner) == Some(receipt)
    }
    pub fn accepts_receipt(&self, revision: u64, session: &str, receipt: FeedReceipt) -> bool {
        self.accepts(revision, session, receipt.owner)
            && self.is_open_receipt(revision, session, receipt)
    }
    pub fn lost_receipt(&mut self, revision: u64, session: &str, receipt: FeedReceipt) {
        if self.is_open_receipt(revision, session, receipt) {
            self.lost(revision, session, receipt.owner, true);
        }
    }
    pub fn drain(&mut self) -> (u64, Option<u64>, Vec<(String, FeedOwner, bool)>) {
        let losses = self
            .feeds
            .iter_mut()
            .filter_map(|(session, (_, loss))| {
                loss.take()
                    .map(|(owner, permanent)| (session.clone(), owner, permanent))
            })
            .collect();
        (self.revision, self.auth.take(), losses)
    }
}

pub struct FeedState {
    pub owner: FeedOwner,
    pub live: bool,
    pub receipt: u64,
    terminal: bool,
}
impl FeedState {
    pub fn new(owner: FeedOwner) -> Self {
        Self {
            owner,
            live: true,
            receipt: 0,
            terminal: false,
        }
    }
    pub fn open(&mut self, owner: FeedOwner) -> bool {
        if owner < self.owner || (owner == self.owner && self.terminal) {
            return false;
        }
        *self = Self::new(owner);
        true
    }
    pub fn lost(&mut self, owner: FeedOwner, permanent: bool) -> bool {
        if owner != self.owner {
            return false;
        }
        self.live = false;
        self.terminal |= permanent;
        true
    }
    pub fn accepts(&self, owner: FeedOwner) -> bool {
        self.live && owner == self.owner
    }
    pub fn adopt(&mut self, receipt: FeedReceipt) -> bool {
        if receipt.serial < self.receipt || !self.open(receipt.owner) {
            return false;
        }
        self.receipt = receipt.serial;
        true
    }
    pub fn accepts_receipt(&self, receipt: FeedReceipt) -> bool {
        self.accepts(receipt.owner) && self.receipt == receipt.serial
    }
}

/// Pure intent state; provider completion is not intent. Leave consumes old
/// placement and never lets Ready, admission, or a delayed EndCalls rejoin.
#[derive(Default)]
pub struct Intent {
    pub serial: u64,
    pub desired: Option<String>,
    pub connected: bool,
    pub ending: Option<u64>,
    seen_placement: HashSet<String>,
}
impl Intent {
    pub fn select_session(&mut self) {
        self.leave();
        self.seen_placement.clear();
        // The SDK-wide end barrier and serial belong to the SDK owner, not
        // the selected match. Neither may be reset until that owner is dropped.
    }
    pub fn join(&mut self, room: Option<String>) {
        self.serial += 1;
        self.desired = Some(room.unwrap_or_else(|| "all".into()));
        self.connected = false;
    }
    pub fn move_to(&mut self, room: String) {
        if self.desired.is_some() {
            self.serial += 1;
            self.desired = Some(room);
            self.connected = false;
        }
    }
    pub fn leave(&mut self) {
        self.serial += 1;
        self.desired = None;
        self.connected = false;
    }
    pub fn placement(&mut self, epoch: &str, room: Option<&str>) -> bool {
        if self.seen_placement.contains(epoch) {
            return false;
        }
        // Bounded state; reaching the bound disables further automatic moves
        // instead of forgetting old epochs and replaying a split.
        if self.seen_placement.len() >= 128 {
            return false;
        }
        self.seen_placement.insert(epoch.into());
        if self.connected && self.desired.is_some() {
            if let Some(room) = room {
                self.move_to(room.into());
                return true;
            }
        }
        false
    }
    pub fn ended(&mut self, serial: u64) -> bool {
        if self.ending != Some(serial) {
            return false;
        }
        self.ending = None;
        true
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queued_pre_pause_open_and_summary_cannot_acknowledge_a_later_resume() {
        let mut lane = SafetyLane::default();
        let owner = FeedOwner {
            generation: 1,
            epoch: 1,
        };
        assert!(lane.open(1, "match", owner));
        let old_open = lane.receipt(1, "match", owner).unwrap();
        let old_summary = old_open;
        lane.lost(1, "match", owner, false);
        assert!(lane.open(1, "match", owner));
        let current_resume = lane.receipt(1, "match", owner).unwrap();
        assert!(current_resume.serial > old_open.serial);
        let (_, _, losses) = lane.drain();
        assert_eq!(losses.len(), 1);
        let mut actor_feed = FeedState::new(owner);
        actor_feed.lost(owner, false);
        assert!(!lane.is_open_receipt(1, "match", old_open));
        assert!(!lane.accepts_receipt(1, "match", old_summary));
        assert!(!actor_feed.accepts_receipt(old_summary));
        assert!(lane.is_open_receipt(1, "match", current_resume));
        assert!(actor_feed.adopt(current_resume));
        assert!(lane.accepts_receipt(1, "match", current_resume));
        assert!(actor_feed.accepts_receipt(current_resume));
        assert!(!actor_feed.accepts_receipt(old_summary));
        lane.lost_receipt(1, "match", old_summary);
        assert!(lane.accepts_receipt(1, "match", current_resume));
    }
    #[test]
    fn leave_select_join_preserves_end_barrier_and_never_reuses_call_tags() {
        let mut intent = Intent::default();
        intent.join(Some("team:1".into()));
        let first = intent.serial;
        intent.leave();
        let end = intent.serial;
        intent.ending = Some(end);
        intent.select_session();
        intent.join(Some("team:0".into()));
        assert!(intent.serial > end && end > first);
        assert_eq!(intent.ending, Some(end));
        assert!(!intent.ended(first));
        assert!(intent.ended(end));
        assert_eq!(intent.desired.as_deref(), Some("team:0"));
    }
    #[test]
    fn connected_during_r_plus_one_refresh_stays_silent_until_fresh_policy_installed() {
        let mut gate = AudioGate::default();
        let fresh = revision_current(Some(10), Some(11));
        gate.install(fresh);
        assert!(!gate.can_open(fresh, true, true, true));
        assert!(revision_current(Some(11), Some(11)));
        gate.install(true);
        assert!(gate.can_open(true, true, true, true));
        assert!(!gate.can_open(true, false, true, true));
        gate.invalidate();
        assert!(!gate.can_open(true, true, true, true));
    }
    #[test]
    fn feed_loss_and_same_owner_resume_cannot_restore_a_pre_loss_match_get() {
        let feed = Some(FeedReceipt {
            owner: FeedOwner {
                generation: 1,
                epoch: 2,
            },
            serial: 1,
        });
        assert!(match_receipt_current(feed, feed, 0, 0));
        assert!(!match_receipt_current(feed, None, 0, 0));
        assert!(!match_receipt_current(feed, feed, 0, 1));
        assert!(match_receipt_current(feed, feed, 1, 1));
    }
    #[test]
    fn owner_rotation_rejects_an_old_priority_invocation_under_the_ticket_lock() {
        let mut gate = IntentGate {
            owner: "first-owner".into(),
            ..IntentGate::default()
        };
        let captured = gate.owner.clone();
        gate.owner = "next-owner".into();
        assert!(!gate.owns(&captured));
        assert!(gate.owns("next-owner"));
    }
    #[test]
    fn safety_lane_retains_selected_loss_and_auth_under_other_and_stale_feed_floods() {
        let mut lane = SafetyLane::default();
        let selected = FeedOwner {
            generation: 1,
            epoch: 1,
        };
        assert!(lane.open(4, "selected", selected));
        lane.lost(4, "selected", selected, true);
        lane.auth_lost(4, 9);
        for n in 2..1000 {
            let other = FeedOwner {
                generation: n,
                epoch: 1,
            };
            let session = format!("other-{n}");
            lane.open(4, &session, other);
            lane.lost(4, &session, other, true);
            lane.lost(3, "selected", selected, true);
            lane.auth_lost(4, 8);
        }
        let (revision, auth, losses) = lane.drain();
        assert_eq!(revision, 4);
        assert_eq!(auth, Some(9));
        assert!(losses
            .iter()
            .any(|(s, owner, permanent)| s == "selected" && *owner == selected && *permanent));
        assert!(losses.len() <= 8);
        let next = FeedOwner {
            generation: 1001,
            epoch: 1,
        };
        assert!(lane.open(4, "selected", next));
        lane.lost(4, "selected", selected, true);
        assert!(lane.accepts(4, "selected", next));
    }
    #[test]
    fn pause_resume_keeps_loss_latched_until_actor_observes_it() {
        let mut lane = SafetyLane::default();
        let feed = FeedOwner {
            generation: 1,
            epoch: 1,
        };
        assert!(lane.open(1, "selected", feed));
        lane.lost(1, "selected", feed, false);
        assert!(lane.open(1, "selected", feed));
        assert!(!lane.accepts(1, "selected", feed));
        assert!(lane.is_open(1, "selected", feed)); // Resume is processed after draining its older loss.
        let (_, _, losses) = lane.drain();
        assert_eq!(losses.len(), 1);
        assert!(!losses[0].2);
        assert!(lane.accepts(1, "selected", feed));
    }
    #[test]
    fn replacing_or_removing_a_lobby_ends_authority_even_when_room_key_is_unchanged() {
        let before = ("all", "100");
        let replacement = ("all", "101");
        assert_eq!(before.0, replacement.0);
        assert!(room_binding_changed(Some(before.1), Some(replacement.1)));
        assert!(room_binding_changed(Some("100"), None));
        assert!(!room_binding_changed(Some("100"), Some("100")));
    }
    #[test]
    fn delayed_join_is_rejected_at_entry_after_leave_not_just_after_enqueue() {
        let mut gate = IntentGate::default();
        let old_ticket = gate.ticket.clone();
        let (ticket, operation) = gate.prepare(None, false, true).unwrap();
        gate.ticket = ticket;
        gate.operation = operation;
        assert!(gate.prepare(Some(&old_ticket), true, false).is_err());
        let (new_ticket, new_operation) = gate.prepare(Some(&gate.ticket), true, false).unwrap();
        gate.ticket = new_ticket.clone();
        gate.operation = new_operation;
        assert!(gate.accepts(&new_ticket, new_operation));
        let (leave_ticket, leave_operation) = gate.prepare(None, false, true).unwrap();
        gate.ticket = leave_ticket;
        gate.operation = leave_operation;
        assert!(!gate.accepts(&new_ticket, new_operation));
        assert!(gate.prepare(Some(&gate.ticket), true, false).is_ok());
    }
    #[test]
    fn split_witness_is_invalidated_by_a_boundary_move_even_before_actor_consumes_it() {
        assert!(placement_is_current(3, 3, 3, 3));
        assert!(!placement_is_current(3, 3, 4, 3));
        assert!(!placement_is_current(3, 4, 4, 3));
        assert!(!placement_is_current(3, 3, 3, 0));
    }
    #[test]
    fn old_socket_close_and_post_cancel_frames_cannot_reset_new_feed() {
        let first = FeedOwner {
            generation: 1,
            epoch: 1,
        };
        let next = FeedOwner {
            generation: 2,
            epoch: 1,
        };
        let mut feed = FeedState::new(first);
        assert!(feed.open(next));
        assert!(!feed.lost(first, true));
        assert!(feed.accepts(next));
        assert!(feed.lost(next, false));
        assert!(!feed.accepts(next));
        assert!(feed.open(next));
        assert!(feed.lost(next, true));
        assert!(!feed.open(next));
        assert!(!feed.accepts(next));
        assert!(feed.open(FeedOwner {
            generation: 2,
            epoch: 2
        }));
    }
    #[test]
    fn leave_dominates_delayed_move_ready_admission_and_split() {
        let mut s = Intent::default();
        s.join(None);
        s.connected = true;
        assert!(s.placement("draft-a", Some("team:0")));
        s.ending = Some(s.serial);
        let old = s.serial;
        s.move_to("team:1".into());
        s.leave();
        assert!(s.ended(old));
        assert!(s.desired.is_none());
        assert!(!s.placement("draft-b", Some("team:0")));
        s.join(None);
        s.connected = true;
        assert!(!s.placement("draft-b", Some("team:0")));
        assert_eq!(s.desired.as_deref(), Some("all"));
    }
    #[test]
    fn each_draft_splits_once_and_late_join_starts_all() {
        let mut s = Intent::default();
        assert!(!s.placement("first", Some("team:1")));
        s.join(None);
        s.connected = true;
        assert!(!s.placement("first", Some("team:1")));
        assert_eq!(s.desired.as_deref(), Some("all"));
        assert!(s.placement("repeat", Some("team:1")));
        s.connected = true;
        s.move_to("all".into());
        s.connected = true;
        assert!(!s.placement("repeat", Some("team:1")));
        assert_eq!(s.desired.as_deref(), Some("all"));
    }
}
