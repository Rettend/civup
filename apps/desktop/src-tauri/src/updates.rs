//! Native-only application updater. No IPC accepts URLs, paths, keys, or package bytes.
use futures_util::{future::BoxFuture, StreamExt};
use serde::Serialize;
use std::{
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::{watch, Mutex as AsyncMutex};

const MANIFEST_LIMIT: usize = 256 * 1024;
const PACKAGE_LIMIT: usize = 256 * 1024 * 1024;
const ENDPOINT: &str = env!("CIVUP_UPDATE_ENDPOINT");
const PUBLIC_KEY: &str = env!("CIVUP_UPDATE_PUBLIC_KEY");

/// The final host must stop accepting new game/component/upload work, await all
/// outstanding work and recording shutdown, and clear provider caches. Returning
/// Err prevents installation. Never bind a webview acknowledgement or a no-op.
pub type ShutdownHook = fn(tauri::AppHandle) -> BoxFuture<'static, Result<(), ()>>;

#[derive(Default)]
pub struct Updates {
    operation: AsyncMutex<()>,
    inner: Mutex<Inner>,
    shutdown: OnceLock<ShutdownHook>,
}

/// Bind once during native setup. Absence is deliberately fail-closed.
pub fn bind_shutdown(app: &tauri::AppHandle, hook: ShutdownHook) -> Result<(), ShutdownHook> {
    app.state::<Updates>().shutdown.set(hook)?;
    schedule(app);
    Ok(())
}

struct Inner<T = Update> {
    revision: u64,
    phase: Phase,
    selected: Option<T>,
    // Independent lifetimes, never derived from the changing status revision.
    selection_id: Option<String>,
    operation_id: Option<String>,
    payload_id: Option<String>,
    bytes: Option<Vec<u8>>,
    shutdown_started: bool,
    downloaded: usize,
    total: Option<u64>,
    cancel: Option<watch::Sender<bool>>,
}

impl<T> Default for Inner<T> {
    fn default() -> Self {
        Self {
            revision: 0,
            phase: Phase::Idle,
            selected: None,
            selection_id: None,
            operation_id: None,
            payload_id: None,
            bytes: None,
            shutdown_started: false,
            downloaded: 0,
            total: None,
            cancel: None,
        }
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    #[default]
    Idle,
    Checking,
    Available,
    Current,
    Downloading,
    Ready,
    Preparing,
    Installing,
    Complete,
    Failed,
    InstallFailed,
    Cancelled,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    revision: u64,
    operation_id: Option<String>,
    selection_id: Option<String>,
    payload_id: Option<String>,
    configured: bool,
    install_enabled: bool,
    current_version: String,
    version: Option<String>,
    phase: Phase,
    downloaded: usize,
    total: Option<u64>,
}

fn trusted_url(value: &str) -> bool {
    tauri::Url::parse(value).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
    })
}
fn package_url(version: &str, url: &str) -> bool {
    let parts: Vec<_> = version.split('.').collect();
    if parts.len() != 3
        || !parts
            .iter()
            .all(|v| v.parse::<u16>().is_ok_and(|n| n.to_string() == *v))
    {
        return false;
    }
    let base = "https://github.com/Rettend/civup/releases/download";
    url == format!("{base}/desktop-v{version}/CivUp_{version}_x64-setup.exe")
}
fn configured() -> bool {
    !PUBLIC_KEY.is_empty() && trusted_url(ENDPOINT)
}

fn snapshot(app: &tauri::AppHandle) -> Status {
    let state = app.state::<Updates>();
    let mut inner = state.inner.lock().unwrap();
    inner.revision += 1;
    Status {
        revision: inner.revision,
        operation_id: inner.operation_id.clone(),
        selection_id: inner.selection_id.clone(),
        payload_id: inner.payload_id.clone(),
        configured: configured(),
        install_enabled: state.shutdown.get().is_some(),
        current_version: app.package_info().version.to_string(),
        version: inner.selected.as_ref().map(|update| update.version.clone()),
        phase: inner.phase,
        downloaded: inner.downloaded,
        total: inner.total,
    }
}
fn emit(app: &tauri::AppHandle) {
    let _ = app.emit("desktop-update", snapshot(app));
}

