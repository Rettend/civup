//! Bounded HTTP completion delivery, separate from the ordinary command mailbox.
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

pub struct CompletionLane<T> {
    active: Arc<AtomicUsize>,
    queue: Mutex<Vec<(T, Permit)>>,
}
impl<T> Default for CompletionLane<T> {
    fn default() -> Self {
        Self {
            active: Arc::default(),
            queue: Mutex::default(),
        }
    }
}
pub struct Permit(Arc<AtomicUsize>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
impl<T> CompletionLane<T> {
    pub fn reserve(&self) -> Option<Permit> {
        self.active
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < 8).then_some(n + 1)
            })
            .ok()?;
        Some(Permit(self.active.clone()))
    }
    pub fn complete(&self, permit: Permit, value: T) {
        if let Ok(mut queue) = self.queue.lock() {
            queue.push((value, permit));
        }
    }
    pub fn drain(&self) -> Vec<T> {
        self.queue
            .lock()
            .map(|mut q| q.drain(..).map(|(value, _)| value).collect())
            .unwrap_or_default()
    }
}

#[derive(Default)]
pub struct Flight(bool);
impl Flight {
    pub fn begin(&mut self) -> bool {
        if self.0 {
            return false;
        }
        self.0 = true;
        true
    }
    pub fn finish(&mut self) {
        self.0 = false;
    }
}
/// Waits between automatic retries: five seconds, doubling up to five minutes.
#[derive(Default)]
pub struct Backoff {
    failures: u32,
    until: Option<Instant>,
}
impl Backoff {
    pub fn fail(&mut self, now: Instant) {
        let seconds = (5u64 << self.failures.min(6)).min(300);
        self.failures = self.failures.saturating_add(1);
        self.until = Some(now + Duration::from_secs(seconds));
    }
    pub fn remaining(&self, now: Instant) -> Option<Duration> {
        self.until.map(|until| until.saturating_duration_since(now))
    }
    pub fn waiting(&self, now: Instant) -> bool {
        self.until.is_some_and(|until| now < until)
    }
    /// True once, when a scheduled retry should start.
    pub fn due(&mut self, now: Instant) -> bool {
        if self.until.is_none_or(|until| now < until) {
            return false;
        }
        self.until = None;
        true
    }
}
#[derive(Default)]
pub struct PolicyRead {
    pending: Option<u64>,
    installed: Option<u64>,
    needs_read: bool,
}
impl PolicyRead {
    pub fn begin(&mut self, generation: u64) -> bool {
        if self.pending.is_some() {
            return false;
        }
        self.pending = Some(generation);
        self.needs_read = false;
        true
    }
    pub fn invalidate(&mut self) {
        self.installed = None;
        self.needs_read = true;
    }
    pub fn complete(&mut self, generation: u64, current: u64) -> bool {
        if self.pending != Some(generation) {
            return false;
        }
        self.pending = None;
        if generation != current {
            return false;
        }
        self.installed = Some(generation);
        self.needs_read = false;
        true
    }
    pub fn current(&self, generation: u64) -> bool {
        self.installed == Some(generation)
    }
    pub fn cancel_unissued(&mut self) {
        self.pending = None;
        self.needs_read = true;
    }
    pub fn failed(&mut self) {
        self.installed = None;
        self.needs_read = false;
    }
    pub fn generation(&self) -> Option<u64> {
        self.pending
    }
    pub fn needs_read(&self) -> bool {
        self.needs_read
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn retries_wait_longer_each_time_up_to_five_minutes() {
        use std::time::{Duration, Instant};
        let start = Instant::now();
        let mut retry = super::Backoff::default();
        assert!(!retry.waiting(start) && !retry.due(start));
        let mut waits = Vec::new();
        for _ in 0..9 {
            retry.fail(start);
            let mut seconds = 0;
            while retry.waiting(start + Duration::from_secs(seconds)) {
                seconds += 1;
            }
            assert!(retry.due(start + Duration::from_secs(seconds)));
            assert!(!retry.due(start + Duration::from_secs(seconds)));
            waits.push(seconds);
        }
        assert!(waits.windows(2).all(|w| w[0] <= w[1]));
        assert!(waits[0] <= 10 && waits[1] > waits[0]);
        assert!((60..=300).contains(&waits[8]));
    }
    use super::*;
    #[test]
    fn overflow_invalidates_old_social_but_does_not_settle_refresh_http_or_token_install() {
        let mut social = PolicyRead::default();
        let mut refresh = Flight::default();
        assert!(social.begin(1));
        assert!(refresh.begin());
        social.invalidate(); // Same production overflow path; pending work remains pending.
        assert!(!social.begin(2));
        assert!(!refresh.begin());
        assert!(!social.complete(1, 2)); // Old everyone-visible response is unusable.
        assert!(!social.current(2));
        assert!(social.begin(2));
        assert!(!refresh.begin()); // HTTP succeeded, SDK TokenUpdated still pending.
        assert!(social.complete(2, 2));
        assert!(social.current(2));
        refresh.finish(); // Only its real error or TokenUpdated settles it.
        assert!(refresh.begin());
    }
    #[test]
    fn reserved_http_completions_cannot_be_lost_to_the_ordinary_mailbox() {
        let lane = CompletionLane::default();
        for kind in [
            "config",
            "descriptor",
            "refresh",
            "social",
            "match",
            "match",
            "match",
            "match",
        ] {
            let permit = lane.reserve().unwrap();
            lane.complete(permit, kind);
        }
        assert!(lane.reserve().is_none());
        let completed = lane.drain();
        assert_eq!(completed.len(), 8);
        assert!(
            completed.contains(&"config")
                && completed.contains(&"descriptor")
                && completed.contains(&"refresh")
        );
        assert!(lane.reserve().is_some());
    }
    #[test]
    fn deferred_policy_read_waits_for_a_completion_and_failed_reads_do_not_hot_retry() {
        let mut policy = PolicyRead::default();
        policy.invalidate();
        assert!(policy.begin(1));
        policy.cancel_unissued(); // Completion capacity was full; no HTTP was dispatched.
        assert!(policy.needs_read());
        assert!(policy.begin(1)); // The actor retries once on a real completion/capacity event.
        assert_eq!(policy.generation(), Some(1));
        assert!(!policy.complete(1, 2)); // Invalidation between begin and dispatch remains fenced.
        assert!(policy.begin(2));
        assert!(policy.complete(2, 2));
        policy.failed(); // Current read failed: stay closed, do not poll the server.
        assert!(!policy.needs_read());
        assert!(!policy.current(2));
    }
}
