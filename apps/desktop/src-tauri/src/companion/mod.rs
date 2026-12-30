mod actor;
#[path = "../ai/mod.rs"]
pub(crate) mod ai;
pub(crate) mod analysis;
pub(crate) mod archive;
pub(crate) mod automatic_recording;
mod automatic_report;
mod automatic_request;
mod cadence;
mod capture_options;
mod civ_logs;
mod components;
mod details;
mod evidence;
mod game;
pub(crate) mod games;
mod http;
#[cfg(windows)]
pub(crate) mod import;
mod intent;
mod lifecycle;
mod live_pace;
pub use live_pace::SharedMatch;
mod lobby_watch;
mod match_end;
mod mod_check;
mod model;
mod receipt_store;
mod save_header;
mod save_upkeep;
mod upload;

use actor::Actor;
use civup_components::{ComponentManager, Config as ComponentConfig};
use model::{Failure, Result};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::{Emitter, Manager};
use tokio::sync::oneshot;

type ExportSlot = Arc<Mutex<Option<(String, Arc<AtomicBool>)>>>;
pub struct Companion {
    actor: Actor,
    components: ComponentManager,
    component_busy: Arc<AtomicBool>,
    lifecycle: Arc<lifecycle::Lifecycle>,
    upload_busy: Arc<AtomicBool>,
    analysis_busy: Arc<AtomicBool>,
    player_analysis: Arc<AtomicBool>,
    analysis_turn: Arc<tokio::sync::Mutex<()>>,
    /// Picked files are being analysed.
    adding: Arc<AtomicBool>,
    recording_dialog_busy: Arc<AtomicBool>,
    association_busy: Arc<AtomicBool>,
    game_busy: Arc<AtomicBool>,
    lobby_hints: AtomicU64,
    lobby_wake: tokio::sync::Notify,
    report_busy: Arc<AtomicBool>,
    export_active: ExportSlot,
    upload_cancel: Mutex<Option<ActiveUpload>>,
    upload_progress: Arc<Mutex<upload::Progress>>,
    sharing: details::Sharing,
    uploads: PathBuf,
    manual_uploads: PathBuf,
}
struct ActiveUpload {
    id: String,
    expected: u64,
    cancel: oneshot::Sender<()>,
}
pub(crate) fn civ_closed() -> bool {
    capture_options::running() == Some(false)
}

fn update_allowed(
    civ_closed: bool,
    idle_session: bool,
    idle_voice: bool,
    idle_saves: bool,
) -> bool {
    civ_closed && idle_session && idle_voice && idle_saves
}

async fn session_idle(app: &tauri::AppHandle, signed: bool) -> Option<bool> {
    if !signed {
        return Some(true);
    }
    let lease = http::Lease::capture(app).ok()?;
    let (_, player) = upload::identity(&lease).await.ok()?;
    let response = lease
        .send_raw(
            reqwest::Method::GET,
            &format!("/api/match/user/{player}"),
            None,
            None,
        )
        .await
        .ok()?;
    // The match route also covers drafts and swaps. A missing route is not an idle answer.
    Some(no_live_match(response.status, &response.body))
}

fn no_live_match(status: u16, body: &Value) -> bool {
    status == 404 && body["error"] == "No active match for this user"
}

#[test]
fn drafts_matches_and_inconclusive_replies_block_installation() {
    assert!(no_live_match(
        404,
        &json!({"error":"No active match for this user"})
    ));
    for phase in ["draft", "swap", "active"] {
        assert!(!no_live_match(
            200,
            &json!({"matchId":"synthetic","phase":phase})
        ));
    }
    assert!(!no_live_match(404, &Value::Null));
    assert!(!no_live_match(503, &Value::Null));
}

pub(crate) use lifecycle::Admission;
#[cfg(test)]
pub(crate) fn test_admission() -> Admission {
    Arc::new(lifecycle::Lifecycle::default()).enter().unwrap()
}
pub(crate) fn admit(app: &tauri::AppHandle) -> Option<Admission> {
    app.try_state::<Companion>()?.lifecycle.enter().ok()
}

pub(crate) struct UpdateReservation {
    _work: lifecycle::Reservation,
    _recorder: std::sync::mpsc::Sender<()>,
    revision: u64,
    signed: bool,
}
impl UpdateReservation {
    pub(crate) async fn still_idle(&self, app: &tauri::AppHandle) -> bool {
        let account = app.state::<crate::account::AccountState>();
        civ_closed()
            && account.is_revision(self.revision)
            && session_idle(app, self.signed).await == Some(true)
            && account.is_revision(self.revision)
            && civ_closed()
    }
}
pub(crate) async fn reserve_update(app: &tauri::AppHandle) -> Option<UpdateReservation> {
    let state = app.state::<Companion>();
    let work = state.lifecycle.reserve()?;
    if !civ_closed() {
        return None;
    }
    let account = app.state::<crate::account::AccountState>();
    let (session, revision, _) = account.snapshot().ok()?;
    let signed = session.is_some();
    drop(session);
    let quiet = crate::discord::idle_for_update(app).await;
    if !quiet {
        return None;
    }
    let recorder = state.actor.pause_if_idle().await?;
    let reservation = UpdateReservation {
        _work: work,
        _recorder: recorder,
        revision,
        signed,
    };
    let busy = [
        &state.component_busy,
        &state.upload_busy,
        &state.analysis_busy,
        &state.player_analysis,
        &state.adding,
        &state.recording_dialog_busy,
        &state.association_busy,
        &state.game_busy,
        &state.report_busy,
    ]
    .iter()
    .any(|flag| flag.load(Ordering::Acquire))
        || state
            .export_active
            .lock()
            .map_or(true, |slot| slot.is_some());
    update_allowed(
        civ_closed(),
        reservation.still_idle(app).await,
        quiet,
        !busy,
    )
    .then_some(reservation)
}