#[tauri::command]
pub fn update_status(app: tauri::AppHandle) -> Status {
    snapshot(&app)
}

#[derive(Debug, PartialEq, Eq)]
enum Failure {
    Failed,
    Cancelled,
}

fn github_redirect(url: &tauri::Url) -> bool {
    trusted_url(url.as_str())
        && url.port().is_none()
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}
fn client() -> Result<reqwest::Client, Failure> {
    reqwest::Client::builder()
        .https_only(true)
        // Do not let a trusted endpoint redirect downloads to unreviewed hosts.
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() <= 4
                && attempt.previous().iter().all(github_redirect)
                && github_redirect(attempt.url())
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|_| Failure::Failed)
}

fn within_limit(current: usize, chunk: usize, total: Option<u64>, limit: usize) -> bool {
    total.is_none_or(|total| total <= limit as u64)
        && current.checked_add(chunk).is_some_and(|size| size <= limit)
}

async fn receive(
    app: &tauri::AppHandle,
    url: &str,
    limit: usize,
    progress: bool,
) -> Result<Option<Vec<u8>>, Failure> {
    if !trusted_url(url) {
        return Err(Failure::Failed);
    }
    let response = client()?
        .get(url)
        .send()
        .await
        .map_err(|_| Failure::Failed)?;
    if response.status() == reqwest::StatusCode::NO_CONTENT && !progress {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(Failure::Failed);
    }
    let total = response.content_length();
    if !within_limit(0, 0, total, limit) {
        return Err(Failure::Failed);
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    let mut last = Instant::now();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| Failure::Failed)?;
        if !within_limit(bytes.len(), chunk.len(), total, limit) {
            return Err(Failure::Failed);
        }
        bytes.extend_from_slice(&chunk);
        if progress {
            {
                let state = app.state::<Updates>();
                let mut inner = state.inner.lock().unwrap();
                inner.downloaded = bytes.len();
                inner.total = total;
            }
            if last.elapsed() >= Duration::from_millis(100) {
                emit(app);
                last = Instant::now();
            }
        }
    }
    Ok(Some(bytes))
}

fn identity() -> Result<String, &'static str> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| "unavailable")?;
    Ok(format!("{:032x}", u128::from_be_bytes(random)))
}

fn start<T>(inner: &mut Inner<T>, phase: Phase) -> Result<watch::Receiver<bool>, &'static str> {
    let operation_id = identity()?;
    let (sender, receiver) = watch::channel(false);
    inner.operation_id = Some(operation_id);
    inner.cancel = Some(sender);
    inner.phase = phase;
    Ok(receiver)
}

fn begin_check<T>(inner: &mut Inner<T>) -> Result<watch::Receiver<bool>, &'static str> {
    if inner.shutdown_started {
        return Err("unavailable");
    }
    let cancel = start(inner, Phase::Checking)?;
    inner.selected = None;
    inner.selection_id = None;
    inner.bytes = None;
    inner.payload_id = None;
    inner.downloaded = 0;
    inner.total = None;
    Ok(cancel)
}

fn select<T>(inner: &mut Inner<T>, update: Option<T>) -> Result<Phase, &'static str> {
    let selection_id = update.as_ref().map(|_| identity()).transpose()?;
    let phase = if update.is_some() {
        Phase::Available
    } else {
        Phase::Current
    };
    inner.selected = update;
    inner.selection_id = selection_id;
    Ok(phase)
}

