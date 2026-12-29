//! Private cancellation journal, independent of optional provider tokens.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

/// One process-wide lane covers descriptor capture through POST completion and
/// every cleanup sweep (including startup and session changes). No network
/// cancellation can rotate the captured generation while this lease is held.
#[derive(Default)]
pub struct AdmissionOrder(Arc<tokio::sync::Mutex<()>>);
pub struct AdmissionLease {
    _guard: tokio::sync::OwnedMutexGuard<()>,
}
impl AdmissionOrder {
    pub async fn acquire(&self) -> AdmissionLease {
        AdmissionLease {
            _guard: self.0.clone().lock_owned().await,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionAttempt {
    pub session: String,
    pub attempt_id: String,
    pub expected_generation: String,
}
impl AdmissionAttempt {
    pub fn body(&self, grant: bool) -> Value {
        let mut body =
            json!({"attemptId":self.attempt_id,"expectedGeneration":self.expected_generation});
        if grant {
            body["requestId"] = json!(self.attempt_id);
        }
        body
    }
}

#[derive(Default, Deserialize, Serialize)]
pub struct Ledger {
    attempts: Vec<AdmissionAttempt>,
}
impl Ledger {
    pub fn read(value: Option<&str>) -> Result<Self, String> {
        let ledger: Self = value
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| "sdk_failed".to_string())?
            .unwrap_or_default();
        if ledger.attempts.len() > 16 {
            return Err("sdk_failed".into());
        }
        Ok(ledger)
    }
    pub fn add(&mut self, attempt: AdmissionAttempt) -> Result<(), String> {
        if self.attempts.contains(&attempt) {
            return Ok(());
        }
        // Never evict debt to make room for a new POST. Cleanup remains possible
        // at the bound, independently of authorization enablement and sign-out.
        if self.attempts.len() >= 16 {
            return Err("voice_busy".into());
        }
        self.attempts.push(attempt);
        Ok(())
    }
    pub fn acknowledge(&mut self, attempt: &AdmissionAttempt) {
        self.attempts.retain(|old| old != attempt);
    }
    pub fn pending(&self) -> &[AdmissionAttempt] {
        &self.attempts
    }
    pub fn encode(&self) -> Result<String, String> {
        serde_json::to_string(self).map_err(|_| "sdk_failed".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dispatched_cleanup_settles_before_descriptor_and_no_cleanup_can_interleave_post() {
        use std::{
            future::Future,
            task::{Context, Poll, Waker},
        };
        let order = AdmissionOrder::default();
        let cleanup_a = AdmissionLease {
            _guard: order.0.clone().try_lock_owned().unwrap(),
        };
        let mut descriptor = Box::pin(order.acquire());
        let mut context = Context::from_waker(Waker::noop());
        assert!(descriptor.as_mut().poll(&mut context).is_pending());
        drop(cleanup_a);
        let descriptor_to_post_b = match descriptor.as_mut().poll(&mut context) {
            Poll::Ready(lease) => lease,
            Poll::Pending => panic!("settled cleanup must release descriptor capture"),
        };
        assert!(order.0.clone().try_lock_owned().is_err()); // No DELETE(A) after the fresh GET.
        let post_b = descriptor_to_post_b; // The actual request carries the same lease, not a reacquisition.
        assert!(order.0.clone().try_lock_owned().is_err());
        drop(post_b); // POST acceptance/discard releases; only now can original A be retired.
        assert!(order.0.clone().try_lock_owned().is_ok());
    }
    fn attempt(session: &str) -> AdmissionAttempt {
        AdmissionAttempt {
            session: session.into(),
            attempt_id: format!("attempt-{session}"),
            expected_generation: "original-generation".into(),
        }
    }
    #[test]
    fn failed_a_survives_b_and_restart_until_its_exact_delete_succeeds() {
        let a = attempt("a");
        let b = attempt("b");
        let mut ledger = Ledger::default();
        ledger.add(a.clone()).unwrap();
        ledger.add(b.clone()).unwrap();
        let bytes = ledger.encode().unwrap();
        let mut restored = Ledger::read(Some(&bytes)).unwrap();
        let mut wrong = a.clone();
        wrong.expected_generation = "replacement-generation".into();
        restored.acknowledge(&wrong);
        assert_eq!(restored.pending().len(), 2);
        restored.acknowledge(&a);
        assert_eq!(restored.pending(), &[b]);
    }
    #[test]
    fn full_ledger_refuses_new_debt_but_can_still_retire_old_debt() {
        let mut ledger = Ledger::default();
        for n in 0..16 {
            ledger.add(attempt(&n.to_string())).unwrap();
        }
        assert!(ledger.add(attempt("overflow")).is_err());
        assert_eq!(ledger.pending().len(), 16);
        ledger.acknowledge(&attempt("0"));
        ledger.add(attempt("next")).unwrap();
        assert_eq!(ledger.pending().len(), 16);
    }
}