#[test]
fn updates_require_closed_civ_no_session_no_call_and_idle_saves() {
    assert!(update_allowed(true, true, true, true));
    assert!(!update_allowed(false, true, true, true));
    assert!(!update_allowed(true, false, true, true));
    assert!(!update_allowed(true, true, false, true));
    assert!(!update_allowed(true, true, true, false));
}

impl Companion {
    pub fn new(app: &tauri::AppHandle) -> Result<Self> {
        let root = app
            .path()
            .app_local_data_dir()
            .map_err(|e| Failure::diagnostic("storage_failed", e))?;
        let config = app
            .path()
            .app_config_dir()
            .map_err(|e| Failure::diagnostic("storage_failed", e))?;
        let saved = model::load::<model::Preferences>(&config.join("recording.json"), 32 * 1024);
        let mut component_config = ComponentConfig::new(root.join("components"));
        component_config.game_dir = saved.and_then(|v| v.game_folder);
        let components = ComponentManager::new(component_config)
            .map_err(|e| Failure::diagnostic("component_internal", e))?;
        let actor = Actor::start(
            root.join("recordings"),
            config.join("recording.json"),
            Some(app.clone()),
        )?;
        let server = crate::account::server_dir(&root, &crate::account::server_key());
        Ok(Self {
            actor,
            components,
            component_busy: Arc::new(AtomicBool::new(false)),
            lifecycle: Arc::new(lifecycle::Lifecycle::default()),
            upload_busy: Arc::new(AtomicBool::new(false)),
            analysis_busy: Arc::new(AtomicBool::new(false)),
            player_analysis: Arc::default(),
            analysis_turn: Arc::default(),
            adding: Arc::new(AtomicBool::new(false)),
            recording_dialog_busy: Arc::new(AtomicBool::new(false)),
            association_busy: Arc::new(AtomicBool::new(false)),
            game_busy: Arc::new(AtomicBool::new(false)),
            lobby_hints: AtomicU64::new(0),
            lobby_wake: tokio::sync::Notify::new(),
            report_busy: Arc::new(AtomicBool::new(false)),
            export_active: Arc::new(Mutex::new(None)),
            upload_cancel: Mutex::new(None),
            upload_progress: Arc::new(Mutex::new(upload::Progress::default())),
            sharing: details::Sharing::default(),
            uploads: server.join("recording-upload"),
            manual_uploads: server.join("manual-game-upload"),
        })
    }
    pub fn busy(&self) -> bool {
        self.component_busy.load(Ordering::Acquire)
    }
    async fn remember_game(&self, value: &Value) -> Result<()> {
        let Some(path) = value["installation"]["gameDir"].as_str().map(PathBuf::from) else {
            return Ok(());
        };
        self.actor
            .call(move |r| {
                if r.preferences.game_folder.as_ref() == Some(&path) {
                    return Ok(());
                }
                r.preferences.game_folder = Some(path);
                r.save_preferences()?;
                r.connect_game();
                Ok(())
            })
            .await
    }
    pub fn cancel_upload(&self) {
        self.actor.invalidate();
        if let Ok(mut cancel) = self.upload_cancel.lock() {
            if let Some(cancel) = cancel.take() {
                let _ = cancel.cancel.send(());
            }
        }
    }
    pub fn request_stop(&self) {
        let _ = self.lifecycle.close();
        self.cancel_upload();
        self.actor.shutdown();
    }
}

#[tauri::command]
pub async fn companion_state(app: tauri::AppHandle) -> Result<Value> {
    let state = app.state::<Companion>();
    let mut snapshot = state.actor.call(|r| r.snapshot()).await?;
    let manual_root = state.manual_uploads.clone();
    let canonical_root = state.uploads.clone();
    let (upload_bytes, truncated, manual_pending, canonical_pending) =
        tauri::async_runtime::spawn_blocking(move || {
            let (canonical_bytes, canonical_incomplete, canonical_pending) =
                upload::storage_summary(&canonical_root);
            let (manual_bytes, manual_incomplete, manual_pending) =
                upload::storage_summary(&manual_root);
            let bytes = canonical_bytes.saturating_add(manual_bytes);
            let incomplete = canonical_incomplete || manual_incomplete;
            (bytes, incomplete, manual_pending, canonical_pending)
        })
        .await
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    snapshot["status"]["upload_storage_bytes"] = json!(upload_bytes);
    snapshot["status"]["storage_truncated"] = json!(truncated);
    snapshot["upload"] = serde_json::to_value(
        state
            .upload_progress
            .lock()
            .map_err(|_| Failure::new("upload_interrupted"))?
            .clone(),
    )
    .map_err(|e| Failure::diagnostic("upload_interrupted", e))?;
    snapshot["componentBusy"] = json!(state.busy());
    snapshot["adding"] = json!(state.adding.load(Ordering::Acquire));
    snapshot["manualUploadPending"] = json!(manual_pending);
    let available = state.sharing.enabled() && !state.upload_busy.load(Ordering::Acquire);
    if !available {
        snapshot["status"]["pending_uploads"] = json!(0);
    }
    snapshot["canonicalUploadPending"] = json!(available && canonical_pending);
    snapshot["exportId"] = json!(state
        .export_active
        .lock()
        .ok()
        .and_then(|v| v.as_ref().map(|(id, _)| id.clone())));
    Ok(snapshot)
}
/// The local player's own pace rows. Other players' rows are never sent.
#[tauri::command]
pub async fn live_pace(app: tauri::AppHandle) -> Result<Option<live_pace::LivePace>> {
    app.state::<Companion>()
        .actor
        .call(|r| Ok(r.live_pace()))
        .await
}