fn begin_download<T: Clone>(
    inner: &mut Inner<T>,
    selection_id: &str,
) -> Result<(T, watch::Receiver<bool>), &'static str> {
    if inner.shutdown_started {
        return Err("unavailable");
    }
    if inner.selection_id.as_deref() != Some(selection_id) {
        return Err("stale");
    }
    let update = inner.selected.clone().ok_or("unavailable")?;
    let cancel = start(inner, Phase::Downloading)?;
    inner.bytes = None;
    inner.payload_id = None;
    inner.downloaded = 0;
    inner.total = None;
    Ok((update, cancel))
}

fn store_payload<T>(inner: &mut Inner<T>, bytes: Vec<u8>) -> Result<(), &'static str> {
    let payload_id = identity()?;
    inner.bytes = Some(bytes);
    inner.payload_id = Some(payload_id);
    Ok(())
}

fn cancel_operation<T>(inner: &Inner<T>, operation_id: &str) -> Result<(), &'static str> {
    if inner.operation_id.as_deref() != Some(operation_id) {
        return Err("stale");
    }
    let cancel = inner.cancel.as_ref().ok_or("unavailable")?;
    cancel.send(true).map_err(|_| "unavailable")
}

fn claim_install<T: Clone>(
    inner: &mut Inner<T>,
    selection_id: &str,
    payload_id: &str,
) -> Result<(T, Vec<u8>), &'static str> {
    if inner.selection_id.as_deref() != Some(selection_id)
        || inner.payload_id.as_deref() != Some(payload_id)
    {
        return Err("stale");
    }
    if inner.phase != Phase::Ready || inner.shutdown_started {
        return Err("unavailable");
    }
    let update = inner.selected.clone().ok_or("unavailable")?;
    let bytes = inner.bytes.take().ok_or("unavailable")?;
    inner.payload_id = None;
    inner.selection_id = None;
    inner.phase = Phase::Preparing;
    inner.shutdown_started = true;
    Ok((update, bytes))
}
fn settle<T>(inner: &mut Inner<T>, result: Result<Phase, Failure>) {
    inner.cancel = None;
    inner.operation_id = None;
    inner.phase = match result {
        Ok(phase) => phase,
        Err(Failure::Cancelled) => Phase::Cancelled,
        Err(Failure::Failed) => Phase::Failed,
    };
}
fn finish(app: &tauri::AppHandle, result: Result<Phase, Failure>) -> Status {
    settle(&mut app.state::<Updates>().inner.lock().unwrap(), result);
    emit(app);
    snapshot(app)
}

#[cfg(windows)]
pub fn handing_over(app: &tauri::AppHandle) -> bool {
    app.try_state::<Updates>()
        .is_some_and(|s| s.inner.lock().is_ok_and(|i| i.shutdown_started))
}

fn background_allowed<T>(inner: &Inner<T>) -> bool {
    !inner.shutdown_started
        && matches!(
            inner.phase,
            Phase::Idle | Phase::Current | Phase::Cancelled | Phase::Failed
        )
}

fn schedule(app: &tauri::AppHandle) {
    if !configured() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let state = app.state::<Updates>();
            if background_allowed(&state.inner.lock().unwrap()) {
                if let Ok(Some(update)) = check_manifest(&app).await {
                    if let Ok(_operation) = state.operation.try_lock() {
                        let mut inner = state.inner.lock().unwrap();
                        if background_allowed(&inner) && select(&mut inner, Some(update)).is_ok() {
                            inner.phase = Phase::Available;
                            drop(inner);
                            emit(&app);
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(24 * 60 * 60)).await;
        }
    });
}

async fn check_manifest(app: &tauri::AppHandle) -> Result<Option<Update>, Failure> {
    // Bounded manifest fetch, then Tauri's own target/version selection and
    // signature validation. restore_update requires a version-bound signature.
    let Some(bytes) = tokio::time::timeout(
        Duration::from_secs(30),
        receive(app, ENDPOINT, MANIFEST_LIMIT, false),
    )
    .await
    .map_err(|_| Failure::Failed)??
    else {
        return Ok(None);
    };
    let manifest = serde_json::from_slice(&bytes).map_err(|_| Failure::Failed)?;
    restore(app, manifest, false)
}

