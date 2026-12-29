use futures_util::future::{join, BoxFuture};
use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::Manager;
use tokio::sync::Notify;

const QUIT_LIMIT: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct Shutdown(Arc<Coordinator>);

#[derive(Default)]
struct Coordinator {
    state: Mutex<State>,
    changed: Notify,
}

#[derive(Default)]
struct State {
    started: bool,
    result: Option<Result<(), ()>>,
    exit_waiting: bool,
    exit_code: Option<i32>,
    exit_authorized: bool,
}

#[derive(Debug, PartialEq)]
enum ExitAction {
    Allow,
    Start,
    Wait,
}

impl Coordinator {
    // A detached preparation owns both cleanups, even if an updater waiter is dropped.
    fn start(
        self: &Arc<Self>,
        prepare: impl Future<Output = Result<(), ()>> + Send + 'static,
    ) -> bool {
        {
            let mut state = self.state.lock().unwrap();
            if state.started {
                return false;
            }
            state.started = true;
        }
        let owner = self.clone();
        tauri::async_runtime::spawn(async move {
            let result = prepare.await;
            owner.state.lock().unwrap().result = Some(result);
            owner.changed.notify_waiters();
        });
        true
    }

    async fn wait(&self) -> Result<(), ()> {
        loop {
            let changed = self.changed.notified();
            if let Some(result) = self.state.lock().unwrap().result {
                return result;
            }
            changed.await;
        }
    }

    fn request_exit(&self, code: Option<i32>) -> ExitAction {
        let mut state = self.state.lock().unwrap();
        if !state.exit_authorized && state.exit_code.is_none() {
            state.exit_code = code;
        }
        if state.exit_authorized && code.unwrap_or(0) == state.exit_code.unwrap_or(0) {
            return ExitAction::Allow;
        }
        if state.exit_waiting {
            return ExitAction::Wait;
        }
        state.exit_waiting = true;
        ExitAction::Start
    }

    // Quit gives clean-up a limited time and then exits anyway. Only updates need it to succeed.
    async fn finish_exit(&self, limit: Duration) -> Option<i32> {
        if !matches!(tokio::time::timeout(limit, self.wait()).await, Ok(Ok(()))) {
            eprintln!("[shutdown] application cleanup did not complete");
        }
        let mut state = self.state.lock().unwrap();
        if !state.exit_waiting || state.exit_authorized {
            return None;
        }
        state.exit_authorized = true;
        Some(state.exit_code.unwrap_or(0))
    }

    fn succeeded(&self) -> bool {
        self.state.lock().unwrap().result == Some(Ok(()))
    }
}

async fn prepare_both(
    companion: impl Future<Output = Result<(), ()>>,
    native: impl Future<Output = Result<(), ()>>,
    native_complete: impl FnOnce() -> bool,
) -> Result<(), ()> {
    // An error is a value here: neither subsystem's cleanup cancels the other.
    let (companion, native) = join(companion, native).await;
    if companion.is_ok() && native.is_ok() && native_complete() {
        Ok(())
    } else {
        Err(())
    }
}

fn request_preparation(app: &tauri::AppHandle) -> Arc<Coordinator> {
    // This signal must run before admission draining, thread joins, or any await.
    crate::discord::request_stop(app);
    if let Some(companion) = app.try_state::<crate::companion::Companion>() {
        companion.request_stop();
    }
    let owner = app.state::<Shutdown>().0.clone();
    let handle = app.clone();
    owner.start(async move {
        let companion = async {
            if handle.try_state::<crate::companion::Companion>().is_none() {
                return Ok(());
            }
            crate::companion::prepare_shutdown(&handle)
                .await
                .map_err(|error| eprintln!("[shutdown:companion] {error:?}"))
        };
        prepare_both(
            companion,
            crate::discord::prepare_application_update(handle.clone()),
            || crate::discord::shutdown_complete(&handle),
        )
        .await
    });
    owner
}

pub fn prepare_application_update(app: tauri::AppHandle) -> BoxFuture<'static, Result<(), ()>> {
    let owner = request_preparation(&app);
    Box::pin(async move { owner.wait().await })
}

/// True means the current ExitRequested must be prevented while clean-up runs.
pub fn prepare_exit(app: tauri::AppHandle, code: Option<i32>) -> bool {
    let owner = request_preparation(&app);
    match owner.request_exit(code) {
        ExitAction::Allow => false,
        ExitAction::Wait => true,
        ExitAction::Start => {
            tauri::async_runtime::spawn(async move {
                if let Some(code) = owner.finish_exit(QUIT_LIMIT).await {
                    crate::transport::dispose(&app);
                    app.exit(code);
                }
            });
            true
        }
    }
}