/// Kept for this run of the app and shown with the live pace while it fits.
#[tauri::command]
pub fn companion_set_pace_match(app: tauri::AppHandle, pace_match: Option<live_pace::PaceMatch>) {
    if let Ok(mut shared) = app.state::<live_pace::SharedMatch>().0.lock() {
        *shared = pace_match;
    }
}

/// A small window that stays above Civ, which runs borderless.
#[tauri::command]
pub async fn pace_overlay(app: tauri::AppHandle) -> Result<()> {
    crate::overlay::open(&app).map_err(|e| Failure::diagnostic("window_failed", e))
}
pub fn show_overlay(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = pace_overlay(app).await {
            eprintln!("[overlay] {}", error.code);
        }
    });
}
#[tauri::command]
pub async fn pace_overlay_auto(app: tauri::AppHandle, enabled: bool) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    state.actor.call(move |r| r.enable_overlay(enabled)).await
}

#[tauri::command]
pub async fn companion_enable_capture(app: tauri::AppHandle) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    state
        .actor
        .call(|r| {
            let result = capture_options::enable();
            r.refresh_capture();
            result
        })
        .await
}
/// Read-only: the game's mod list and capture options. Nothing is changed.
#[tauri::command]
pub async fn companion_mod_check(app: tauri::AppHandle) -> Result<Value> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    tauri::async_runtime::spawn_blocking(|| {
        json!({"mods": mod_check::installed_mods(), "captureOptions": capture_options::status(capture_options::running())})
    })
    .await
    .map_err(|e| Failure::diagnostic("storage_failed", e))
}
#[tauri::command]
pub async fn companion_preferences(
    app: tauri::AppHandle,
    record: bool,
    auto_upload: bool,
    retention_days: u16,
) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    state.cancel_upload();
    state
        .actor
        .call(move |r| r.preferences(record, auto_upload, retention_days, None))
        .await
}
#[tauri::command]
pub async fn companion_choose_source(app: tauri::AppHandle) -> Result<bool> {
    let state = app.state::<Companion>();
    let _dialog = components::Busy::admitted(&state.recording_dialog_busy, &state.lifecycle)
        .map_err(|_| Failure::new("recorder_busy"))?;
    let folder = rfd::AsyncFileDialog::new()
        .set_title(crate::locale::text(
            &crate::locale::current(&app),
            "folder",
            "",
        ))
        .pick_folder()
        .await;
    let Some(folder) = folder else {
        return Ok(false);
    };
    let folder = folder
        .path()
        .canonicalize()
        .map_err(|e| Failure::diagnostic("invalid_folder", e))?;
    let state = app.state::<Companion>();
    state.cancel_upload();
    state
        .actor
        .call(move |r| {
            r.preferences(
                r.preferences.record,
                r.preferences.auto_upload,
                r.preferences.retention_days,
                Some(folder),
            )
        })
        .await?;
    Ok(true)
}
#[tauri::command]
pub async fn companion_forget_source(app: tauri::AppHandle, index: usize) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    state.cancel_upload();
    state.actor.call(move |r| r.forget_source(index)).await
}
#[tauri::command]
pub async fn companion_export(app: tauri::AppHandle, artifact: String) -> Result<bool> {
    if artifact.len() != 64 {
        return Err(Failure::new("recording_missing"));
    }
    let state = app.state::<Companion>();
    let _dialog = components::Busy::admitted(&state.recording_dialog_busy, &state.lifecycle)
        .map_err(|_| Failure::new("recorder_busy"))?;
    let id = intent::opaque_id()?;
    let cancelled = Arc::new(AtomicBool::new(false));
    *state
        .export_active
        .lock()
        .map_err(|_| Failure::new("recorder_busy"))? = Some((id.clone(), cancelled.clone()));
    let _active = ExportActive {
        active: state.export_active.clone(),
        id,
    };
    // Held while the picker is open too, so retention leaves the chosen save.
    let lease = state
        .actor
        .call(move |r| Ok(r.store()?.open_export(&artifact)?))
        .await?;
    let _ = app.emit("companion-changed", json!({}));
    let destination = rfd::AsyncFileDialog::new()
        .add_filter("Civilization VI", &["Civ6Save"])
        .set_file_name("recording.Civ6Save")
        .save_file()
        .await;
    let Some(destination) = destination else {
        return Ok(false);
    };
    let path = destination.path().to_path_buf();
    let admission = _dialog.clone();
    let lifecycle = state.lifecycle.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _admission = admission;
        lease
            .copy_to(&path, |_| {
                cancelled.load(Ordering::Acquire) || lifecycle.closed()
            })
            .map_err(Failure::from)
    })
    .await
    .map_err(|e| Failure::diagnostic("recording_failed", e))??;
    Ok(true)
}
struct ExportActive {
    active: ExportSlot,
    id: String,
}
#[tauri::command]
pub async fn companion_remove_history(
    app: tauri::AppHandle,
    id: String,
    intent: String,
) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    let lease = http::Lease::capture(&app)?;
    state
        .actor
        .call(move |r| r.history_game(&intent, lease.revision)?.remove_history(&id))
        .await
}
#[tauri::command]
pub async fn companion_discard_history(
    app: tauri::AppHandle,
    id: String,
    intent: String,
) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    let lease = http::Lease::capture(&app)?;
    state
        .actor
        .call(move |r| {
            r.history_game(&intent, lease.revision)?
                .discard_history(&id)
        })
        .await
}
#[tauri::command]
pub async fn companion_export_history(
    app: tauri::AppHandle,
    id: String,
    intent: String,
) -> Result<bool> {
    let state = app.state::<Companion>();
    let admission = components::Busy::admitted(&state.recording_dialog_busy, &state.lifecycle)
        .map_err(|_| Failure::new("recorder_busy"))?;
    let lease = http::Lease::capture(&app)?;
    let generation = lease.revision;
    let token = intent.clone();
    state
        .actor
        .call(move |r| r.history_game(&token, generation).map(|_| ()))
        .await?;
    let export_id = intent::opaque_id()?;
    let cancelled = Arc::new(AtomicBool::new(false));
    *state
        .export_active
        .lock()
        .map_err(|_| Failure::new("recorder_busy"))? = Some((export_id.clone(), cancelled.clone()));
    let _active = ExportActive {
        active: state.export_active.clone(),
        id: export_id,
    };
    let _ = app.emit("companion-changed", json!({}));
    let Some(destination) = rfd::AsyncFileDialog::new()
        .add_filter("JSON", &["json"])
        .set_file_name("game-records.json")
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let source = state
        .actor
        .call(move |r| r.history_game(&intent, generation)?.export_history(&id))
        .await?;
    let path = destination.path().to_path_buf();
    let lifecycle = state.lifecycle.clone();
    let account_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _admission = admission;
        source.copy_to(&path, || {
            cancelled.load(Ordering::Acquire)
                || lifecycle.closed()
                || !account_app
                    .state::<crate::account::AccountState>()
                    .is_revision(generation)
        })
    })
    .await
    .map_err(|e| Failure::diagnostic("storage_failed", e))??;
    Ok(true)
}
impl Drop for ExportActive {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active.lock() {
            if active.as_ref().is_some_and(|(id, _)| id == &self.id) {
                *active = None;
            }
        }
    }
}
#[tauri::command]
pub fn companion_cancel_export(state: tauri::State<'_, Companion>, id: String) {
    if let Ok(active) = state.export_active.lock() {
        if let Some((current, cancelled)) = &*active {
            if current == &id {
                cancelled.store(true, Ordering::Release);
            }
        }
    }
}