fn restore(
    app: &tauri::AppHandle,
    manifest: serde_json::Value,
    hidden: bool,
) -> Result<Option<Update>, Failure> {
    let mut args = vec![format!("/WAITPID={}", std::process::id())];
    if hidden {
        args.push("/BACKGROUND".to_owned());
    }
    let updater = app
        .updater_builder()
        .restart_after_install(false)
        .installer_args(args)
        .pubkey(PUBLIC_KEY)
        .endpoints(vec![
            tauri::Url::parse(ENDPOINT).map_err(|_| Failure::Failed)?
        ])
        .map_err(|_| Failure::Failed)?
        .build()
        .map_err(|_| Failure::Failed)?;
    let update = updater
        .restore_update(manifest)
        .map_err(|_| Failure::Failed)?;
    if update
        .as_ref()
        .is_some_and(|update| !package_url(&update.version, update.download_url.as_str()))
    {
        return Err(Failure::Failed);
    }
    Ok(update)
}

#[tauri::command]
pub async fn update_check(app: tauri::AppHandle) -> Result<Status, &'static str> {
    let state = app.state::<Updates>();
    let _operation = state.operation.try_lock().map_err(|_| "busy")?;
    if !configured() {
        return Ok(snapshot(&app));
    }
    let mut cancel = {
        let mut inner = state.inner.lock().unwrap();
        begin_check(&mut inner)?
    };
    emit(&app);
    let task = async {
        let update = check_manifest(&app).await?;
        select(&mut state.inner.lock().unwrap(), update).map_err(|_| Failure::Failed)
    };
    let result = tokio::select! { biased; _ = cancel.changed() => Err(Failure::Cancelled), result = task => result };
    Ok(finish(&app, result))
}

#[tauri::command]
pub async fn update_download(
    app: tauri::AppHandle,
    selection_id: String,
) -> Result<Status, &'static str> {
    let state = app.state::<Updates>();
    let _operation = state.operation.try_lock().map_err(|_| "busy")?;
    let (update, mut cancel) = {
        let mut inner = state.inner.lock().unwrap();
        begin_download(&mut inner, &selection_id)?
    };
    emit(&app);
    let task = async {
        let bytes = receive(&app, update.download_url.as_str(), PACKAGE_LIMIT, true)
            .await?
            .ok_or(Failure::Failed)?;
        // This is Tauri's minisign validation, including the announced version.
        update.verify(&bytes).map_err(|_| Failure::Failed)?;
        store_payload(&mut state.inner.lock().unwrap(), bytes).map_err(|_| Failure::Failed)?;
        Ok(Phase::Ready)
    };
    let result = tokio::select! { biased; _ = cancel.changed() => Err(Failure::Cancelled), result = task => result };
    Ok(finish(&app, result))
}

#[tauri::command]
pub fn update_cancel(app: tauri::AppHandle, operation_id: String) -> Result<Status, &'static str> {
    let state = app.state::<Updates>();
    {
        let inner = state.inner.lock().unwrap();
        cancel_operation(&inner, &operation_id)?;
    }
    Ok(snapshot(&app))
}

