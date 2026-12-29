use super::model::{Failure, Result};
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, OnceCell};

#[derive(Default)]
struct Admissions {
    closed: bool,
    reserved: bool,
    active: usize,
}
#[derive(Default)]
pub struct Lifecycle {
    admissions: Mutex<Admissions>,
    idle: Notify,
    result: OnceCell<Result<()>>,
}
pub struct Admission {
    lifecycle: Arc<Lifecycle>,
}
pub struct Reservation(Arc<Lifecycle>);
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.admissions.lock() {
            state.reserved = false;
        }
    }
}

impl Lifecycle {
    pub fn reserve(self: &Arc<Self>) -> Option<Reservation> {
        let mut state = self.admissions.lock().ok()?;
        if state.closed || state.reserved || state.active != 0 {
            return None;
        }
        state.reserved = true;
        Some(Reservation(self.clone()))
    }
    pub fn enter(self: &Arc<Self>) -> Result<Admission> {
        let mut state = self
            .admissions
            .lock()
            .map_err(|_| Failure::new("recorder_stopped"))?;
        if state.closed || state.reserved {
            return Err(Failure::new("recorder_stopped"));
        }
        state.active += 1;
        Ok(Admission {
            lifecycle: self.clone(),
        })
    }
    pub fn closed(&self) -> bool {
        self.admissions.lock().map_or(true, |s| s.closed)
    }
    pub fn close(&self) -> Result<()> {
        self.admissions
            .lock()
            .map_err(|_| Failure::new("recorder_stopped"))?
            .closed = true;
        Ok(())
    }
    pub async fn prepare(
        &self,
        quiesce: impl FnOnce(),
        finish: impl std::future::Future<Output = Result<()>>,
    ) -> Result<()> {
        self.close()?;
        self.result
            .get_or_init(|| async {
                quiesce();
                loop {
                    let notified = self.idle.notified();
                    if self
                        .admissions
                        .lock()
                        .map_err(|_| Failure::new("recorder_stopped"))?
                        .active
                        == 0
                    {
                        break;
                    }
                    notified.await;
                }
                finish.await
            })
            .await
            .clone()
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        if let Ok(mut state) = self.lifecycle.admissions.lock() {
            state.active -= 1;
            if state.active == 0 {
                self.lifecycle.idle.notify_one();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    #[test]
    fn reservation_is_exclusive_reversible_and_never_reopens_a_stopped_recorder() {
        let life = Arc::new(Lifecycle::default());
        let work = life.enter().unwrap();
        assert!(life.reserve().is_none());
        drop(work);
        let reservation = life.reserve().unwrap();
        assert!(life.reserve().is_none());
        assert!(life.enter().is_err());
        drop(reservation);
        assert!(life.enter().is_ok());
        let reservation = life.reserve().unwrap();
        life.close().unwrap();
        drop(reservation);
        assert!(life.enter().is_err());
    }
    #[tokio::test]
    async fn updater_hook_waits_for_every_worker_and_cleanup_and_remains_quiesced() {
        let lifecycle = Arc::new(Lifecycle::default());
        let upload = Arc::new(lifecycle.enter().unwrap());
        let blocking_upload = upload.clone();
        let component = lifecycle.enter().unwrap();
        let quiesced = Arc::new(AtomicBool::new(false));
        let cleanup = Arc::new(AtomicUsize::new(0));
        let worker = lifecycle.clone();
        let stopped = quiesced.clone();
        let cleaned = cleanup.clone();
        let task = tokio::spawn(async move {
            worker
                .prepare(
                    || {
                        stopped.store(true, Ordering::Release);
                    },
                    async {
                        cleaned.fetch_add(1, Ordering::AcqRel);
                        Ok(())
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        assert!(quiesced.load(Ordering::Acquire));
        assert!(lifecycle.enter().is_err());
        assert!(!task.is_finished());
        drop(upload);
        drop(component);
        tokio::task::yield_now().await;
        assert_eq!(cleanup.load(Ordering::Acquire), 0);
        assert!(!task.is_finished());
        drop(blocking_upload);
        task.await.unwrap().unwrap();
        lifecycle
            .prepare(|| panic!("shutdown repeated"), async {
                panic!("cleanup repeated")
            })
            .await
            .unwrap();
        assert_eq!(cleanup.load(Ordering::Acquire), 1);
        assert!(lifecycle.enter().is_err());
    }
    #[tokio::test]
    async fn failed_cleanup_stays_quiesced_and_is_not_reported_as_ready() {
        let lifecycle = Lifecycle::default();
        let error = lifecycle
            .prepare(|| {}, async {
                Err(Failure::new("component_cache_unavailable"))
            })
            .await
            .unwrap_err();
        assert!(lifecycle.closed());
        assert_eq!(
            lifecycle
                .prepare(|| panic!(), async { Ok(()) })
                .await
                .unwrap_err()
                .code,
            error.code
        );
    }
    #[tokio::test]
    async fn shutdown_joins_the_real_recorder_before_component_cache_cleanup() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("archive");
        let actor = super::super::actor::Actor::start(
            root.clone(),
            temp.path().join("preferences.json"),
            None,
        )
        .unwrap();
        actor
            .call(|r| r.preferences(true, false, 30, None))
            .await
            .unwrap();
        let manager = civup_components::ComponentManager::new(civup_components::Config::new(
            temp.path().join("components"),
        ))
        .unwrap();
        let lifecycle = Arc::new(Lifecycle::default());
        let reservation =
            super::super::components::Busy::admitted(&Arc::new(AtomicBool::new(false)), &lifecycle)
                .unwrap();
        let blocking = reservation.clone();
        drop(reservation);
        let worker = lifecycle.clone();
        let stopped = actor.clone();
        let task = tokio::spawn(async move {
            worker
                .prepare(|| stopped.shutdown(), async move {
                    tokio::task::spawn_blocking(move || {
                        actor.join();
                        // Reopening the actual store proves its sole owner and pending handles were dropped.
                        let _released =
                            civup_native::CaptureStore::open(root, civup_native::Config::default())
                                .unwrap();
                        manager.clear_cache().unwrap();
                    })
                    .await
                    .unwrap();
                    Ok(())
                })
                .await
        });
        tokio::task::yield_now().await;
        assert!(!task.is_finished());
        assert!(lifecycle.enter().is_err());
        drop(blocking);
        task.await.unwrap().unwrap();
    }
}