#[tauri::command]
pub async fn companion_visible_session(
    app: tauri::AppHandle,
    session: Option<String>,
    view: String,
) -> Result<()> {
    if session.as_deref().is_some_and(|s| !model::valid_id(s)) || !model::valid_id(&view) {
        return Err(Failure::new("association_changed"));
    }
    app.state::<Companion>()
        .actor
        .call(move |r| r.visible_session(session, view))
        .await
}
#[tauri::command]
pub async fn companion_prepare_approval(
    app: tauri::AppHandle,
    session: String,
    view: String,
    intent: String,
    selection: Option<String>,
) -> Result<String> {
    let lease = http::Lease::capture(&app)?;
    let generation = lease.revision;
    app.state::<Companion>()
        .actor
        .call(move |r| {
            lease.current()?;
            r.prepare_approval(&session, &view, &intent, selection.as_deref(), generation)
        })
        .await
}
#[tauri::command]
pub async fn companion_approve_association(
    app: tauri::AppHandle,
    session: String,
    view: String,
    operation: String,
    attempt: String,
    revision: u64,
) -> Result<()> {
    let lease = http::Lease::capture(&app)?;
    let state = app.state::<Companion>();
    let _busy = components::Busy::admitted(&state.association_busy, &state.lifecycle)?;
    let actor = state.actor.clone();
    let generation = lease.revision;
    let (s, v, op) = (session.clone(), view.clone(), operation.clone());
    actor
        .call(move |r| r.approval_authority(&op, &s, &v, generation))
        .await?;
    let context = lease.context(&session).await?;
    lease.current()?;
    actor
        .call(move |r| {
            lease.current()?;
            let epoch = r.approval_authority(&operation, &session, &view, generation)?;
            if context.session_id != session
                || context.attempt_id.as_deref() != Some(attempt.as_str())
                || context.revision != Some(revision)
            {
                return Err(Failure::new("association_changed"));
            }
            r.associate(context, generation, epoch)
        })
        .await
}
// This is deliberately synchronous: credential/operation reservations exist before any async poll.
#[tauri::command]
pub fn companion_associate(app: tauri::AppHandle, session: String, intent: String) -> Result<()> {
    if !model::valid_id(&session) {
        return Err(Failure::new("association_required"));
    }
    let lease = http::Lease::capture(&app)?;
    let state = app.state::<Companion>();
    let busy = components::Busy::admitted(&state.association_busy, &state.lifecycle)
        .map_err(|_| Failure::new("recorder_busy"))?;
    let actor = state.actor.clone();
    tauri::async_runtime::spawn(async move {
        let _busy = busy;
        let work = async {
            let generation = lease.revision;
            let epoch = actor
                .call(move |r| r.begin_association(&intent, generation))
                .await?;
            if let Ok(mut upload) = app.state::<Companion>().upload_cancel.lock() {
                if upload
                    .as_ref()
                    .is_some_and(|upload| upload.expected < epoch)
                {
                    if let Some(upload) = upload.take() {
                        let _ = upload.cancel.send(());
                    }
                }
            }
            let context = lease.context(&session).await?;
            lease.current()?;
            let revision = lease.revision;
            actor
                .call(move |r| {
                    if r.epoch.load(Ordering::Acquire) != epoch {
                        return Err(Failure::new("association_changed"));
                    }
                    r.associate(context, revision, epoch)
                })
                .await
        }
        .await;
        let _ = app.emit("companion-changed", json!({"error":work.err()}));
    });
    Ok(())
}
#[tauri::command]
pub fn companion_upload(app: tauri::AppHandle) -> Result<()> {
    if !app.state::<Companion>().sharing.enabled() {
        return Ok(());
    }
    launch_upload(app, UploadMode::Canonical)
}
#[tauri::command]
pub fn companion_resume_finished_game(app: tauri::AppHandle) -> Result<()> {
    launch_upload(app, UploadMode::ManualResume)
}
enum UploadMode {
    Canonical,
    ManualResume,
    Recovery {
        id: String,
        action: upload::RecoveryAction,
    },
}
#[tauri::command]
pub fn companion_recover_upload(
    app: tauri::AppHandle,
    id: String,
    action: upload::RecoveryAction,
) -> Result<()> {
    if id.starts_with("0-")
        && matches!(action, upload::RecoveryAction::Resume)
        && !app.state::<Companion>().sharing.enabled()
    {
        return Ok(());
    }
    launch_upload(app, UploadMode::Recovery { id, action })
}
#[tauri::command]
pub async fn companion_upload_recovery(app: tauri::AppHandle) -> Result<Value> {
    let state = app.state::<Companion>();
    let _busy = components::Busy::admitted(&state.upload_busy, &state.lifecycle)?;
    let lease = http::Lease::capture(&app)?;
    upload::recovery_items(
        &lease,
        &[state.uploads.clone(), state.manual_uploads.clone()],
        state.sharing.enabled(),
    )
    .await
}
fn launch_upload(app: tauri::AppHandle, mode: UploadMode) -> Result<()> {
    let lease = http::Lease::capture(&app)?;
    let state = app.state::<Companion>();
    let busy = components::Busy::admitted(&state.upload_busy, &state.lifecycle)
        .map_err(|_| Failure::new("upload_busy"))?;
    let actor = state.actor.clone();
    let root = if matches!(mode, UploadMode::Canonical)
        || matches!(&mode,UploadMode::Recovery{id,..} if id.starts_with("0-"))
    {
        state.uploads.clone()
    } else {
        state.manual_uploads.clone()
    };
    let canonical = root == state.uploads;
    let progress = state.upload_progress.clone();
    let roots = [state.uploads.clone(), state.manual_uploads.clone()];
    let cancelled_root = root.clone();
    let expected = actor.epoch.load(Ordering::Acquire);
    let (cancel, cancelled) = oneshot::channel();
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|e| Failure::diagnostic("upload_interrupted", e))?;
    let id = random
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    *state
        .upload_cancel
        .lock()
        .map_err(|_| Failure::new("upload_busy"))? = Some(ActiveUpload {
        id: id.clone(),
        expected,
        cancel,
    });
    if let Ok(mut p) = progress.lock() {
        *p = upload::Progress {
            state: "preparing".into(),
            operation_id: Some(id),
            ..upload::Progress::default()
        };
    }
    tauri::async_runtime::spawn(async move {
        let _busy = busy.clone();
        let mut credentials_changed = lease.changed();
        let cancellation_epoch = actor.epoch.clone();
        let task = async {
            lease.current()?;
            match mode {
                UploadMode::ManualResume => {
                    return upload::manual_resume(
                        actor,
                        lease,
                        root,
                        expected,
                        progress.clone(),
                        Some(busy),
                    )
                    .await
                }
                UploadMode::Recovery { id, action } => {
                    return upload::recover(
                        actor,
                        lease,
                        roots,
                        (id, action),
                        expected,
                        progress.clone(),
                        Some(busy),
                    )
                    .await
                }
                UploadMode::Canonical => {}
            }
            let session = actor
                .call(|r| {
                    r.context
                        .as_ref()
                        .map(|(c, _)| c.session_id.clone())
                        .ok_or_else(|| Failure::new("association_required"))
                })
                .await?;
            if let Ok(mut p) = progress.lock() {
                p.session_id = Some(session.clone());
            }
            upload::run(
                actor,
                lease,
                session,
                root,
                expected,
                progress.clone(),
                Some(busy),
            )
            .await
        };
        let result = tokio::select! { biased;
            _ = cancelled => Err(Failure::new("upload_cancelled")),
            _ = credentials_changed.changed() => {
                let _=cancellation_epoch.compare_exchange(expected,expected.saturating_add(1),Ordering::AcqRel,Ordering::Acquire);
                Err(Failure::new("account_changed"))
            },
            result = task => result
        };
        if result.as_ref().is_err_and(|e| e.code == "upload_cancelled") {
            let receipt = progress.lock().ok().and_then(|p| p.receipt_id.clone());
            if let Some(id) = receipt {
                if let Err(error) = upload::pause_receipt(&cancelled_root, &id) {
                    eprintln!("[companion:pause] {error:?}");
                }
            }
        }
        if canonical
            && (result.as_ref().is_err_and(|e| e.code == "details_disabled")
                || (result.is_ok()
                    && progress
                        .lock()
                        .is_ok_and(|p| matches!(p.state.as_str(), "preparing" | "uploading"))))
        {
            if let Ok(mut p) = progress.lock() {
                *p = upload::Progress::default();
            }
            app.state::<Companion>().actor.notify();
            return;
        }
        if let Ok(mut p) = progress.lock() {
            p.state = if result.is_ok()
                && matches!(p.state.as_str(), "stopped" | "preserved" | "removed")
            {
                p.state.as_str()
            } else if result.is_ok() {
                "completed"
            } else {
                "interrupted"
            }
            .into();
            p.code = result.as_ref().err().map(|e| e.code.clone());
        }
        let _ = app.emit("companion-changed", json!({"error":result.err()}));
    });
    Ok(())
}
#[tauri::command]
pub fn companion_cancel_upload(state: tauri::State<'_, Companion>, id: String) {
    cancel_operation(&state.upload_cancel, &state.actor.epoch, &id);
}
fn cancel_operation(
    active: &Mutex<Option<ActiveUpload>>,
    epoch: &std::sync::atomic::AtomicU64,
    id: &str,
) {
    if let Ok(mut active) = active.lock() {
        if active
            .as_ref()
            .is_some_and(|a| a.id == id && !a.cancel.is_closed())
        {
            if let Some(active) = active.take() {
                let _ = epoch.compare_exchange(
                    active.expected,
                    active.expected.saturating_add(1),
                    Ordering::AcqRel,
                    Ordering::Acquire,
                );
                let _ = active.cancel.send(());
            }
        }
    }
}