#[tauri::command]
pub async fn update_install(
    app: tauri::AppHandle,
    selection_id: String,
    payload_id: String,
) -> Result<Status, &'static str> {
    let state = app.state::<Updates>();
    let _operation = state.operation.try_lock().map_err(|_| "busy")?;
    let hook = *state.shutdown.get().ok_or("unavailable")?;
    let reservation = tokio::time::timeout(
        Duration::from_secs(8),
        crate::companion::reserve_update(&app),
    )
    .await
    .ok()
    .flatten()
    .ok_or("busy")?;
    let (update, bytes) = {
        let mut inner = state.inner.lock().unwrap();
        claim_install(&mut inner, &selection_id, &payload_id)?
    };
    let hidden = app
        .get_webview_window("main")
        .is_none_or(|window| !window.is_visible().unwrap_or(false));
    emit(&app);
    // Keep recovery alive even if the initiating webview disappears.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let app = handle;
        #[cfg(windows)]
        let Ok(_watchdog) = crate::startup::watch_update(hidden) else {
            app.state::<Updates>()
                .inner
                .lock()
                .unwrap()
                .shutdown_started = false;
            finish(&app, Err(Failure::Failed));
            return;
        };
        let prepared = tokio::time::timeout(Duration::from_secs(20), hook(app.clone()));
        let result = prepare_then_install(async { prepared.await.map_err(|_| ())? }, || async {
            if !tokio::time::timeout(Duration::from_secs(8), reservation.still_idle(&app))
                .await
                .unwrap_or(false)
            {
                return Err(());
            }
            crate::transport::dispose(&app);
            app.state::<Updates>().inner.lock().unwrap().phase = Phase::Installing;
            emit(&app);
            let install = restore(&app, update.raw_json, hidden)
                .map_err(|_| ())?
                .ok_or(())?;
            tauri::async_runtime::spawn_blocking(move || install.install(bytes))
                .await
                .map_err(|_| ())?
                .map_err(|_| ())
        })
        .await;
        if result.is_err() {
            eprintln!("[update] install interrupted, reopening the app");
            #[cfg(not(windows))]
            app.request_restart();
        } else {
            finish(&app, Ok(Phase::Complete));
        }
    });
    Ok(snapshot(&app))
}