pub fn emergency_stop(app: &tauri::AppHandle) {
    crate::discord::request_stop(app);
    if let Some(companion) = app.try_state::<crate::companion::Companion>() {
        companion.request_stop();
    }
    if app
        .try_state::<Shutdown>()
        .is_some_and(|state| state.0.succeeded())
    {
        crate::transport::dispose(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn quit_and_update_each_wait_for_both_independently_delayed_subsystems() {
        for quit in [false, true] {
            for delay_native in [false, true] {
                let owner = Arc::new(Coordinator::default());
                let (send, receive) = oneshot::channel();
                let delayed = async move { receive.await.unwrap() };
                let completed = async { Ok(()) };
                if delay_native {
                    owner.start(prepare_both(completed, delayed, || true));
                } else {
                    owner.start(prepare_both(delayed, completed, || true));
                }
                if quit {
                    assert_eq!(owner.request_exit(Some(17)), ExitAction::Start);
                }
                let waiting = owner.clone();
                let task = tokio::spawn(async move { waiting.wait().await });
                tokio::task::yield_now().await;
                assert!(!task.is_finished());
                assert!(!owner.succeeded());
                send.send(Ok(())).unwrap();
                task.await.unwrap().unwrap();
                assert!(owner.succeeded());
                if quit {
                    assert_eq!(owner.finish_exit(QUIT_LIMIT).await, Some(17));
                    assert_eq!(owner.request_exit(Some(17)), ExitAction::Allow);
                }
            }
        }
    }

    #[tokio::test]
    async fn either_failure_waits_for_the_other_cleanup_refuses_updates_and_still_quits() {
        for native_fails in [false, true] {
            let owner = Arc::new(Coordinator::default());
            let (send, receive) = oneshot::channel();
            let delayed = async move { receive.await.unwrap() };
            let failed = async { Err(()) };
            if native_fails {
                owner.start(prepare_both(delayed, failed, || true));
            } else {
                owner.start(prepare_both(failed, delayed, || true));
            }
            assert_eq!(owner.request_exit(Some(9)), ExitAction::Start);
            let waiting = owner.clone();
            let task = tokio::spawn(async move { waiting.wait().await });
            tokio::task::yield_now().await;
            assert!(!task.is_finished());
            send.send(Ok(())).unwrap();
            assert_eq!(task.await.unwrap(), Err(()));
            assert_eq!(owner.finish_exit(QUIT_LIMIT).await, Some(9));
            assert_eq!(owner.request_exit(Some(9)), ExitAction::Allow);
            assert_eq!(owner.wait().await, Err(()));
            assert!(!owner.start(async { panic!("failed preparation was retried") }));
        }
    }

    #[tokio::test]
    async fn successful_futures_without_native_completion_proof_remain_failed() {
        let owner = Arc::new(Coordinator::default());
        owner.start(prepare_both(async { Ok(()) }, async { Ok(()) }, || false));
        assert_eq!(owner.wait().await, Err(()));
        assert!(!owner.succeeded());
    }

    #[tokio::test]
    async fn quit_stops_waiting_for_a_cleanup_that_hangs() {
        let owner = Arc::new(Coordinator::default());
        owner.start(std::future::pending());
        assert_eq!(owner.request_exit(None), ExitAction::Start);
        assert_eq!(owner.request_exit(None), ExitAction::Wait);
        assert_eq!(owner.finish_exit(Duration::from_millis(10)).await, Some(0));
        assert_eq!(owner.request_exit(Some(0)), ExitAction::Allow);
        assert!(!owner.succeeded());
    }

    #[tokio::test]
    async fn overlap_repeated_quit_and_dropped_update_waiter_share_one_preparation_and_exit_code() {
        let owner = Arc::new(Coordinator::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let (send, receive) = oneshot::channel();
        let count = calls.clone();
        assert!(owner.start(async move {
            count.fetch_add(1, Ordering::SeqCst);
            receive.await.unwrap()
        }));
        let updating = owner.clone();
        let update = tokio::spawn(async move { updating.wait().await });
        tokio::task::yield_now().await;
        update.abort(); // A caller does not own or cancel preparation.
        assert!(update.await.unwrap_err().is_cancelled());
        assert_eq!(owner.request_exit(None), ExitAction::Start);
        assert_eq!(owner.request_exit(Some(42)), ExitAction::Wait);
        assert_eq!(owner.request_exit(Some(7)), ExitAction::Wait);
        assert!(!owner.start(async { panic!("overlapping update started a second preparation") }));
        send.send(Ok(())).unwrap();
        owner.wait().await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(owner.finish_exit(QUIT_LIMIT).await, Some(42));
        assert_eq!(owner.finish_exit(QUIT_LIMIT).await, None);
        assert_eq!(owner.request_exit(Some(7)), ExitAction::Wait);
        assert_eq!(owner.request_exit(Some(42)), ExitAction::Allow);
    }
}