#[cfg(test)]
mod cancellation_tests {
    use super::*;
    #[test]
    fn delayed_cancellation_never_targets_a_new_operation_or_account_generation() {
        let epoch = AtomicU64::new(7);
        let (cancel, mut cancelled) = oneshot::channel();
        let active = Mutex::new(Some(ActiveUpload {
            id: "new".into(),
            expected: 7,
            cancel,
        }));
        cancel_operation(&active, &epoch, "old");
        assert_eq!(epoch.load(Ordering::Acquire), 7);
        assert!(cancelled.try_recv().is_err());
        assert!(active.lock().unwrap().is_some());
        cancel_operation(&active, &epoch, "new");
        assert_eq!(epoch.load(Ordering::Acquire), 8);
        assert_eq!(cancelled.try_recv(), Ok(()));
        let (cancel, mut cancelled) = oneshot::channel();
        *active.lock().unwrap() = Some(ActiveUpload {
            id: "another".into(),
            expected: 8,
            cancel,
        });
        epoch.store(11, Ordering::Release);
        cancel_operation(&active, &epoch, "another");
        assert_eq!(epoch.load(Ordering::Acquire), 11);
        assert_eq!(cancelled.try_recv(), Ok(()));
    }
}

fn bge_allowed(enabled: bool, closed: bool, local_match: bool, server_idle: Option<bool>) -> bool {
    enabled && closed && !local_match && server_idle == Some(true)
}