async fn prepare_then_install<P, I, F>(prepare: P, install: I) -> Result<(), ()>
where
    P: std::future::Future<Output = Result<(), ()>>,
    I: FnOnce() -> F,
    F: std::future::Future<Output = Result<(), ()>>,
{
    prepare.await?;
    install().await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_announced_desktop_installer_can_be_downloaded() {
        let url = "https://github.com/Rettend/civup/releases/download/desktop-v0.1.1/CivUp_0.1.1_x64-setup.exe";
        assert!(package_url("0.1.1", url));
        for other in [
            url.replace("github.com", "example.org"),
            url.replace("Rettend", "elsewhere"),
            url.replace("desktop-v0.1.1", "desktop-v0.1.0"),
            url.replace("CivUp_0.1.1", "CivUp_0.1.2"),
            format!("{url}?foo"),
            format!("{url}#foo"),
        ] {
            assert!(!package_url("0.1.1", &other));
        }
        assert!(!package_url("0.1.2", url));
        assert!(!package_url("../", &url.replace("0.1.1", "../")));
    }

    #[test]
    fn manual_check_failure_reaches_the_update_panel() {
        let mut inner = Inner::<()>::default();
        begin_check(&mut inner).unwrap();
        settle(&mut inner, Err(Failure::Failed));
        assert_eq!(inner.phase, Phase::Failed);
        assert!(background_allowed(&inner));
    }

    #[test]
    fn only_github_release_redirects_are_allowed() {
        for (url, ok) in [
            (
                "https://release-assets.githubusercontent.com/a?token=x",
                true,
            ),
            ("https://objects.githubusercontent.com/a", true),
            ("https://github.com.evil.example/a", false),
            ("http://github.com/a", false),
            ("https://github.com:1234/a", false),
            ("https://example.test/a", false),
        ] {
            assert_eq!(github_redirect(&tauri::Url::parse(url).unwrap()), ok);
        }
    }
    #[test]
    fn background_checks_cannot_replace_downloads_or_install() {
        let mut inner = Inner::<()>::default();
        assert!(background_allowed(&inner));
        for phase in [
            Phase::Available,
            Phase::Checking,
            Phase::Downloading,
            Phase::Ready,
            Phase::Preparing,
            Phase::Installing,
            Phase::InstallFailed,
        ] {
            inner.phase = phase;
            assert!(!background_allowed(&inner));
        }
    }
    #[test]
    fn only_https_without_credentials_is_trusted() {
        assert!(trusted_url("https://updates.example.test/latest.json"));
        for value in [
            "http://updates.example.test/",
            "file:///C:/update.exe",
            "https://user@updates.example.test/",
            "https://updates.example.test/#x",
        ] {
            assert!(!trusted_url(value));
        }
    }
    #[test]
    fn download_limits_reject_oversize_lengths_chunks_and_overflow() {
        assert!(within_limit(8, 2, None, 10));
        assert!(!within_limit(8, 3, None, 10));
        assert!(!within_limit(0, 0, Some(11), 10));
        assert!(!within_limit(usize::MAX, 1, None, usize::MAX));
    }
    #[tokio::test]
    async fn operations_are_exclusive_and_shutdown_is_not_assumed() {
        let state = Updates::default();
        assert!(state.shutdown.get().is_none());
        let held = state.operation.try_lock().unwrap();
        assert!(state.operation.try_lock().is_err());
        drop(held);
        assert!(state.operation.try_lock().is_ok());
    }
    #[tokio::test]
    async fn cancel_is_latched_before_await_and_next_operation_is_fresh() {
        let mut inner: Inner = Inner::default();
        let mut first = start(&mut inner, Phase::Checking).unwrap();
        inner.cancel.as_ref().unwrap().send(true).unwrap();
        first.changed().await.unwrap();
        assert!(*first.borrow());
        let next = start(&mut inner, Phase::Downloading).unwrap();
        assert!(!*next.borrow());
    }
    #[tokio::test]
    async fn delayed_second_cancel_cannot_cancel_the_next_download() {
        let mut inner = Inner::<&str>::default();
        let mut a = begin_check(&mut inner).unwrap();
        let operation_a = inner.operation_id.clone().unwrap();
        cancel_operation(&inner, &operation_a).unwrap();
        a.changed().await.unwrap();
        settle(&mut inner, Err(Failure::Cancelled));
        assert!(inner.operation_id.is_none());
        select(&mut inner, Some("release-b")).unwrap();
        let selection_b = inner.selection_id.clone().unwrap();
        let (_, mut b) = begin_download(&mut inner, &selection_b).unwrap();
        let operation_b = inner.operation_id.clone().unwrap();
        assert_ne!(operation_a, operation_b);
        inner.revision += 20; // Status reads/progress must not change these identities.
        assert_eq!(cancel_operation(&inner, &operation_a), Err("stale"));
        assert!(!b.has_changed().unwrap());
        assert!(!*b.borrow());
        assert_eq!(inner.phase, Phase::Downloading);
        assert_eq!(inner.operation_id.as_deref(), Some(operation_b.as_str()));
        cancel_operation(&inner, &operation_b).unwrap();
        b.changed().await.unwrap();
        assert!(*b.borrow());
    }
    #[tokio::test]
    async fn delayed_install_cannot_consume_a_replacement_payload_or_start_shutdown() {
        let mut inner = Inner::<&str>::default();
        select(&mut inner, Some("release-a")).unwrap();
        let selection_a = inner.selection_id.clone().unwrap();
        store_payload(&mut inner, vec![1]).unwrap();
        let payload_a = inner.payload_id.clone().unwrap();
        settle(&mut inner, Ok(Phase::Ready));
        begin_check(&mut inner).unwrap();
        assert!(inner.selection_id.is_none());
        assert!(inner.payload_id.is_none());
        assert!(inner.bytes.is_none());
        select(&mut inner, Some("release-b")).unwrap();
        let selection_b = inner.selection_id.clone().unwrap();
        begin_download(&mut inner, &selection_b).unwrap();
        store_payload(&mut inner, vec![2, 3]).unwrap();
        let payload_b = inner.payload_id.clone().unwrap();
        settle(&mut inner, Ok(Phase::Ready));
        let hook_started = std::sync::atomic::AtomicBool::new(false);
        if claim_install(&mut inner, &selection_a, &payload_a).is_ok() {
            hook_started.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        assert!(!hook_started.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(inner.bytes.as_deref(), Some([2, 3].as_slice()));
        assert_eq!(inner.selected, Some("release-b"));
        assert_eq!(inner.payload_id.as_deref(), Some(payload_b.as_str()));
        assert_eq!(inner.phase, Phase::Ready);
        assert!(!inner.shutdown_started);
        // Even the correct selection cannot authorize an older verified payload.
        assert_eq!(
            claim_install(&mut inner, &selection_b, &payload_a),
            Err("stale")
        );
        assert_eq!(inner.bytes.as_deref(), Some([2, 3].as_slice()));
        assert!(!inner.shutdown_started);
        inner.revision += 20;
        assert_eq!(
            claim_install(&mut inner, &selection_b, &payload_b),
            Ok(("release-b", vec![2, 3]))
        );
        assert!(inner.payload_id.is_none());
        assert!(inner.selection_id.is_none());
        assert!(inner.shutdown_started);
    }
    #[test]
    fn delayed_download_after_recheck_cannot_replace_new_ready_bytes() {
        let mut inner = Inner::<&str>::default();
        select(&mut inner, Some("release-a")).unwrap();
        let selection_a = inner.selection_id.clone().unwrap();
        begin_check(&mut inner).unwrap();
        // A recheck of even the same version creates a new selection identity.
        select(&mut inner, Some("release-a")).unwrap();
        let selection_b = inner.selection_id.clone().unwrap();
        assert_ne!(selection_a, selection_b);
        begin_download(&mut inner, &selection_b).unwrap();
        store_payload(&mut inner, vec![4, 5]).unwrap();
        let payload_b = inner.payload_id.clone().unwrap();
        settle(&mut inner, Ok(Phase::Ready));
        assert!(matches!(
            begin_download(&mut inner, &selection_a),
            Err("stale")
        ));
        assert_eq!(inner.phase, Phase::Ready);
        assert_eq!(inner.bytes.as_deref(), Some([4, 5].as_slice()));
        assert_eq!(inner.payload_id.as_deref(), Some(payload_b.as_str()));
        assert!(inner.operation_id.is_none());
        // A new download of the still-selected release invalidates its old payload.
        begin_download(&mut inner, &selection_b).unwrap();
        assert!(inner.payload_id.is_none());
        assert!(inner.bytes.is_none());
        store_payload(&mut inner, vec![6]).unwrap();
        assert_ne!(inner.payload_id.as_deref(), Some(payload_b.as_str()));
        settle(&mut inner, Ok(Phase::Ready));
        assert_eq!(
            claim_install(&mut inner, &selection_b, &payload_b),
            Err("stale")
        );
        assert_eq!(inner.bytes.as_deref(), Some([6].as_slice()));
        assert_eq!(inner.phase, Phase::Ready);
        assert!(!inner.shutdown_started);
    }
    #[tokio::test]
    async fn installation_cannot_overtake_or_bypass_failed_shutdown() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        let prepared = Arc::new(AtomicBool::new(false));
        let prepare_flag = prepared.clone();
        let (send, receive) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            prepare_then_install(
                async {
                    receive.await.map_err(|_| ())?;
                    prepare_flag.store(true, Ordering::SeqCst);
                    Ok(())
                },
                || async {
                    assert!(prepared.load(Ordering::SeqCst));
                    Ok(())
                },
            )
            .await
        });
        tokio::task::yield_now().await;
        assert!(!task.is_finished());
        send.send(()).unwrap();
        assert_eq!(task.await.unwrap(), Ok(()));
        let installed = AtomicBool::new(false);
        assert_eq!(
            prepare_then_install(async { Err(()) }, || async {
                installed.store(true, Ordering::SeqCst);
                Ok(())
            })
            .await,
            Err(())
        );
        assert!(!installed.load(Ordering::SeqCst));
    }
}