async fn bge_idle(app: &tauri::AppHandle, automatic: bool, revision: u64) -> bool {
    let state = app.state::<Companion>();
    let account = app.state::<crate::account::AccountState>();
    if !account.is_revision(revision) || !civ_closed() {
        return false;
    }
    let idle = session_idle(app, true).await;
    let Ok((enabled, playing)) = state
        .actor
        .call(move |r| {
            Ok((
                !automatic || r.preferences.bge_auto,
                r.list.live.is_some() || r.list.playing.is_some(),
            ))
        })
        .await
    else {
        return false;
    };
    !state.lifecycle.closed()
        && account.is_revision(revision)
        && bge_allowed(enabled, civ_closed(), playing, idle)
}

#[test]
fn bge_requires_closed_civ_and_positive_idle_confirmation_even_after_a_crash() {
    assert!(bge_allowed(true, true, false, Some(true)));
    assert!(!bge_allowed(false, true, false, Some(true)));
    assert!(!bge_allowed(true, false, false, Some(true)));
    assert!(!bge_allowed(true, true, true, Some(true)));
    assert!(!bge_allowed(true, true, false, Some(false)));
    assert!(!bge_allowed(true, true, false, None));
}

#[tauri::command]
pub async fn companion_bge_auto(app: tauri::AppHandle, enabled: bool) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    state
        .actor
        .call(move |r| {
            let before = r.preferences.bge_auto;
            r.preferences.bge_auto = enabled;
            if let Err(error) = r.save_preferences() {
                r.preferences.bge_auto = before;
                return Err(error);
            }
            Ok(())
        })
        .await
}

#[tauri::command]
pub async fn companion_component(
    app: tauri::AppHandle,
    action: components::Action,
) -> Result<Value> {
    let state = app.state::<Companion>();
    let busy = components::Busy::wait(&state.component_busy, &state.lifecycle).await?;
    let _operation = busy.clone();
    let automatic = matches!(action, components::Action::Automatic);
    if automatic
        && (!civ_closed()
            || !state
                .actor
                .call(|r| {
                    Ok(r.preferences.bge_auto && r.list.live.is_none() && r.list.playing.is_none())
                })
                .await?)
    {
        return Ok(Value::Null);
    }
    let revision = if matches!(
        action,
        components::Action::Automatic
            | components::Action::Update { .. }
            | components::Action::Replace { .. }
    ) {
        Some(http::Lease::capture(&app)?.revision)
    } else {
        None
    };
    let manager = state.components.clone();
    let handle = app.clone();
    let value = tauri::async_runtime::spawn_blocking(move || {
        let _busy = busy;
        components::perform(&manager, action, || {
            revision.is_some_and(|revision| {
                tauri::async_runtime::block_on(bge_idle(&handle, automatic, revision))
            })
        })
    })
    .await
    .map_err(|e| Failure::diagnostic("component_internal", e))??;
    state.remember_game(&value).await?;
    Ok(value)
}
/// Finds the game at startup so the player never has to look for the folder.
pub fn find_game(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = companion_component(app, components::Action::Inspect).await {
            eprintln!("[companion:component] startup {error:?}");
        }
    });
}
#[tauri::command]
pub async fn companion_choose_game(app: tauri::AppHandle) -> Result<Option<Value>> {
    let state = app.state::<Companion>();
    let dialog = components::Busy::admitted(&state.recording_dialog_busy, &state.lifecycle)
        .map_err(|_| Failure::new("recorder_busy"))?;
    let folder = rfd::AsyncFileDialog::new().pick_folder().await;
    let Some(folder) = folder else {
        return Ok(None);
    };
    drop(dialog);
    let busy = components::Busy::wait(&state.component_busy, &state.lifecycle).await?;
    let _operation = busy.clone();
    let path = folder.path().to_path_buf();
    let manager = state.components.clone();
    let value = tauri::async_runtime::spawn_blocking(move || {
        let _busy = busy;
        components::select(&manager, path)
    })
    .await
    .map_err(|e| Failure::diagnostic("component_internal", e))??;
    state.remember_game(&value).await?;
    Ok(Some(value))
}

#[tauri::command]
pub async fn companion_game_enable(app: tauri::AppHandle, enabled: bool, dx12: bool) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    state.cancel_upload();
    if enabled {
        let lease = http::Lease::capture(&app)?;
        let (owner, player) = upload::identity(&lease).await?;
        let generation = lease.revision;
        state
            .actor
            .call(move |r| r.set_owner(owner, player, generation))
            .await?;
    }
    state
        .actor
        .call(move |r| r.enable_game(enabled, dx12))
        .await
}
/// The match or its lobby changed, so look again now instead of at the next refresh.
#[tauri::command]
pub fn companion_lobby_changed(state: tauri::State<'_, Companion>) {
    state.lobby_hints.fetch_add(1, Ordering::AcqRel);
    state.lobby_wake.notify_one();
}
#[tauri::command]
pub async fn companion_game(
    app: tauri::AppHandle,
    action: game::Action,
    intent: String,
    session: Option<String>,
) -> Result<()> {
    let state = app.state::<Companion>();
    let busy = components::Busy::wait(&state.game_busy, &state.lifecycle)
        .await
        .map_err(|_| Failure::new("recorder_busy"))?;
    let authenticated = !matches!(action, game::Action::Select { .. });
    let lease = if authenticated {
        Some(http::Lease::capture(&app)?)
    } else {
        None
    };
    let actor = state.actor.clone();
    let expected = actor.epoch.load(Ordering::Acquire);
    if let game::Action::Lobby { view, mut command } = action {
        let lease = lease.ok_or_else(|| Failure::new("sign_in_required"))?;
        let session = session
            .filter(|s| model::valid_id(s))
            .ok_or_else(|| Failure::new("association_changed"))?;
        let generation = lease.revision;
        let mut recipe: Option<(Value, std::time::Instant)> = None;
        loop {
            let known = recipe
                .as_ref()
                .filter(|p| p.1.elapsed() < std::time::Duration::from_secs(5));
            let value = match known {
                Some((value, _)) => value.clone(),
                None => {
                    let value = lease
                        .send(
                            reqwest::Method::GET,
                            &format!("/api/games/{session}/lobby-context"),
                            None,
                            None,
                        )
                        .await
                        .map_err(|_| Failure::new("lobby_unavailable"))?;
                    recipe = Some((value.clone(), std::time::Instant::now()));
                    value
                }
            };
            lease.current()?;
            if app.state::<Companion>().lifecycle.closed() {
                return Err(Failure::new("recorder_stopped"));
            }
            let submit = |value, command| {
                let token = intent.clone();
                let requested = session.clone();
                let selected_view = view.clone();
                actor.call(move |r| {
                    let recipe = serde_json::from_value(value)
                        .map_err(|e| Failure::diagnostic("lobby_unavailable", e))?;
                    if r.epoch.load(Ordering::Acquire) != expected {
                        return Err(Failure::new("association_changed"));
                    }
                    r.submit_lobby(
                        &token,
                        &requested,
                        generation,
                        selected_view,
                        recipe,
                        command,
                    )
                })
            };
            let outcome = submit(value, command).await?;
            if let Some(change) = outcome.save {
                let saved = lease
                    .send_raw(
                        reqwest::Method::POST,
                        &format!("/api/games/{session}/civ-lobby"),
                        Some(change),
                        None,
                    )
                    .await
                    .map_err(|_| Failure::new("lobby_unavailable"))?;
                if !(200..300).contains(&saved.status) {
                    return Err(Failure::diagnostic(
                        if saved.status == 409 {
                            "lobby_changed"
                        } else {
                            "lobby_unavailable"
                        },
                        saved.status,
                    ));
                }
                lease.current()?;
                submit(saved.body, game::lobby::Command::Preview).await?;
                drop(busy);
                state.lobby_wake.notify_one();
                return Ok(());
            }
            let Some(stage) = outcome.next else {
                return Ok(());
            };
            command = stage;
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    }
    tauri::async_runtime::spawn(async move {
        let _busy = busy;
        let result = async {
            let fresh = if let Some(lease) = lease {
                let session = session
                    .clone()
                    .ok_or_else(|| Failure::new("association_changed"))?;
                let token = intent.clone();
                let requested = session.clone();
                let generation = lease.revision;
                let (pinned, scope) = actor
                    .call(move |r| r.game_authority(&token, &requested, generation))
                    .await?;
                let context = lease.context(&pinned.session_id).await?;
                lease.current()?;
                Some((context, lease.revision, scope, session))
            } else {
                None
            };
            if app.state::<Companion>().lifecycle.closed() {
                return Err(Failure::new("recorder_stopped"));
            }
            actor
                .call(move |r| {
                    if r.epoch.load(Ordering::Acquire) != expected {
                        return Err(Failure::new("association_changed"));
                    }
                    if let Some((context, revision, scope, session)) = fresh {
                        r.submit_game(&intent, &session, revision, context, scope, action)
                    } else {
                        r.discover_game(&intent, action)
                    }
                })
                .await
        }
        .await;
        let _ = app.emit("companion-changed", json!({"error":result.err()}));
    });
    Ok(())
}

pub fn start_supervisor(app: tauri::AppHandle) {
    lobby_watch::start(app.clone());
    // One app-owned loop, independent of routes. No release checks or game writes here.
    tauri::async_runtime::spawn(async move {
        // Persisted IDs only select what to re-check; they are never a restored authorization grant.
        let Ok(initial_admission) = app.state::<Companion>().lifecycle.enter() else {
            return;
        };
        let state = app.state::<Companion>();
        let actor = state.actor.clone();
        if let Ok(lease) = http::Lease::capture(&app) {
            if let Ok((owner, player)) = upload::identity(&lease).await {
                let generation = lease.revision;
                let report_owner = owner.clone();
                let report_player = player.clone();
                let _ = actor
                    .call(move |r| r.set_owner(owner, player, generation))
                    .await;
                if let Ok(_report) =
                    components::Busy::admitted(&state.report_busy, &state.lifecycle)
                {
                    if let Err(error) = automatic_report::run(
                        actor.clone(),
                        &lease,
                        report_owner,
                        report_player,
                        generation,
                    )
                    .await
                    {
                        eprintln!("[companion:automatic-result] {error:?}");
                    }
                }
            }
        }
        let expected = actor.epoch.load(Ordering::Acquire);
        if let Ok(Some(previous)) = actor
            .call(move |r| {
                Ok(if r.epoch.load(Ordering::Acquire) == expected {
                    r.remembered_context.clone()
                } else {
                    None
                })
            })
            .await
        {
            if let Ok(lease) = http::Lease::capture(&app) {
                if let Ok(fresh) = lease.context(&previous.session_id).await {
                    if fresh.same_attempt(&previous) {
                        let revision = lease.revision;
                        let _ = actor
                            .call(move |r| r.associate(fresh, revision, expected))
                            .await;
                    }
                }
            }
        }
        drop(initial_admission);
        loop {
            for _ in 0..12 {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                // Right after signing in the game connection needs the account at once.
                let actor = app.state::<Companion>().actor.clone();
                if http::Lease::capture(&app).is_ok()
                    && !actor.call(|r| Ok(r.has_owner())).await.unwrap_or(true)
                {
                    break;
                }
            }
            let state = app.state::<Companion>();
            if state.lifecycle.closed() {
                break;
            }
            let Ok(_admission) = state.lifecycle.enter() else {
                continue;
            };
            let actor = state.actor.clone();
            let Ok(lease) = http::Lease::capture(&app) else {
                continue;
            };
            if let Ok((owner, player)) = upload::identity(&lease).await {
                let generation = lease.revision;
                let details_owner = owner.clone();
                let report_owner = owner.clone();
                let report_player = player.clone();
                let _ = actor
                    .call(move |r| r.set_owner(owner, player, generation))
                    .await;
                if let Ok(_report) =
                    components::Busy::admitted(&state.report_busy, &state.lifecycle)
                {
                    if let Err(error) = automatic_report::run(
                        actor.clone(),
                        &lease,
                        report_owner,
                        report_player,
                        generation,
                    )
                    .await
                    {
                        eprintln!("[companion:automatic-result] {error:?}");
                    }
                }
                let _ = details::tick(&app, &lease, details_owner).await;
            }
            let expected = actor.epoch.load(Ordering::Acquire);
            let selected = actor
                .call(move |r| {
                    Ok(r.context.clone().filter(|(context, _)| {
                        r.epoch.load(Ordering::Acquire) == expected
                            && (r.preferences.record || r.preferences.bridge_enabled)
                            && context.phase.as_deref() == Some("active")
                    }))
                })
                .await;
            let Ok(Some((previous, revision))) = selected else {
                continue;
            };
            if !app
                .state::<crate::account::AccountState>()
                .is_revision(revision)
            {
                continue;
            }
            if lease.revision != revision {
                continue;
            }
            if let Ok(fresh) = lease.context(&previous.session_id).await {
                if !fresh.same_attempt(&previous) {
                    continue;
                }
                let _ = actor
                    .call(move |r| {
                        r.associate(fresh.clone(), revision, expected)?;
                        r.follow_saves(&fresh, None, false)?;
                        Ok(())
                    })
                    .await;
            }
        }
    });
}

pub async fn prepare_shutdown(app: &tauri::AppHandle) -> Result<()> {
    let state = app.state::<Companion>();
    state
        .lifecycle
        .prepare(
            || {
                state.cancel_upload();
                state.actor.shutdown();
            },
            async {
                let actor = state.actor.clone();
                if !tauri::async_runtime::spawn_blocking(move || actor.join())
                    .await
                    .map_err(|e| Failure::diagnostic("recording_failed", e))?
                {
                    return Err(Failure::new("recording_failed"));
                }
                let manager = state.components.clone();
                tauri::async_runtime::spawn_blocking(move || manager.clear_cache())
                    .await
                    .map_err(|e| Failure::diagnostic("component_internal", e))?
                    .map_err(|e| Failure::diagnostic("component_cache_unavailable", e))?;
                Ok(())
            },
        )
        .await
}
