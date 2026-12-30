use super::archive::Storage;
use super::cadence::Cadence;
use super::model::{load, now_ms, persist, CaptureContext, Failure, Preferences, Result};
use crate::account::server_dir;
use civup_native::{Budget, CaptureStore, Config, ExportLease, Keep, Upload};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;
use tokio::sync::oneshot;

fn copies_finished(store: Option<&CaptureStore>) -> bool {
    store.is_some_and(|s| s.status().is_ok_and(|status| status.pending_copies == 0))
}

#[derive(Default)]
struct SavingNotice {
    since: Option<Instant>,
    retry_at: Option<Instant>,
    scan_failed: bool,
    shown: bool,
}

impl SavingNotice {
    fn retry(&mut self, now: Instant, failed: bool) -> bool {
        if !failed {
            self.since = None;
            self.retry_at = None;
            return false;
        }
        let since = *self.since.get_or_insert(now);
        if now < *self.retry_at.get_or_insert(since + Duration::from_secs(5)) {
            return false;
        }
        self.retry_at = Some(now + Duration::from_secs(5));
        true
    }

    fn notify(&mut self, now: Instant, closed: impl FnOnce() -> bool, show: impl FnOnce() -> bool) {
        if !self.shown
            && self
                .since
                .is_some_and(|t| now.duration_since(t) >= Duration::from_secs(60))
            && closed()
        {
            self.shown = show();
        }
    }
}

type Job = Box<dyn FnOnce(&mut Recorder) + Send>;
#[derive(Clone)]
pub struct Actor {
    sender: mpsc::SyncSender<Job>,
    stopped: Arc<AtomicBool>,
    pub halt: Arc<AtomicBool>,
    pub epoch: Arc<AtomicU64>,
    join: Arc<Mutex<Option<thread::JoinHandle<()>>>>,
}
pub struct Recorder {
    saving_notice: SavingNotice,
    pub store: Option<CaptureStore>,
    pub preferences: Preferences,
    pub root: PathBuf,
    /// The app's own folder for games, whichever is in use.
    pub(super) default_root: PathBuf,
    pub(super) preferences_file: PathBuf,
    pub(super) storage: Storage,
    /// Set to stop a move that is copying.
    pub(super) halt: Arc<AtomicBool>,
    pub(super) work: super::archive::Work,
    server: String,
    pub context: Option<(CaptureContext, u64)>,
    pub remembered_context: Option<CaptureContext>,
    owner: Option<(String, String, u64)>,
    pub error: Option<Failure>,
    pub issues: Vec<String>,
    pub epoch: Arc<AtomicU64>,
    pub(super) app: Option<tauri::AppHandle>,
    pub(super) headers: std::collections::HashMap<String, Option<super::save_header::SaveHeader>>,
    /// The link whose game moved to other seats, so nothing of it is uploaded.
    pub(super) held: Option<String>,
    pub(super) refusal: super::automatic_recording::Refusal,
    pub(super) last_now: u64,
    pub(super) capture: super::capture_options::Status,
    end: super::match_end::Watch,
    pub(super) practice: super::analysis::Practice,
    pub(super) list: super::games::List,
    recorder_id: String,
    game: Option<super::game::Game>,
    game_error: Option<Failure>,
    game_ui: Value,
    game_ui_version: u64,
    association_version: u64,
    association_intent: super::intent::Intent<(u64, u64)>,
    visible_session: Option<(String, String)>,
    approval_intent: super::intent::Intent<super::intent::ApprovalScope>,
    game_intent: super::intent::Intent<super::intent::GameScope>,
    discovery_intent: super::intent::Intent<(u64, String, u64)>,
    observation_intent: super::intent::Intent<(u64, super::intent::BridgeSelection)>,
    history_intent: super::intent::Intent<(u64, String)>,
    pub(super) civ_logs: Option<super::civ_logs::CivLogs>,
    live_pace: Option<super::live_pace::LivePaceReader>,
    playing: super::live_pace::Playing,
    both_games: bool,
    hurry_since: Option<Instant>,
    pub(super) cadence: Cadence,
    /// How many bytes of saves are kept.
    pub(super) budget: u64,
    /// When to try again to make room, after nothing could be dropped.
    room_at: Instant,
    requests_asked: Option<Instant>,
    asking_requests: Arc<AtomicBool>,
}
const ROOM_RETRY: Duration = Duration::from_secs(600);
const FULL_ISSUE: &str = "StorageFull";
const STALE_UPLOAD_MS: u64 = 14 * 24 * 60 * 60 * 1000;
const HURRY: Duration = Duration::from_millis(200);
const HURRY_LIMIT: Duration = Duration::from_secs(40);
impl Actor {
    pub fn start(
        root: PathBuf,
        preferences_file: PathBuf,
        app: Option<tauri::AppHandle>,
    ) -> Result<Self> {
        Self::start_on(crate::account::server_key(), root, preferences_file, app)
    }
    fn start_on(
        server: String,
        root: PathBuf,
        preferences_file: PathBuf,
        app: Option<tauri::AppHandle>,
    ) -> Result<Self> {
        let (sender, receiver) = mpsc::sync_channel::<Job>(16);
        let stopped = Arc::new(AtomicBool::new(false));
        let halt = Arc::new(AtomicBool::new(false));
        let halted = halt.clone();
        let epoch = Arc::new(AtomicU64::new(0));
        let stop = stopped.clone();
        let generation = epoch.clone();
        let join = thread::Builder::new()
            .name("save-recorder".into())
            .spawn(move || {
                let loaded = load::<Preferences>(&preferences_file, 32 * 1024)
                    .filter(|v| v.validate().is_ok());
                let mut preferences = loaded.unwrap_or_default();
                let chosen = server_file(&preferences_file, &server, AUTO_UPLOAD);
                preferences.auto_upload = load(&chosen, 16).unwrap_or(true);
                let overlay = preferences_file.with_file_name(OVERLAY);
                preferences.overlay = load(&overlay, 16).unwrap_or(false);
                // Before the identity is written, which marks an install as used.
                let (storage, new_install) = Storage::read(&preferences_file, &root);
                let identity_file = preferences_file.with_file_name("recorder-identity.json");
                let identity = super::model::recorder_identity(&identity_file);
                let identity_error = identity.as_ref().err().cloned();
                let recorder_id = identity.unwrap_or_default();
                let remembered = server_file(&preferences_file, &server, CONTEXT);
                let remembered_context = load::<CaptureContext>(&remembered, 32 * 1024);
                let mut list = super::games::List::default();
                // Still hidden after a restart, or once another account signs in.
                if let Some(context) = remembered_context
                    .as_ref()
                    .filter(|c| c.phase.as_deref() == Some("active"))
                {
                    list.follow(context);
                }
                let budget = storage.bytes();
                let mut recorder = Recorder {
                    saving_notice: Default::default(),
                    store: None,
                    preferences,
                    root: storage.folder.clone().unwrap_or_else(|| root.clone()),
                    default_root: root,
                    preferences_file,
                    storage,
                    halt: halted,
                    work: Default::default(),
                    server,
                    context: None,
                    remembered_context,
                    owner: None,
                    error: identity_error,
                    issues: Vec::new(),
                    epoch: generation,
                    app,
                    headers: Default::default(),
                    held: None,
                    refusal: Default::default(),
                    last_now: 0,
                    capture: Default::default(),
                    end: Default::default(),
                    practice: Default::default(),
                    list,
                    recorder_id,
                    game: None,
                    game_error: None,
                    game_ui: Value::Null,
                    game_ui_version: 0,
                    association_version: 0,
                    association_intent: Default::default(),
                    visible_session: None,
                    approval_intent: Default::default(),
                    game_intent: Default::default(),
                    discovery_intent: Default::default(),
                    observation_intent: Default::default(),
                    history_intent: Default::default(),
                    civ_logs: None,
                    live_pace: None,
                    playing: Default::default(),
                    both_games: false,
                    hurry_since: None,
                    cadence: Cadence::new(Instant::now()),
                    budget,
                    room_at: Instant::now(),
                    requests_asked: None,
                    asking_requests: Default::default(),
                };
                if recorder.app.is_some() {
                    recorder.live_pace = super::civ_logs::CivLogs::default_source()
                        .map(super::live_pace::LivePaceReader::new);
                    recorder.follow_logs_folder();
                    // Time to pick up what an earlier game left before anything is packed.
                    recorder.work.pack_at = Some(Instant::now() + Duration::from_secs(90));
                }
                if let Err(error) = recorder.keep_settings(new_install) {
                    recorder.error = Some(error);
                }
                recorder.work.interrupted = recorder.storage.moving.is_some();
                if let Err(error) = recorder
                    .detect_autosave_folder()
                    .and_then(|_| recorder.reopen())
                {
                    recorder.error = Some(error);
                }
                recorder.connect_game();
                let mut scan_at = Instant::now();
                let mut game_at = Instant::now();
                let mut seek_at = Instant::now();
                let mut retention_at = Instant::now() + Duration::from_secs(60);
                let mut logs_at = Instant::now();
                while !stop.load(Ordering::Acquire) {
                    recorder.retry_saving(Instant::now());
                    let mut next = scan_at.min(game_at);
                    if recorder.reading_saves() {
                        next = next.min(recorder.list.index_at);
                    }
                    let wait = next
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(250));
                    match receiver.recv_timeout(wait) {
                        Ok(job) => {
                            job(&mut recorder);
                            game_at = game_at.min(Instant::now() + recorder.game_wait());
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                        Err(RecvTimeoutError::Timeout) => {}
                    }
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    recorder.check_credentials();
                    if Instant::now() >= seek_at && recorder.app.is_some() {
                        seek_at = Instant::now() + recorder.look_for_civ();
                        recorder.seek_game(recorder.cadence.games());
                    }
                    // A slow wait ends as soon as there is something to look for again.
                    if !recorder.cadence.idle(Instant::now()) {
                        let now = Instant::now();
                        scan_at = scan_at.min(now + recorder.cadence.scan_wait(false, now));
                        logs_at = logs_at.min(now + recorder.cadence.jobs_wait(now));
                        game_at = game_at.min(now + recorder.game_wait());
                    }
                    if Instant::now() >= scan_at {
                        let more = recorder.scan();
                        scan_at = Instant::now() + recorder.cadence.scan_wait(more, Instant::now());
                    }
                    // Civ's connection can't replace its status file while it is being read.
                    if Instant::now() >= game_at {
                        recorder.tick_game();
                        let now = Instant::now();
                        game_at = now + recorder.game_wait().max(recorder.cadence.game_floor(now));
                    }
                    if Instant::now() >= logs_at {
                        if recorder.app.is_some() {
                            recorder.refresh_capture();
                        }
                        recorder.tick_live_pace();
                        recorder.collect_logs();
                        logs_at = Instant::now() + recorder.cadence.jobs_wait(Instant::now());
                    }
                    if Instant::now() >= recorder.list.index_at {
                        recorder.index_step();
                    }
                    recorder.list_changed();
                    recorder.archive_step();
                    if Instant::now() >= retention_at {
                        recorder.follow_folder();
                        match recorder.detect_autosave_folder() {
                            Ok(true) => {
                                if let Err(error) = recorder.reopen() {
                                    recorder.error = Some(error);
                                }
                                if let Some(app) = &recorder.app {
                                    let _ =
                                        tauri::Emitter::emit(app, "companion-changed", json!({}));
                                }
                            }
                            Err(error) => recorder.error = Some(error),
                            Ok(false) => {}
                        }
                        let oldest = now_ms().saturating_sub(
                            u64::from(recorder.preferences.retention_days) * 86_400_000,
                        );
                        if let Err(error) = recorder.retain(oldest) {
                            recorder.error = Some(error);
                        }
                        recorder.pick_up_logs();
                        retention_at = Instant::now() + Duration::from_secs(60);
                    }
                }
                // Told to stop, so that it takes back what it made.
                recorder.finish_packing();
                recorder.finish_clearing();
                recorder.delete_step(false, true);
                recorder.finish_move();
                if let Some(store) = &mut recorder.store {
                    store.stop();
                }
            })
            .map_err(|e| Failure::diagnostic("recording_failed", e))?;
        Ok(Self {
            sender,
            stopped,
            halt,
            epoch,
            join: Arc::new(Mutex::new(Some(join))),
        })
    }
    // The recorder itself acknowledges the pause between jobs and ticks. Dropping the sender resumes it.
    pub(super) async fn pause_if_idle(&self) -> Option<mpsc::Sender<()>> {
        let (resume, paused) = mpsc::channel();
        let (reply, ready) = oneshot::channel();
        let stop = self.stopped.clone();
        self.sender
            .try_send(Box::new(move |r| {
                if stop.load(Ordering::Acquire)
                    || r.list.playing.is_some()
                    || r.list.live.is_some()
                    || r.list.civ_since.is_some()
                    || r.reading_saves()
                    || !copies_finished(r.store.as_ref())
                    || r.work.processing()
                    || r.error.is_some()
                {
                    return;
                }
                if reply.send(()).is_err() {
                    return;
                }
                while !stop.load(Ordering::Acquire)
                    && matches!(
                        paused.recv_timeout(Duration::from_millis(50)),
                        Err(RecvTimeoutError::Timeout)
                    )
                {}
            }))
            .ok()?;
        ready.await.ok()?;
        Some(resume)
    }
    pub async fn call<R: Send + 'static>(
        &self,
        job: impl FnOnce(&mut Recorder) -> Result<R> + Send + 'static,
    ) -> Result<R> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(Failure::new("recorder_stopped"));
        }
        let (reply, result) = oneshot::channel();
        self.sender
            .try_send(Box::new(move |recorder| {
                recorder.check_credentials();
                if !reply.is_closed() {
                    let _ = reply.send(job(recorder));
                }
            }))
            .map_err(|_| Failure::new("recorder_busy"))?;
        result.await.map_err(|_| Failure::new("recorder_stopped"))?
    }
    pub(super) fn history_save(
        &self,
        hash: String,
    ) -> std::result::Result<Option<civup_native::ExportLease>, ()> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(());
        }
        let (send, recv) = mpsc::channel();
        self.sender
            .try_send(Box::new(move |r| {
                let lease = r
                    .store
                    .as_ref()
                    .and_then(|store| store.open_export(&hash).ok());
                let _ = send.send(lease);
            }))
            .map_err(|_| ())?;
        recv.recv().map_err(|_| ())
    }

    pub fn invalidate(&self) -> u64 {
        self.epoch.fetch_add(1, Ordering::AcqRel) + 1
    }
    pub fn notify(&self) {
        let _ = self.sender.try_send(Box::new(|r| {
            if let Some(app) = &r.app {
                let _ = tauri::Emitter::emit(app, "companion-changed", json!({}));
            }
        }));
    }
    #[cfg(test)]
    pub fn clear_association(&self, expected: u64) -> Result<()> {
        self.sender
            .try_send(Box::new(move |r| {
                if r.epoch.load(Ordering::Acquire) == expected {
                    if let Err(error) = r.clear_context() {
                        r.error = Some(error);
                    }
                }
            }))
            .map_err(|_| Failure::new("recorder_busy"))
    }
    pub fn shutdown(&self) {
        self.invalidate();
        self.halt.store(true, Ordering::Release);
        self.stopped.store(true, Ordering::Release);
    }
    pub fn join(&self) -> bool {
        self.shutdown();
        self.join
            .lock()
            .is_ok_and(|mut slot| slot.take().is_none_or(|job| job.join().is_ok()))
    }
}
/// A setting or record kept next to the preferences, apart for each server.
fn server_file(preferences_file: &Path, server: &str, name: &str) -> PathBuf {
    let config = preferences_file.parent().unwrap_or(Path::new(""));
    server_dir(config, server).join(name)
}
/// The match the recorder remembers over a restart, which only its own server knows.
const CONTEXT: &str = "capture-context.json";
/// Keep the choice separate from older builds that always wrote the default.
const AUTO_UPLOAD: &str = "share-game-details.json";
/// Whether the player turned on the overlay opening by itself.
const OVERLAY: &str = "overlay-auto.json";

impl Recorder {
    fn retry_saving(&mut self, now: Instant) {
        let failed = self.preferences.record
            && self.work.moving.is_none()
            && (self.saving_notice.scan_failed
                || (self.error.is_some()
                    && !self.store.as_ref().is_some_and(CaptureStore::is_recording)));
        if !self.saving_notice.retry(now, failed) {
            return;
        }
        self.follow_folder();
        if let Some(store) = &mut self.store {
            store.start();
            self.scan();
            if !self.saving_notice.scan_failed {
                self.saving_notice.retry(now, false);
                return;
            }
        }
        if let Some(app) = &self.app {
            self.saving_notice.notify(now, super::civ_closed, || {
                crate::show_saves(app).unwrap_or(false)
            });
        }
    }

    fn queue_uploads(&self) -> bool {
        self.preferences.auto_upload
            && self.app.as_ref().is_none_or(|app| {
                app.try_state::<super::Companion>()
                    .is_some_and(|state| state.sharing.enabled())
            })
    }

    pub(super) fn reopen(&mut self) -> Result<()> {
        // A move holds the games until it is done.
        if self.work.moving.is_some() {
            return Ok(());
        }
        self.store = None;
        if self.recorder_id.is_empty() {
            return Err(Failure::new("recording_failed"));
        }
        if !self.archive_present() {
            return Err(Failure::new("archive_missing"));
        }
        let config = Config {
            save_directories: self.preferences.save_folders.clone(),
            auto_upload: self.queue_uploads(),
            max_archive_bytes: self.budget,
            max_save_bytes: Config::default().max_save_bytes.min(self.budget),
            server: self.server.clone(),
            ..Config::default()
        };
        let mut store = CaptureStore::open(self.root.clone(), config)?;
        // A lost index may have taken what the player chose to keep with it.
        if store.rebuilt()? {
            self.doubt()?;
            store.set_limit(self.budget);
            store.rebuilt_noted()?;
        }
        if self.preferences.record {
            store.start();
        }
        self.store = Some(store);
        self.saving_notice.scan_failed = false;
        self.list.opened += 1;
        // A refusal from before is noted again if it still happens.
        self.issues.retain(|issue| issue != FULL_ISSUE);
        self.cadence.settle(Instant::now());
        self.sync_capture_association()?;
        self.error = None;
        Ok(())
    }
    pub fn store(&mut self) -> Result<&mut CaptureStore> {
        let code = match self.work.moving {
            Some(_) => "recorder_busy",
            None => "recording_failed",
        };
        self.store.as_mut().ok_or_else(|| Failure::new(code))
    }
    fn detect_autosave_folder(&mut self) -> Result<bool> {
        // dirs resolves FOLDERID_Documents on Windows, including redirected folders.
        if self.app.is_none() || self.preferences.save_folders_cleared {
            return Ok(false);
        }
        let Some(documents) = dirs::document_dir() else {
            return Ok(false);
        };
        let mut next = self.preferences.clone();
        for folder in super::model::autosave_candidates(&documents) {
            if next.save_folders.len() < 8
                && !next.save_folders.contains(&folder)
                && !next.forgotten_folders.contains(&folder)
                && folder.is_dir()
            {
                next.save_folders.push(folder);
            }
        }
        if next.save_folders == self.preferences.save_folders {
            return Ok(false);
        }
        next.validate()?;
        persist(&self.preferences_file, &next)?;
        self.preferences = next;
        Ok(true)
    }
    fn server_root(&self) -> Result<PathBuf> {
        let parent = self
            .default_root
            .parent()
            .ok_or_else(|| Failure::new("storage_failed"))?;
        Ok(server_dir(parent, &self.server))
    }
    pub(super) fn upload_roots(&self) -> Result<[PathBuf; 2]> {
        let parent = self.server_root()?;
        Ok([
            parent.join("recording-upload"),
            parent.join("manual-game-upload"),
        ])
    }
    /// Stops what still waits for an earlier link of this match.
    fn drop_replaced(&mut self, context: &CaptureContext) -> Result<()> {
        let Ok(auth) = context.association() else {
            return Ok(());
        };
        let [uploads, _] = self.upload_roots()?;
        super::receipt_store::Receipts::read_only(&uploads).drop_unfinished(|old, _| {
            old.is_some_and(|old| {
                old.session_id == context.session_id && old.attempt_id != context.attempt_id
            })
        })?;
        if let Some(store) = &mut self.store {
            store.release_replaced(&auth)?;
        }
        Ok(())
    }
    /// Deletes what was prepared for a link whose game moved to other seats.
    pub(super) fn drop_held(&mut self, context: &CaptureContext) -> Result<()> {
        let [uploads, _] = self.upload_roots()?;
        super::receipt_store::Receipts::read_only(&uploads).drop_unfinished(|old, _| {
            old.is_some_and(|old| {
                old.session_id == context.session_id && old.attempt_id == context.attempt_id
            })
        })
    }
    /// What uploads, save requests, the current match and the game being played still need.
    /// None keeps everything.
    pub(super) fn keep(&self) -> Result<Option<Keep>> {
        self.protected(false)
    }
    pub(super) fn protected(&self, preview: bool) -> Result<Option<Keep>> {
        // While something is being sent, nothing waiting counts as stale.
        let sending = self
            .app
            .as_ref()
            .and_then(|app| tauri::Manager::try_state::<super::Companion>(app))
            .is_some_and(|state| state.upload_busy.load(Ordering::Acquire));
        let stale_before = if sending {
            0
        } else {
            self.last_now.saturating_sub(STALE_UPLOAD_MS)
        };
        let roots = self.upload_roots()?;
        // An upload nobody has touched for that long is given up, so that its saves can go.
        if !preview {
            for root in &roots {
                let dropped = super::receipt_store::Receipts::read_only(root).drop_unfinished(
                    |_, operation| super::receipt_store::given_up(operation, stale_before),
                );
                if let Err(error) = dropped {
                    eprintln!("[companion:receipt] {error:?}");
                }
            }
        }
        let held = if preview {
            super::receipt_store::held_since(&roots, stale_before)?
        } else {
            super::receipt_store::held(&roots)?
        };
        let Some(mut keep) = held else {
            return Ok(None);
        };
        let Some(wanted) = super::analysis::wanted(&self.root) else {
            return Ok(None);
        };
        keep.stale_before = stale_before;
        keep.hashes.extend(wanted);
        keep.hashes.extend(self.needed_saves()?);
        keep.sessions.extend(
            self.context
                .as_ref()
                .filter(|(c, _)| c.phase.as_deref() == Some("active"))
                .map(|(c, _)| c.session_id.clone()),
        );
        Ok(Some(keep))
    }
    pub fn retain(&mut self, oldest: u64) -> Result<()> {
        let Some(keep) = self.keep()? else {
            return Ok(());
        };
        if let Some(store) = self.store.as_mut().filter(|_| !self.storage.keep_forever) {
            store.retain_after(oldest, 16, &keep)?;
        }
        Ok(())
    }
    /// Drops the oldest games once a save was refused for lack of room.
    fn make_room(&mut self) -> Result<()> {
        if self.storage.keep_forever
            || !self.store.as_ref().is_some_and(CaptureStore::is_full)
            || Instant::now() < self.room_at
            || !self.requests_known()
        {
            return Ok(());
        }
        self.room_at = Instant::now() + ROOM_RETRY;
        let Some(keep) = self.keep()? else {
            return Ok(());
        };
        if self.store()?.make_room(&keep)? > 0 {
            self.room_at = Instant::now();
            self.forget_full();
            if let Some(app) = &self.app {
                let _ = tauri::Emitter::emit(app, "companion-changed", json!({}));
            }
        }
        Ok(())
    }
    /// Noted again if the next save still doesn't fit.
    pub(super) fn forget_full(&mut self) {
        self.issues.retain(|issue| issue != FULL_ISSUE);
    }
    /// Asks which saves a moderator wants before any are dropped. False while the answer is on its way.
    fn requests_known(&mut self) -> bool {
        let Some(app) = self.app.clone() else {
            return true;
        };
        if self.asking_requests.load(Ordering::Acquire) {
            return false;
        }
        if self
            .requests_asked
            .is_some_and(|at| at.elapsed() < ROOM_RETRY)
        {
            return true;
        }
        self.requests_asked = Some(Instant::now());
        self.asking_requests.store(true, Ordering::Release);
        let asking = self.asking_requests.clone();
        tauri::async_runtime::spawn(async move {
            // Signed out or offline keeps the last answer.
            let _ = super::analysis::save_requests(&app).await;
            asking.store(false, Ordering::Release);
        });
        false
    }
    pub fn save_preferences(&self) -> Result<()> {
        self.preferences.validate()?;
        persist(&self.preferences_file, &self.preferences)
    }
    pub fn forget_source(&mut self, index: usize) -> Result<()> {
        if index >= self.preferences.save_folders.len() {
            return Err(Failure::new("invalid_folder"));
        }
        let removed = self.preferences.save_folders.remove(index);
        if let Some(documents) = dirs::document_dir() {
            if super::model::autosave_candidates(&documents).any(|p| p == removed) {
                self.preferences.forgotten_folders.push(removed);
            }
        }
        self.preferences.save_folders_cleared = self.preferences.save_folders.is_empty();
        self.save_preferences()?;
        self.epoch.fetch_add(1, Ordering::AcqRel);
        self.reopen()
    }
    pub fn preferences(
        &mut self,
        record: bool,
        auto_upload: bool,
        retention_days: u16,
        folder: Option<PathBuf>,
    ) -> Result<()> {
        let mut next = self.preferences.clone();
        next.record = record;
        next.auto_upload = auto_upload;
        next.retention_days = retention_days;
        if let Some(folder) = folder {
            if !folder.is_absolute()
                || !folder.is_dir()
                || folder.starts_with(&self.root)
                || self.root.starts_with(&folder)
            {
                return Err(Failure::new("invalid_folder"));
            }
            if !next.save_folders.contains(&folder) {
                next.save_folders.push(folder);
            }
            next.forgotten_folders
                .retain(|p| !next.save_folders.contains(p));
            next.save_folders_cleared = false;
        }
        next.validate()?;
        if retention_days < self.preferences.retention_days {
            let size = self.storage.keep_forever;
            self.store()?.check_limits(size)?;
        }
        persist(&self.preferences_file, &next)?;
        let chosen = server_file(&self.preferences_file, &self.server, AUTO_UPLOAD);
        persist(&chosen, &next.auto_upload)?;
        self.epoch.fetch_add(1, Ordering::AcqRel);
        self.preferences = next;
        // Reopening resets the baseline: enabling uploads cannot publish old practice saves.
        if let Err(error) = self.reopen() {
            self.error = Some(error.clone());
            return Err(error);
        }
        Ok(())
    }
    pub fn associate(
        &mut self,
        context: CaptureContext,
        revision: u64,
        expected: u64,
    ) -> Result<()> {
        if self.epoch.load(Ordering::Acquire) != expected {
            return Err(Failure::new("association_changed"));
        }
        if self.app.as_ref().is_some_and(|app| {
            !app.state::<crate::account::AccountState>()
                .is_revision(revision)
        }) {
            return Err(Failure::new("account_changed"));
        }
        if self
            .remembered_context
            .as_ref()
            .is_none_or(|c| !c.same_attempt(&context) || c.phase != context.phase)
        {
            persist(
                &server_file(&self.preferences_file, &self.server, CONTEXT),
                &context,
            )?;
        }
        super::analysis::observe_context(&self.root, &context);
        if let Err(error) = self.drop_replaced(&context) {
            eprintln!("[companion:receipt] {error:?}");
        }
        self.list.follow(&context);
        self.remembered_context = Some(context.clone());
        if self
            .context
            .as_ref()
            .is_none_or(|(old, generation)| *generation != revision || !old.same_attempt(&context))
        {
            self.association_version = self.association_version.saturating_add(1);
        }
        if context.phase.as_deref() == Some("reported")
            && self
                .context
                .as_ref()
                .is_some_and(|(c, _)| c.same_attempt(&context))
        {
            self.collect_logs();
        }
        self.context = Some((context, revision));
        self.connect_game();
        self.sync_capture_association()?;
        Ok(())
    }
    fn clear_context(&mut self) -> Result<()> {
        self.association_version = self.association_version.saturating_add(1);
        self.context = None;
        self.remembered_context = None;
        if let Some(store) = &mut self.store {
            store.associate(None);
        }
        self.connect_game();
        persist(
            &server_file(&self.preferences_file, &self.server, CONTEXT),
            &Option::<CaptureContext>::None,
        )
    }
    fn check_credentials(&mut self) {
        let owner_invalid = self.owner.as_ref().is_some_and(|(_, _, revision)| {
            self.app.as_ref().is_some_and(|app| {
                !app.state::<crate::account::AccountState>()
                    .is_revision(*revision)
            })
        });
        if owner_invalid {
            self.owner = None;
            self.game = None;
        }
        let invalid = self.context.as_ref().is_some_and(|(_, revision)| {
            self.app.as_ref().is_some_and(|app| {
                !app.state::<crate::account::AccountState>()
                    .is_revision(*revision)
            })
        });
        if invalid {
            self.epoch.fetch_add(1, Ordering::AcqRel);
            if let Err(error) = self.clear_context() {
                self.error = Some(error);
            }
        }
    }
    fn scan(&mut self) -> bool {
        self.scan_at(now_ms())
    }
    pub(super) fn scan_at(&mut self, now: u64) -> bool {
        // The computer's clock as it is now, so that setting it back doesn't freeze recording.
        self.last_now = now;
        if !self.preferences.record {
            return false;
        }
        let queue = self.queue_uploads();
        match self.store.as_mut().map(|store| {
            store.set_auto_upload(queue);
            store.scan_step(self.last_now, Budget::default())
        }) {
            Some(Ok(report)) => {
                self.saving_notice.scan_failed = false;
                let mut changed = false;
                for issue in report.issues {
                    let name = format!("{issue:?}");
                    if !self.issues.contains(&name) {
                        eprintln!("[companion:capture] {name}");
                        self.issues.push(name);
                        changed = true;
                    }
                }
                if report.saves_added > 0 || changed {
                    if let Some(app) = &self.app {
                        let _ =
                            tauri::Emitter::emit(app, "companion-changed", serde_json::json!({}));
                    }
                }
                // After the issues are noted, so that making room takes the refusal back.
                if let Err(error) = self.make_room() {
                    self.error = Some(error);
                }
                report.more_work
            }
            Some(Err(error)) => {
                self.error = Some(error.into());
                self.saving_notice.scan_failed = true;
                false
            }
            None => false,
        }
    }
    fn look_for_civ(&mut self) -> Duration {
        let games = super::capture_options::games();
        self.cadence.looked(games, Instant::now())
    }
    pub fn refresh_capture(&mut self) {
        // A running game is looked at afresh; a closed one was looked at moments ago.
        if self.cadence.running() != Some(false) {
            self.look_for_civ();
        }
        let status = super::capture_options::status(self.cadence.running());
        // Civ creates its folder on the first run, and Steam and Epic each have their own.
        if status.running == Some(true) {
            self.follow_logs();
        }
        self.capture_tick(status, now_ms());
    }
    fn follow_logs(&mut self) {
        let Some(source) = super::civ_logs::CivLogs::default_source() else {
            return;
        };
        if let Some(reader) = &mut self.live_pace {
            reader.follow(&source);
        }
        if let Some(logs) = &mut self.civ_logs {
            logs.follow(source);
        }
    }
    pub(super) fn capture_tick(&mut self, status: super::capture_options::Status, now: u64) {
        let previous = self.result_prompt();
        if self.capture.running == Some(true) && status.running == Some(false) {
            self.list.closed_at = Some(now);
        }
        // What was missed until now concerns earlier games.
        if self.capture.running == Some(false) && status.running == Some(true) {
            self.issues.clear();
        }
        let active = self.context.as_ref().map(|(c, _)| c).filter(|c| {
            self.preferences.record && c.phase.as_deref() == Some("active") && c.expires_at > now
        });
        let latest = active.and_then(|c| {
            self.store
                .as_ref()?
                .latest_match_save(&c.association().ok()?)
                .ok()
                .flatten()
        });
        self.end.tick(active, status.running, latest, now);
        // Analysing a game is heavy, so it waits for Civ to close.
        if status.running == Some(false)
            && self.preferences.record
            && (active.is_none() || !self.queue_uploads())
        {
            if let (Some(app), Some(store)) = (&self.app, &self.store) {
                let exited = self.capture.running == Some(true) && status.running == Some(false);
                if let Err(error) = self.practice.tick(app, store, &self.root, exited, now) {
                    self.error = Some(error)
                }
            }
        }
        if status.running != Some(false) {
            self.practice.pause_refresh();
        } else if active.is_none()
            && self.list.live.is_none()
            && self.storage.moving.is_none()
            && !self.reading_saves()
        {
            if let (Some(app), Some(store)) = (&self.app, &self.store) {
                if copies_finished(Some(store)) {
                    self.practice.refresh(app, store, &self.root);
                }
            }
        }
        if self.capture != status || self.result_prompt() != previous {
            self.capture = status;
            if let Some(app) = &self.app {
                let _ = tauri::Emitter::emit(app, "companion-changed", json!({}));
            }
        }
    }
    fn result_prompt(&self) -> Option<Value> {
        let context = &self.context.as_ref()?.0;
        (self.preferences.record && context.expires_at > now_ms() && self.end.ready(context))
            .then(|| json!({"sessionId":context.session_id,"accountId":context.account_id}))
    }
    pub fn is_held(&self, context: &CaptureContext) -> bool {
        self.held.is_some() && self.held == context.attempt_id
    }
    pub fn upload_ready(&self, context: &CaptureContext) -> bool {
        !self.is_held(context) && context.phase.as_deref() == Some("reported")
    }
    pub fn snapshot(&mut self) -> Result<Value> {
        self.refresh_intents()?;
        // So that Retry on the page can work once what stopped the store is gone.
        self.follow_folder();
        let actual = match &self.store {
            Some(store) => Some(store.status()),
            // A move holds the store; what it said before stays true.
            None => self.work.before_move.clone().map(Ok),
        };
        let status = match actual {
            Some(Ok(status)) => {
                let mut status = serde_json::to_value(status)
                    .map_err(|e| Failure::diagnostic("recording_failed", e))?;
                status["available"] = json!(true);
                status
            }
            failed => {
                if let Some(Err(error)) = failed {
                    self.error = Some(error.into());
                }
                json!({"available":false,"recording":false,"archive_bytes":0,"database_bytes":0,"artifacts":0,
                    "pending_uploads":0,"pending_copies":0,"staging_bytes":0,"reserved_bytes":0})
            }
        };
        Ok(
            json!({"preferences": self.preferences, "archiveFolder": self.root, "status": status,
                "storage": self.storage_state(),
                "analyses":super::analysis::list(&self.root), "gamesRevision": self.list.revision, "issues": self.issues, "error": self.error,"game":self.game_frame(),
                "captureOptions":self.capture,"resultPrompt":self.result_prompt(),
                "associationIntent":self.association_intent.token(),
                "association": self.context.as_ref().filter(|(c, _)| c.expires_at > now_ms()).map(|(c, _)| json!({"sessionId":c.session_id,"attemptId":c.attempt_id,"expiresAt":c.expires_at})),
            }),
        )
    }
    fn local_seat(&self) -> super::live_pace::LocalSeat {
        let steam_id = super::live_pace::steam_id();
        let game_slot = self.game.as_ref().and_then(|game| game.local_slot());
        let Some((context, _)) = self
            .context
            .as_ref()
            .filter(|(c, _)| c.phase.as_deref() == Some("active"))
        else {
            return super::live_pace::LocalSeat {
                steam_id,
                game_slot,
                ..Default::default()
            };
        };
        super::live_pace::LocalSeat {
            steam_id,
            game_slot,
            slot: context
                .slots
                .iter()
                .find(|slot| slot.player_id == context.player_id)
                .map(|slot| slot.slot),
            session_id: Some(context.session_id.clone()),
        }
    }
    fn tick_live_pace(&mut self) {
        let seat = self.local_seat();
        let folders = super::live_pace::autosave_folders(&self.preferences.save_folders);
        let (Some(reader), Some(app)) = (&mut self.live_pace, &self.app) else {
            return;
        };
        if let Ok(shared) = app.state::<super::live_pace::SharedMatch>().0.lock() {
            reader.shared.clone_from(&shared);
        }
        if let Some(view) = reader.tick(&folders, &seat, self.capture.logging) {
            let _ = tauri::Emitter::emit(app, "live-pace", view);
        }
        if self.capture.running == Some(true) {
            reader.restore(
                self.store.as_ref(),
                &app.state::<super::Companion>().actor,
                &seat,
            );
        }
        let since = (self.capture.running == Some(true))
            .then(|| super::capture_options::running_since(self.cadence.process()))
            .flatten();
        let reported = self.game.as_ref().and_then(|game| game.reported());
        let out = reported == Some(super::live_pace::Reported::Out);
        self.list.follow_playing(self.store.as_ref(), since, out);
        match self.playing.tick(
            &reader.current(),
            reader.saved_at(),
            since,
            reported,
            now_ms(),
        ) {
            Some(true) if self.preferences.overlay => super::show_overlay(app.clone()),
            Some(false) => crate::overlay::close(app),
            _ => {}
        }
    }
    /// Turning it on during a game opens the overlay right away.
    pub fn enable_overlay(&mut self, enabled: bool) -> Result<()> {
        persist(&self.preferences_file.with_file_name(OVERLAY), &enabled)?;
        self.preferences.overlay = enabled;
        self.save_preferences()?;
        if let Some(app) = self.app.as_ref().filter(|_| enabled && self.playing.now()) {
            super::show_overlay(app.clone());
        }
        Ok(())
    }
    pub fn live_pace(&self) -> Option<super::live_pace::LivePace> {
        self.live_pace.as_ref().map(|reader| reader.current())
    }
    #[cfg(test)]
    pub(super) fn use_civ_logs(&mut self, logs: super::civ_logs::CivLogs) {
        self.civ_logs = Some(logs);
    }
    pub fn quality(&mut self) -> Result<Value> {
        Ok(
            json!({"scope":"recording-bundle","recorder":self.recorder_id,"captureSource":"civup-native",
                "validation":"stable-file-version","semanticValidation":"unavailable","failedCaptures":"unknown",
                "coverage":"unknown","combatQuality":"embedded-in-each-sealed-journal"}),
        )
    }
    fn sync_capture_association(&mut self) -> Result<()> {
        let context = self.context.as_ref().map(|(c, _)| c).filter(|c| {
            c.phase.as_deref() == Some("active")
                && self.game.as_ref().is_none_or(|g| g.allows_capture(c))
        });
        let association = context.map(CaptureContext::association).transpose()?;
        if let Some(store) = &mut self.store {
            store.associate(association);
        }
        Ok(())
    }
    /// Keeps the reason when the connection cannot be opened, for the settings and match pages.
    pub fn connect_game(&mut self) {
        if let Err(error) = self.configure_game() {
            eprintln!("[companion:game-connection] {error:?}");
            self.game_error = Some(error);
        }
    }
    fn configure_game(&mut self) -> Result<()> {
        if !self.preferences.bridge_enabled {
            self.game = None;
            self.game_error = None;
            return self.sync_capture_association();
        }
        let owner = self
            .owner
            .as_ref()
            .map(|(account, _, _)| account.as_str())
            .or_else(|| {
                self.context
                    .as_ref()
                    .and_then(|(c, _)| c.account_id.as_deref())
            });
        if owner.is_none() {
            self.game = None;
            return self.sync_capture_association();
        }
        let executable = self.preferences.game_folder.as_ref().and_then(|root| {
            root.join("Base/Binaries/Win64Steam")
                .join(if self.preferences.bridge_dx12 {
                    "CivilizationVI_DX12.exe"
                } else {
                    "CivilizationVI.exe"
                })
                .canonicalize()
                .ok()
        });
        // Civ is not installed or not found yet, so there is nothing to connect to.
        let Some(executable) = executable else {
            self.game = None;
            self.game_error = None;
            return self.sync_capture_association();
        };
        let key = super::game::Game::scope_key(&executable, owner);
        if self.game.as_ref().is_some_and(|g| g.key == key) {
            return Ok(());
        }
        self.game = None;
        let state = self.server_root()?.join("game-bridge");
        self.game = Some(super::game::Game::open(
            executable,
            &self.recorder_id,
            owner,
            state,
        )?);
        self.game_error = None;
        self.sync_capture_association()
    }
    pub fn enable_game(&mut self, enabled: bool, dx12: bool) -> Result<()> {
        self.preferences.bridge_enabled = enabled;
        self.preferences.bridge_dx12 = dx12;
        self.save_preferences()?;
        self.connect_game();
        Ok(())
    }
    /// Connects to the running game by itself and follows it when Civ is restarted.
    fn seek_game(&mut self, running: Option<(bool, bool)>) {
        if !self.preferences.bridge_enabled
            || self.game.as_ref().is_some_and(|g| g.selection().is_some())
        {
            return;
        }
        let Some((dx11, dx12)) = running else { return };
        self.both_games = dx11 && dx12;
        if dx11 != dx12 && dx12 != self.preferences.bridge_dx12 {
            self.preferences.bridge_dx12 = dx12;
            if let Err(error) = self.save_preferences() {
                self.game_error = Some(error);
            }
            self.connect_game();
        }
        if let Some(game) = &mut self.game {
            if dx11 || dx12 {
                game.seek();
            } else {
                game.forget_candidates();
            }
        }
    }
    pub fn has_owner(&self) -> bool {
        self.owner.is_some()
    }
    pub fn set_owner(&mut self, owner: String, player: String, generation: u64) -> Result<()> {
        if self.app.as_ref().is_some_and(|app| {
            !app.state::<crate::account::AccountState>()
                .is_revision(generation)
        }) {
            return Err(Failure::new("account_changed"));
        }
        self.owner = Some((owner, player, generation));
        self.connect_game();
        Ok(())
    }
    pub fn game_action(
        &mut self,
        action: super::game::Action,
        selected: Option<&super::intent::BridgeSelection>,
    ) -> Result<()> {
        let context = self.context.as_ref().map(|(c, _)| c);
        let result = self
            .game
            .as_mut()
            .ok_or_else(|| Failure::new("bridge_unavailable"))?
            .action(action, context, selected);
        self.sync_capture_association()?;
        result
    }
    fn account_generation(&self) -> Result<u64> {
        if let Some(app) = &self.app {
            app.state::<crate::account::AccountState>()
                .reserve_credentials()
                .map(|v| v.revision)
                .map_err(|_| Failure::new("account_changed"))
        } else {
            Ok(self.owner.as_ref().map_or_else(
                || {
                    self.context
                        .as_ref()
                        .map_or(0, |(_, generation)| *generation)
                },
                |(_, _, generation)| *generation,
            ))
        }
    }
    fn game_scope(&self) -> Option<super::intent::GameScope> {
        let (context, generation) = self.context.as_ref()?;
        if context.expires_at <= now_ms() {
            return None;
        }
        Some(super::intent::GameScope {
            account_generation: *generation,
            session: context.session_id.clone(),
            attempt: context.attempt_id.clone()?,
            attempt_revision: context.revision?,
            settings_revision: context.settings_revision?,
            bridge: self.game.as_ref()?.selection()?,
        })
    }
    fn refresh_intents(&mut self) -> Result<()> {
        let generation = self.account_generation()?;
        self.association_intent
            .update(Some((generation, self.association_version)))?;
        self.game_intent.update(self.game_scope())?;
        self.history_intent
            .update(self.owner.as_ref().and_then(|(_, _, owner_generation)| {
                (*owner_generation == generation)
                    .then(|| self.game.as_ref().map(|g| (generation, g.history_scope())))
                    .flatten()
            }))?;
        self.observation_intent.update(
            self.game
                .as_ref()
                .and_then(|game| game.selection())
                .map(|selection| (generation, selection)),
        )?;
        self.discovery_intent
            .update(self.game.as_ref().map(|game| {
                let (instance, selection) = game.discovery_scope();
                (generation, instance, selection)
            }))?;
        let approval =
            self.visible_session
                .as_ref()
                .map(|(session, view)| super::intent::ApprovalScope {
                    generation,
                    session: session.clone(),
                    view: view.clone(),
                    association_version: self.association_version,
                    bridge: self.game.as_ref().and_then(|g| g.selection()),
                });
        self.approval_intent.update(approval)
    }
    pub fn begin_association(&mut self, token: &str, generation: u64) -> Result<u64> {
        self.refresh_intents()?;
        self.association_intent
            .validate(token, &(generation, self.association_version))?;
        let expected = self.epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.clear_context()?;
        self.refresh_intents()?;
        Ok(expected)
    }
    pub fn visible_session(&mut self, session: Option<String>, view: String) -> Result<()> {
        if let Some(game) = &mut self.game {
            game.shown.clone_from(&session);
        }
        self.visible_session = session.map(|session| (session, view));
        self.approval_intent.update(None)
    }
    fn approval_scope(
        &self,
        session: &str,
        view: &str,
        generation: u64,
    ) -> Result<super::intent::ApprovalScope> {
        if self.account_generation()? != generation
            || self.visible_session.as_ref() != Some(&(session.to_owned(), view.to_owned()))
        {
            return Err(Failure::new("association_changed"));
        }
        Ok(super::intent::ApprovalScope {
            generation,
            session: session.into(),
            view: view.into(),
            association_version: self.association_version,
            bridge: self.game.as_ref().and_then(|g| g.selection()),
        })
    }
    pub fn prepare_approval(
        &mut self,
        session: &str,
        view: &str,
        token: &str,
        selection: Option<&str>,
        generation: u64,
    ) -> Result<String> {
        self.refresh_intents()?;
        self.association_intent
            .validate(token, &(generation, self.association_version))?;
        let scope = self.approval_scope(session, view, generation)?;
        match &scope.bridge {
            Some(bridge) => {
                self.observation_intent
                    .validate(selection.unwrap_or_default(), &(generation, bridge.clone()))?;
                self.game.as_mut().unwrap().validate_selection(bridge)?;
            }
            None if selection.is_some() => return Err(Failure::new("association_changed")),
            None => {}
        }
        self.approval_intent.update(Some(scope))?;
        Ok(self.approval_intent.token().unwrap().to_owned())
    }
    pub fn approval_authority(
        &mut self,
        operation: &str,
        session: &str,
        view: &str,
        generation: u64,
    ) -> Result<u64> {
        self.refresh_intents()?;
        let scope = self.approval_scope(session, view, generation)?;
        self.approval_intent.validate(operation, &scope)?;
        if let Some(bridge) = &scope.bridge {
            self.game
                .as_mut()
                .ok_or_else(|| Failure::new("association_changed"))?
                .validate_selection(bridge)?;
        }
        Ok(self.epoch.load(Ordering::Acquire))
    }
    pub fn submit_lobby(
        &mut self,
        token: &str,
        session: &str,
        generation: u64,
        view: String,
        recipe: super::game::lobby::Recipe,
        command: super::game::lobby::Command,
    ) -> Result<super::game::lobby::Outcome> {
        self.refresh_intents()?;
        let selection = self
            .approval_scope(session, &view, generation)?
            .bridge
            .ok_or_else(|| Failure::new("association_changed"))?;
        self.observation_intent
            .validate(token, &(generation, selection.clone()))?;
        self.run_lobby(session, generation, selection, recipe, command)
    }
    fn run_lobby(
        &mut self,
        session: &str,
        generation: u64,
        selection: super::intent::BridgeSelection,
        recipe: super::game::lobby::Recipe,
        command: super::game::lobby::Command,
    ) -> Result<super::game::lobby::Outcome> {
        let now = now_ms();
        if self.owner.as_ref()
            != Some(&(
                recipe.account_id.clone(),
                recipe.player_id.clone(),
                generation,
            ))
            || recipe.session_id != session
            || recipe.expires_at <= now
            || recipe.expires_at > now.saturating_add(125000)
        {
            return Err(Failure::new("association_changed"));
        }
        self.game
            .as_mut()
            .ok_or_else(|| Failure::new("bridge_unavailable"))?
            .lobby_command(
                selection,
                recipe,
                command,
                self.context.as_ref().map(|(c, _)| c),
            )
    }
    pub(super) fn open_lobby(&self) -> Option<super::lobby_watch::Open> {
        let game = self.game.as_ref()?;
        Some(super::lobby_watch::Open {
            generation: self.owner.as_ref()?.2,
            people: game.people_in_lobby()?,
            selection: game.selection()?,
        })
    }
    pub(super) fn lobby_needs(&self, session: &str) -> super::lobby_watch::Needs {
        self.game
            .as_ref()
            .map(|g| g.lobby_needs(session, self.context.as_ref().map(|(c, _)| c)))
            .unwrap_or_default()
    }
    /// Runs the automatic part of the lobby, with a fresh recipe or the one already loaded.
    pub(super) fn watch_lobby(
        &mut self,
        session: &str,
        generation: u64,
        recipe: Option<Value>,
        command: super::game::lobby::Command,
    ) -> Result<super::game::lobby::Outcome> {
        if self.account_generation()? != generation {
            return Err(Failure::new("account_changed"));
        }
        let game = self
            .game
            .as_mut()
            .ok_or_else(|| Failure::new("bridge_unavailable"))?;
        let selection = game
            .selection()
            .ok_or_else(|| Failure::new("association_changed"))?;
        let recipe = match recipe {
            Some(value) => serde_json::from_value(value)
                .map_err(|e| Failure::diagnostic("lobby_unavailable", e))?,
            None => game
                .loaded_recipe()
                .ok_or_else(|| Failure::new("association_changed"))?,
        };
        game.lobby_failed = false;
        self.run_lobby(session, generation, selection, recipe, command)
    }
    pub(super) fn forget_lobby(&mut self, generation: u64, failed: bool) -> Result<()> {
        if self.account_generation()? == generation {
            if let Some(game) = &mut self.game {
                game.clear_lobby();
                game.lobby_failed = failed;
            }
        }
        Ok(())
    }
    pub(super) fn lobby_failed(&mut self, generation: u64) -> Result<()> {
        if self.account_generation()? == generation {
            if let Some(game) = &mut self.game {
                game.lobby_failed = true;
            }
        }
        Ok(())
    }
    pub(super) fn match_ending(
        &self,
        session: &str,
        attempt: &str,
        last_turn: i64,
    ) -> Option<String> {
        self.game
            .as_ref()?
            .match_ending(session, attempt, last_turn)
    }
    pub(super) fn endings(&self) -> Vec<Value> {
        self.game.as_ref().map(|g| g.endings()).unwrap_or_default()
    }
    pub(super) fn match_recording(&self, sessions: &[String]) -> Option<Value> {
        self.game.as_ref()?.match_recording(sessions)
    }
    #[cfg(test)]
    pub(super) fn use_game(&mut self, game: super::game::Game) {
        self.owner = Some(("account-a".into(), "player-a".into(), 1));
        self.game = Some(game);
    }
    #[cfg(test)]
    pub(super) fn test_game(&mut self) -> &mut super::game::Game {
        self.game.as_mut().unwrap()
    }
    pub fn game_authority(
        &mut self,
        token: &str,
        session: &str,
        generation: u64,
    ) -> Result<(CaptureContext, super::intent::GameScope)> {
        self.refresh_intents()?;
        let scope = self
            .game_scope()
            .ok_or_else(|| Failure::new("association_changed"))?;
        if scope.session != session
            || scope.account_generation != generation
            || self.account_generation()? != generation
        {
            return Err(Failure::new("association_changed"));
        }
        self.game_intent.validate(token, &scope)?;
        Ok((self.context.as_ref().unwrap().0.clone(), scope))
    }
    pub fn submit_game(
        &mut self,
        token: &str,
        session: &str,
        generation: u64,
        fresh: CaptureContext,
        scope: super::intent::GameScope,
        action: super::game::Action,
    ) -> Result<()> {
        let (current, selected) = self.game_authority(token, session, generation)?;
        if selected != scope || !current.same_attempt(&fresh) {
            return Err(Failure::new("association_changed"));
        }
        self.game
            .as_mut()
            .ok_or_else(|| Failure::new("bridge_unavailable"))?
            .validate_selection(&scope.bridge)?;
        self.game_authority(token, session, generation)?;
        self.associate(fresh, generation, self.epoch.load(Ordering::Acquire))?;
        self.game_action(action, Some(&scope.bridge))
    }
    pub fn discover_game(&mut self, token: &str, action: super::game::Action) -> Result<()> {
        self.refresh_intents()?;
        let (instance, selection) = self
            .game
            .as_ref()
            .ok_or_else(|| Failure::new("bridge_unavailable"))?
            .discovery_scope();
        self.discovery_intent
            .validate(token, &(self.account_generation()?, instance, selection))?;
        self.game_action(action, None)
    }
    pub fn history_game(&mut self, token: &str, generation: u64) -> Result<&mut super::game::Game> {
        self.refresh_intents()?;
        if self.owner.as_ref().is_none_or(|(_, _, g)| *g != generation)
            || self.account_generation()? != generation
        {
            return Err(Failure::new("account_changed"));
        }
        let scope = self
            .game
            .as_ref()
            .ok_or_else(|| Failure::new("bridge_unavailable"))?
            .history_scope();
        self.history_intent.validate(token, &(generation, scope))?;
        self.game
            .as_mut()
            .ok_or_else(|| Failure::new("bridge_unavailable"))
    }
    fn report_game(
        &mut self,
        owner: &str,
        player: &str,
        generation: u64,
        scope: Option<&str>,
    ) -> Result<&mut super::game::Game> {
        if self
            .owner
            .as_ref()
            .is_none_or(|(a, p, g)| a != owner || p != player || *g != generation)
            || self.account_generation()? != generation
        {
            return Err(Failure::new("account_changed"));
        }
        let game = self
            .game
            .as_mut()
            .ok_or_else(|| Failure::new("bridge_unavailable"))?;
        if scope.is_some_and(|scope| scope != game.history_scope()) {
            return Err(Failure::new("association_changed"));
        }
        Ok(game)
    }
    pub fn report_plan(
        &mut self,
        owner: &str,
        player: &str,
        generation: u64,
    ) -> Result<Option<super::automatic_report::Plan>> {
        if self.game.is_none() {
            return Ok(None);
        }
        let context = self.context.as_ref().map(|(c, _)| c.clone());
        self.report_game(owner, player, generation, None)?
            .report_plan(player, context.as_ref())
    }
    pub fn prepare_report(
        &mut self,
        authority: &super::automatic_report::Authority,
        input: super::automatic_report::Preparation,
    ) -> Result<Option<super::automatic_report::Receipt>> {
        if self
            .context
            .as_ref()
            .is_none_or(|(c, _)| !c.same_attempt(&input.fresh))
        {
            return Err(Failure::new("association_changed"));
        }
        self.report_game(
            &authority.owner,
            &authority.player,
            authority.generation,
            Some(&authority.scope),
        )?
        .prepare_report(&authority.owner, &authority.player, input)
    }
    pub fn release_report_candidate(
        &mut self,
        authority: &super::automatic_report::Authority,
        id: &str,
    ) -> Result<()> {
        self.report_game(
            &authority.owner,
            &authority.player,
            authority.generation,
            Some(&authority.scope),
        )?
        .release_report_candidate(id)
    }
    pub fn report_response(
        &mut self,
        authority: &super::automatic_report::Authority,
        receipt: &super::automatic_report::Receipt,
        status: u16,
        body: &Value,
    ) -> Result<()> {
        let state = self
            .report_game(
                &authority.owner,
                &authority.player,
                authority.generation,
                Some(&authority.scope),
            )?
            .report_response(receipt, status, body)?;
        if state == super::automatic_report::State::Completed {
            super::analysis::remember_reported(&self.root, &receipt.attempt);
        }
        Ok(())
    }
    #[cfg(test)]
    pub(super) fn automatic_fixture(
        &mut self,
        root: &std::path::Path,
        generation: u64,
    ) -> Result<()> {
        self.game = None;
        let (game, context) = super::game::automatic_fixture(root);
        self.associate(context, generation, self.epoch.load(Ordering::Acquire))?;
        self.owner = Some(("account-a".into(), "player-a".into(), generation));
        self.game = Some(game);
        Ok(())
    }
    /// Looks more often while the game still owes the lobby something, but never for long.
    fn game_wait(&mut self) -> Duration {
        let now = Instant::now();
        let hurries = self.game.as_ref().is_some_and(|g| g.hurries());
        self.hurry_since = hurries.then(|| self.hurry_since.unwrap_or(now));
        match self.hurry_since {
            Some(since) if now.duration_since(since) < HURRY_LIMIT => HURRY,
            _ => Duration::from_secs(1),
        }
    }
    fn tick_game(&mut self) {
        if let Some(game) = &mut self.game {
            game.shown = self.visible_session.as_ref().map(|p| p.0.clone());
            if self.cadence.connection_due(Instant::now()) {
                game.tick(self.context.as_ref().map(|(c, _)| c));
            }
        }
        if let Err(error) = self.sync_capture_association() {
            self.game_error = Some(error);
        }
        if let (Some(game), Some((context, _))) = (&mut self.game, &self.context) {
            game.bind_recording(context);
        }
        if let Err(error) = self.refresh_intents() {
            self.game_error = Some(error);
        }
        let mut value = self.game_frame();
        value["version"] = Value::Null;
        if value != self.game_ui {
            self.game_ui = value;
            self.game_ui_version = self.game_ui_version.saturating_add(1);
            if let Some(app) = &self.app {
                let _ = tauri::Emitter::emit(
                    app,
                    "companion-changed",
                    json!({"game":self.game_frame()}),
                );
            }
        }
    }
    fn game_state(&self) -> Value {
        self.game.as_ref().map(|g|g.state(self.context.as_ref().map(|(c,_)|c))).unwrap_or_else(||json!({"enabled":self.preferences.bridge_enabled,"connected":false,"error":self.game_error}))
    }
    fn game_frame(&self) -> Value {
        let mut frame = self.game_state();
        frame["version"] = json!(self.game_ui_version);
        frame["bothVersions"] = json!(self.both_games);
        frame["lobbyFailed"] = json!(self.game.as_ref().is_some_and(|g| g.lobby_failed));
        frame["intent"]=self.game_scope().and_then(|scope|self.game_intent.token().map(|token|json!({"token":token,"sessionId":scope.session,"attemptId":scope.attempt,"settingsRevision":scope.settings_revision})) ).unwrap_or(Value::Null);
        frame["discoveryIntent"] = json!(self.discovery_intent.token());
        frame["observationIntent"] = json!(self.observation_intent.token());
        frame["historyIntent"] = json!(self.history_intent.token());
        frame
    }
    pub fn bundle_inputs(
        &mut self,
        context: &CaptureContext,
    ) -> Result<Vec<(Upload, ExportLease)>> {
        let auth = context.association()?;
        let queue = self.queue_uploads();
        self.store()?.set_auto_upload(queue);
        self.sort_saves(context)?;
        let tickets = self.store()?.attempt_upload_snapshot(&auth, now_ms())?;
        if tickets.is_empty() {
            return Err(Failure::new("no_uploads"));
        }
        tickets
            .into_iter()
            .map(|ticket| {
                let file = self
                    .store()?
                    .open_attempt_upload(&ticket, &auth, now_ms())?;
                Ok((ticket, file))
            })
            .collect()
    }
    pub fn validate_tickets(&mut self, tickets: &[Upload], context: &CaptureContext) -> Result<()> {
        let auth = context.association()?;
        super::analysis::observe_context(&self.root, context);
        for ticket in tickets {
            let _ = self.store()?.open_attempt_upload(ticket, &auth, now_ms())?;
        }
        Ok(())
    }
    pub fn finish(&mut self, tickets: &[Upload], context: &CaptureContext) -> Result<()> {
        let auth = context.association()?;
        super::analysis::observe_context(&self.root, context);
        // finish_upload checks the exact ticket identity even when it was already acknowledged.
        // Do not re-open done=0 blobs here: replaying a persisted server receipt is idempotent.
        for ticket in tickets {
            self.store()?.finish_upload(ticket, &auth, now_ms(), true)?;
        }
        // An uploaded match may be dropped now.
        self.room_at = Instant::now();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn saving_notice_waits_for_persistent_failure_and_a_visible_window_after_civ() {
        let mut notice = SavingNotice::default();
        let start = Instant::now();
        let at = |s| start + Duration::from_secs(s);
        assert!(!notice.retry(start, true));
        assert!(notice.retry(at(5), true));
        notice.notify(at(59), || true, || panic!("too early"));
        assert!(!notice.retry(at(59), false));
        notice.notify(at(60), || true, || panic!("recovered"));
        assert!(!notice.retry(at(61), true));
        notice.notify(at(120), || true, || panic!("new failure"));
        notice.notify(at(121), || false, || panic!("Civ running"));
        notice.notify(at(126), || true, || false);
        assert!(!notice.shown);
        notice.notify(at(131), || true, || true);
        assert!(notice.shown);
        notice.notify(at(136), || true, || panic!("already shown"));
    }

    #[test]
    fn updates_require_a_store_with_no_pending_save_copies() {
        assert!(!copies_finished(None));
        let dir = tempfile::tempdir().unwrap();
        let saves = dir.path().join("saves");
        fs::create_dir(&saves).unwrap();
        fs::write(saves.join("Auto.Civ6Save"), vec![7; 800_000]).unwrap();
        let config = Config {
            save_directories: vec![saves],
            stable_for_ms: 1,
            ..Default::default()
        };
        let mut store = CaptureStore::open(dir.path().join("archive"), config).unwrap();
        assert!(copies_finished(Some(&store)));
        store.start();
        for now in 0..10 {
            store
                .scan_step(
                    now * 10,
                    Budget {
                        bytes: 16384,
                        ..Default::default()
                    },
                )
                .unwrap();
        }
        assert!(store.status().unwrap().pending_copies > 0);
        assert!(!copies_finished(Some(&store)));
        for now in 10..30 {
            store.scan_step(now * 10, Budget::default()).unwrap();
        }
        assert!(copies_finished(Some(&store)));
    }

    #[tokio::test]
    async fn cancelling_an_update_unblocks_the_recorder() {
        let dir = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            dir.path().join("games"),
            dir.path().join("preferences"),
            None,
        )
        .unwrap();
        actor
            .call(|r| {
                r.index_step();
                assert!(!r.reading_saves());
                Ok(())
            })
            .await
            .unwrap();
        let hold = actor.pause_if_idle().await.unwrap();
        let (sent, mut done) = oneshot::channel();
        actor
            .sender
            .try_send(Box::new(move |_| {
                let _ = sent.send(());
            }))
            .ok()
            .unwrap();
        assert!(done.try_recv().is_err());
        drop(hold);
        tokio::time::timeout(Duration::from_secs(2), done)
            .await
            .unwrap()
            .unwrap();
        actor.join();
    }
    /// Scans as if two seconds pass each time.
    fn passes(r: &mut Recorder, count: usize) {
        for _ in 0..count {
            r.scan_at(now_ms().max(r.last_now) + 2000);
        }
    }
    fn stored(r: &mut Recorder, name: &str) -> bool {
        use sha2::{Digest, Sha256};
        let hash = format!("{:x}", Sha256::digest(format!("{name:-<20}")));
        r.store().unwrap().open_export(&hash).is_ok()
    }

    /// The size limit applies only once the store has been packed; keeping these saves leaves
    /// nothing to pack.
    fn settle(r: &mut Recorder, names: &[&str]) {
        use sha2::{Digest, Sha256};
        let hashes = names
            .iter()
            .map(|name| format!("{:x}", Sha256::digest(format!("{name:-<20}"))))
            .collect();
        // Nothing is packed while a copy is under way or a save is in no game yet.
        while r.store().unwrap().status().unwrap().pending_copies > 0 {
            passes(r, 1);
        }
        while r.store().unwrap().reading() {
            r.index_step();
        }
        let keep = civup_native::Keep {
            hashes,
            ..Default::default()
        };
        assert!(r.store().unwrap().pack_job(&keep).unwrap().is_none());
    }

    #[tokio::test]
    async fn a_full_archive_drops_old_saves_and_keeps_recording_after_a_restart() {
        let temp = tempfile::tempdir().unwrap();
        let saves = temp.path().join("saves");
        fs::create_dir(&saves).unwrap();
        let preferences = temp.path().join("prefs.json");
        persist(
            &preferences,
            &Preferences {
                save_folders: vec![saves.clone()],
                auto_upload: false,
                bridge_enabled: false,
                ..Default::default()
            },
        )
        .unwrap();
        let write = move |name: &str| {
            fs::write(
                saves.join(format!("{name}.Civ6Save")),
                format!("{name:-<20}"),
            )
            .unwrap()
        };
        let start =
            || Actor::start(temp.path().join("archive"), preferences.clone(), None).unwrap();
        let actor = start();
        actor
            .call(move |r| {
                r.set_storage(2, false)?;
                r.budget = 60;
                r.reopen()
            })
            .await
            .unwrap();
        for name in ["a", "b", "c"] {
            write(name);
            actor
                .call(|r| {
                    passes(r, 4);
                    Ok(())
                })
                .await
                .unwrap();
        }
        // The game being played may not go, so the refusal stays.
        actor
            .call(move |r| {
                settle(r, &["a", "b", "c"]);
                r.list.playing = r.store()?.newest_game()?.map(|(game, _)| game);
                write("d");
                passes(r, 4);
                assert!(r.store()?.is_full());
                assert!(r.issues.iter().any(|i| i == FULL_ISSUE));
                assert!(stored(r, "a") && !stored(r, "d"));
                Ok(())
            })
            .await
            .unwrap();
        actor.join();

        let actor = start();
        actor
            .call(|r| {
                r.budget = 60;
                r.reopen()?;
                assert!(!r.issues.iter().any(|i| i == FULL_ISSUE));
                r.last_now = now_ms() + 3_600_000;
                // Put into a game, they go together.
                r.index_step();
                passes(r, 6);
                assert!(!stored(r, "a") && !stored(r, "c") && stored(r, "d"));
                assert!(!r.store()?.is_full());
                assert!(!r.issues.iter().any(|i| i == FULL_ISSUE));
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn a_full_archive_waits_for_the_game_being_played_and_for_uploads() {
        use sha2::{Digest, Sha256};
        for two_weeks_pass in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let saves = temp.path().join("saves");
            fs::create_dir(&saves).unwrap();
            let preferences = temp.path().join("prefs.json");
            persist(
                &preferences,
                &Preferences {
                    save_folders: vec![saves.clone()],
                    auto_upload: false,
                    bridge_enabled: false,
                    ..Default::default()
                },
            )
            .unwrap();
            let uploads = temp.path().join("recording-upload");
            let actor =
                Actor::start(temp.path().join("archive"), preferences.clone(), None).unwrap();
            actor
                .call(move |r| {
                    let write = |name: &str| {
                        let path = saves.join(format!("{name}.Civ6Save"));
                        fs::write(path, format!("{name:-<20}")).unwrap()
                    };
                    let waits = |r: &mut Recorder| {
                        r.room_at = Instant::now();
                        passes(r, 6);
                        assert!(r.store().unwrap().is_full());
                        assert!(r.issues.iter().any(|i| i == FULL_ISSUE));
                        assert!(stored(r, "a") && !stored(r, "d"));
                    };
                    r.set_storage(2, false)?;
                    r.budget = 60;
                    r.reopen()?;
                    for name in ["a", "b", "c"] {
                        write(name);
                        passes(r, 4);
                    }
                    r.last_now = now_ms() + 3_600_000;
                    settle(r, &["a", "b", "c"]);
                    r.list.playing = r.store()?.newest_game()?.map(|(game, _)| game);
                    write("d");
                    waits(r);

                    let receipt = super::super::receipt_store::Receipts::open(&uploads)?
                        .canonical(&context())?
                        .join("upload.json");
                    let hash = format!("{:x}", Sha256::digest(format!("{:-<20}", "a")));
                    let mut upload = json!({"schemaVersion":1,"context":context(),"external":null,
                        "tickets":[{"sha256":hash}],"sha256":"a".repeat(64),"bytes":1,
                        "uploadId":"upload-a","artifactId":null,"parts":[],
                        "serverCompleted":false,"localReconciled":false});
                    persist(&receipt, &upload)?;
                    r.list.playing = None;
                    waits(r);

                    if two_weeks_pass {
                        let long_ago = std::time::SystemTime::now()
                            - Duration::from_millis(STALE_UPLOAD_MS + 3 * 3_600_000);
                        let file = fs::File::options().write(true).open(&receipt).unwrap();
                        file.set_modified(long_ago).unwrap();
                    } else {
                        upload["artifactId"] = "artifact-a".into();
                        upload["serverCompleted"] = true.into();
                        upload["localReconciled"] = true.into();
                        persist(&receipt, &upload)?;
                    }
                    r.room_at = Instant::now();
                    passes(r, 6);
                    assert!(!r.store()?.is_full());
                    assert!(!r.issues.iter().any(|i| i == FULL_ISSUE));
                    assert!(stored(r, "d") && !stored(r, "a"));
                    Ok(())
                })
                .await
                .unwrap();
            actor.join();
        }
    }
    #[tokio::test]
    async fn the_scan_follows_the_clock_when_it_is_set_back() {
        let temp = tempfile::tempdir().unwrap();
        let preferences = temp.path().join("prefs.json");
        let actor = Actor::start(temp.path().join("archive"), preferences, None).unwrap();
        actor
            .call(|r| {
                r.last_now = now_ms() + 3_600_000;
                r.scan();
                assert!(r.last_now <= now_ms());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn approval_operations_reject_route_account_and_bridge_replacement_after_authority_refresh(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        let operation = actor
            .call(|r| {
                r.visible_session(Some("session-a".into()), "view-a".into())?;
                r.snapshot()?;
                let token = r.association_intent.token().unwrap().to_owned();
                let operation = r.prepare_approval("session-a", "view-a", &token, None, 0)?;
                r.approval_authority(&operation, "session-a", "view-a", 0)?;
                Ok(operation)
            })
            .await
            .unwrap();
        // Simulate the HTTP await: another queued visible route wins before completion.
        actor
            .call(|r| r.visible_session(Some("session-b".into()), "view-b".into()))
            .await
            .unwrap();
        let stale = operation.clone();
        actor
            .call(move |r| {
                assert!(r
                    .approval_authority(&stale, "session-a", "view-a", 0)
                    .is_err());
                assert!(r.context.is_none());
                r.visible_session(Some("session-a".into()), "view-c".into())?;
                assert!(r
                    .approval_authority(&stale, "session-a", "view-c", 0)
                    .is_err());
                Ok(())
            })
            .await
            .unwrap();
        let root = temp.path().to_path_buf();
        actor
            .call(move |r| {
                r.snapshot()?;
                let token = r.association_intent.token().unwrap().to_owned();
                let operation = r.prepare_approval("session-a", "view-c", &token, None, 0)?;
                r.owner = Some(("account-b".into(), "player-b".into(), 1));
                assert!(r
                    .approval_authority(&operation, "session-a", "view-c", 0)
                    .is_err());
                r.owner = None;
                r.refresh_intents()?;
                assert!(r
                    .approval_authority(&operation, "session-a", "view-c", 0)
                    .is_err());
                let token = r.association_intent.token().unwrap().to_owned();
                let no_bridge = r.prepare_approval("session-a", "view-c", &token, None, 0)?;
                r.game = Some(super::super::game::fixture(&root));
                assert!(r
                    .approval_authority(&no_bridge, "session-a", "view-c", 0)
                    .is_err());
                assert!(r.context.is_none());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn approval_operation_allows_manual_recording_without_a_bridge() {
        let temp = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        actor
            .call(|r| {
                r.visible_session(Some("session-a".into()), "view-a".into())?;
                r.snapshot()?;
                let token = r.association_intent.token().unwrap().to_owned();
                let operation = r.prepare_approval("session-a", "view-a", &token, None, 0)?;
                let before = r.approval_authority(&operation, "session-a", "view-a", 0)?;
                assert!(r.game.is_none());
                let after = r.approval_authority(&operation, "session-a", "view-a", 0)?;
                assert_eq!(before, after);
                r.associate(context(), 0, after)?;
                assert_eq!(r.context.as_ref().unwrap().0.session_id, "session-a");
                assert!(r.game.is_none());
                assert!(r
                    .approval_authority(&operation, "session-a", "view-a", 0)
                    .is_err());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    fn context() -> CaptureContext {
        serde_json::from_value(json!({"schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a",
            "sessionId":"session-a","matchId":"match-a","attemptId":"attempt-a","revision":1,"sessionVersion":3,
            "settingsRevision":2,"expiresAt":now_ms()+120000,"phase":"active","publication":"public-after-match"})).unwrap()
    }
    #[tokio::test]
    async fn history_intents_require_the_current_owner_generation_and_original_game_instance() {
        let temp = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        let root = temp.path().to_path_buf();
        actor
            .call(move |r| {
                r.owner = Some(("account-a".into(), "player-a".into(), 1));
                r.game = Some(super::super::game::fixture(&root));
                r.refresh_intents()?;
                let old = r.history_intent.token().unwrap().to_owned();
                assert!(r.history_game(&old, 1).is_ok());
                r.owner = Some(("account-b".into(), "player-b".into(), 2));
                assert!(r.history_game(&old, 1).is_err());
                assert!(r.history_game(&old, 2).is_err());
                r.owner = Some(("account-a".into(), "player-a".into(), 3));
                r.refresh_intents()?;
                let current = r.history_intent.token().unwrap().to_owned();
                assert!(r.history_game(&old, 3).is_err());
                assert!(r.history_game(&current, 3).is_ok());
                r.game = None;
                assert!(r.history_game(&current, 3).is_err());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn retained_archive_discard_requires_the_current_owner_and_history_scope() {
        let temp = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        let root = temp.path().to_path_buf();
        actor.call(move |r| {
            let mut game=super::super::game::fixture(&root);
            let db=rusqlite::Connection::open(root.join("bridge").join(&game.key).join("bridge.sqlite3")).unwrap();
            let stream=format!("{}-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",std::process::id());
            db.execute("INSERT INTO streams(stream,process) VALUES(?,?)",rusqlite::params![stream,json!({"pid":std::process::id(),"created_100ns":1,"executable":"synthetic.exe"}).to_string()]).unwrap();
            let record=json!({"protocol":1,"stream":stream,"seq":1,"observed_at_ms":now_ms(),"context":2,"phase":"game","revision":1,"kind":"observation","observation":{"context":2,"event":"victory"}});
            db.execute("INSERT INTO inbox(stream,seq,sha256,json) VALUES(?,1,'synthetic',?)",rusqlite::params![stream,record.to_string()]).unwrap();
            game.tick(None);
            let id=game.state(None)["history"][0]["id"].as_str().unwrap().to_owned();
            r.owner=Some(("account-a".into(),"player-a".into(),1));r.game=Some(game);r.refresh_intents()?;
            let old=r.history_intent.token().unwrap().to_owned();
            r.owner=Some(("account-b".into(),"player-b".into(),2));
            assert!(r.history_game(&old,1).and_then(|g|g.discard_history(&id)).is_err());
            assert!(r.history_game(&old,2).and_then(|g|g.discard_history(&id)).is_err());
            r.owner=Some(("account-a".into(),"player-a".into(),3));r.refresh_intents()?;
            assert!(r.history_game(&old,3).and_then(|g|g.discard_history(&id)).is_err());
            assert_eq!(r.game.as_ref().unwrap().state(None)["history"][0]["observations"],1);
            let current=r.history_intent.token().unwrap().to_owned();
            r.history_game(&current,3)?.discard_history(&id)?;
            assert_eq!(r.game.as_ref().unwrap().state(None)["history"][0]["observations"],0);
            Ok(())
        }).await.unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn visible_match_and_post_refresh_game_intents_never_follow_replacement_context() {
        let temp = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        let root = temp.path().to_path_buf();
        actor
            .call(move |r| {
                r.associate(context(), 0, 0)?;
                r.game = Some(super::super::game::fixture(&root));
                r.refresh_intents()?;
                let token = r.game_intent.token().unwrap().to_owned();
                assert!(r.game_authority(&token, "session-b", 0).is_err());
                let (pinned, scope) = r.game_authority(&token, "session-a", 0)?;
                // This is the authority HTTP await: another explicit match choice wins meanwhile.
                let mut replacement = context();
                replacement.session_id = "session-b".into();
                replacement.attempt_id = Some("attempt-b".into());
                r.associate(replacement, 0, 0)?;
                assert!(r
                    .submit_game(
                        &token,
                        "session-a",
                        0,
                        pinned,
                        scope,
                        super::super::game::Action::Readback
                    )
                    .is_err());
                assert_eq!(r.context.as_ref().unwrap().0.session_id, "session-b");
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn delayed_manual_association_cannot_clear_or_replace_a_newer_selection() {
        let temp = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        actor
            .call(|r| {
                r.snapshot()?;
                let first = r.association_intent.token().unwrap().to_owned();
                let a = r.begin_association(&first, 0)?;
                r.snapshot()?;
                let second = r.association_intent.token().unwrap().to_owned();
                let b = r.begin_association(&second, 0)?;
                let mut selected = context();
                selected.session_id = "session-b".into();
                r.associate(selected, 0, b)?;
                assert!(r.associate(context(), 0, a).is_err());
                assert!(r.begin_association(&first, 0).is_err());
                assert_eq!(r.context.as_ref().unwrap().0.session_id, "session-b");
                assert_eq!(r.epoch.load(Ordering::Acquire), b);
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn a_runtime_error_only_raises_the_notice_when_saving_stops() {
        let temp = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        actor
            .call(|r| {
                r.error = Some(Failure::new("recording_failed"));
                Ok(())
            })
            .await
            .unwrap();
        actor
            .call(|r| {
                assert!(!r.saving_notice.shown);
                r.store()?.stop();
                Ok(())
            })
            .await
            .unwrap();
        actor
            .call(|r| {
                assert!(r.saving_notice.since.is_some());
                r.preferences.record = false;
                r.retry_saving(Instant::now() + Duration::from_secs(65));
                assert!(r.saving_notice.since.is_none());
                assert!(!r.store()?.is_recording());
                r.preferences.record = true;
                let now = Instant::now();
                r.retry_saving(now);
                r.retry_saving(now + Duration::from_secs(5));
                assert!(r.store()?.is_recording());
                assert!(r.saving_notice.since.is_none());
                assert!(!r.saving_notice.shown);
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }

    #[tokio::test]
    async fn unavailable_archive_keeps_preferences_visible_and_can_be_reopened() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("archive");
        let held = CaptureStore::open(root.clone(), Config::default()).unwrap();
        let actor = Actor::start(root, temp.path().join("prefs.json"), None).unwrap();
        let state = actor.call(|r| r.snapshot()).await.unwrap();
        assert_eq!(state["status"]["available"], false);
        assert_eq!(state["preferences"]["record"], true);
        assert!(actor
            .call(|r| Ok(r.saving_notice.since.is_some() && !r.saving_notice.shown))
            .await
            .unwrap());
        drop(held);
        actor
            .call(|r| {
                r.retry_saving(Instant::now() + Duration::from_secs(5));
                assert!(r.saving_notice.since.is_none());
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(
            actor.call(|r| r.snapshot()).await.unwrap()["status"]["available"],
            true
        );
        actor.join();
    }
    #[tokio::test]
    async fn restart_remembers_selection_but_never_restores_an_authorization_grant() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("archive");
        let prefs = temp.path().join("prefs.json");
        let actor = Actor::start(root.clone(), prefs.clone(), None).unwrap();
        actor.call(|r| r.associate(context(), 0, 0)).await.unwrap();
        let identity = actor.call(|r| Ok(r.recorder_id.clone())).await.unwrap();
        actor.join();
        let actor = Actor::start(root, prefs, None).unwrap();
        actor
            .call(move |r| {
                assert!(r.context.is_none());
                assert!(r
                    .remembered_context
                    .as_ref()
                    .unwrap()
                    .same_attempt(&context()));
                assert_eq!(r.recorder_id, identity);
                Ok(())
            })
            .await
            .unwrap();
        let stale = actor.epoch.load(Ordering::Acquire);
        let current = actor.invalidate();
        actor.clear_association(current).unwrap();
        assert!(actor
            .call(move |r| r.associate(context(), 0, stale))
            .await
            .is_err());
        assert!(actor
            .call(|r| Ok(r.context.is_none() && r.remembered_context.is_none()))
            .await
            .unwrap());
        actor.join();
    }
    #[tokio::test]
    async fn a_build_for_one_server_reads_nothing_kept_for_another() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("archive");
        let prefs = temp.path().join("config").join("prefs.json");
        // Left by a build from before servers were told apart.
        persist(
            &prefs.with_file_name("capture-context.json"),
            &Some(context()),
        )
        .unwrap();
        let old = temp.path().join("recording-upload");
        fs::create_dir(&old).unwrap();
        let start = |server: &str| {
            Actor::start_on(server.into(), root.clone(), prefs.clone(), None).unwrap()
        };
        let actor = start("test");
        actor
            .call(move |r| {
                assert!(r.remembered_context.is_none());
                assert!(r.upload_roots()?.iter().all(|dir| *dir != old));
                r.associate(context(), 0, 0)
            })
            .await
            .unwrap();
        actor.join();
        let remembered = |server: &str| {
            let actor = start(server);
            async move {
                let found = actor
                    .call(|r| Ok((r.remembered_context.is_some(), r.upload_roots()?)))
                    .await
                    .unwrap();
                actor.join();
                found
            }
        };
        let (live, live_uploads) = remembered("live").await;
        let (test, test_uploads) = remembered("test").await;
        assert!(!live && test);
        assert_ne!(live_uploads, test_uploads);
        assert!(temp.path().join("recording-upload").is_dir());
        assert!(prefs.with_file_name("capture-context.json").is_file());
    }
    #[tokio::test]
    async fn problems_end_with_the_app_or_once_civ_starts_again() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("archive");
        let prefs = temp.path().join("preferences.json");
        persist(
            &prefs,
            &Preferences {
                bridge_enabled: false,
                ..Default::default()
            },
        )
        .unwrap();
        fs::create_dir(&root).unwrap();
        // As an earlier build left it, to be shown for ever.
        fs::write(root.join("quality.json"), r#"["SourceUnavailable"]"#).unwrap();
        let actor = Actor::start(root, prefs, None).unwrap();
        actor
            .call(|r| {
                assert_eq!(r.snapshot()?["issues"], serde_json::json!([]));
                let civ = |r: &mut Recorder, running| {
                    let mut status = super::super::capture_options::Status::default();
                    status.running = Some(running);
                    r.capture_tick(status, now_ms());
                };
                civ(r, false);
                r.issues.push("SourceUnavailable".into());
                civ(r, false);
                assert_eq!(r.issues.len(), 1);
                civ(r, true);
                assert!(r.issues.is_empty());
                r.issues.push("SourceUnavailable".into());
                civ(r, true);
                civ(r, false);
                assert_eq!(r.issues.len(), 1);
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn the_overlay_stays_closed_until_the_player_turns_it_on() {
        let temp = tempfile::tempdir().unwrap();
        let prefs = temp.path().join("preferences.json");
        // Older versions wrote their own default into the preferences.
        fs::write(
            &prefs,
            r#"{"record":false,"overlay":true,"gameFolder":null}"#,
        )
        .unwrap();
        let start = || Actor::start(temp.path().join("archive"), prefs.clone(), None).unwrap();
        for chosen in [false, true] {
            let actor = start();
            actor
                .call(move |r| {
                    assert!(!r.preferences.record, "the rest is still read");
                    assert_eq!(r.snapshot()?["preferences"]["overlay"], chosen);
                    r.enable_overlay(true)
                })
                .await
                .unwrap();
            actor.join();
        }
    }
    #[tokio::test]
    async fn game_details_ignore_the_old_default_and_remember_each_servers_choice() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        let root = temp.path().join("archive");
        let prefs = temp.path().join("preferences.json");
        persist(&server_file(&prefs, "", "auto-upload.json"), &false).unwrap();
        persist(
            &prefs,
            &Preferences {
                auto_upload: false,
                save_folders: vec![source.clone()],
                bridge_enabled: false,
                ..Default::default()
            },
        )
        .unwrap();
        let start = |server: &str| {
            Actor::start_on(server.into(), root.clone(), prefs.clone(), None).unwrap()
        };
        // Tests are built for no server, which is what their queued saves are tagged with.
        let actor = start("");
        // A save nothing can read is queued like any other while upload is on.
        let saves = source.clone();
        let plays = move |r: &mut Recorder, name: &str, context: &CaptureContext| {
            r.associate(context.clone(), 0, r.epoch.load(Ordering::Acquire))?;
            passes(r, 3);
            let save = saves.join(format!("{name}.Civ6Save"));
            fs::write(save, format!("{name:-<20}")).unwrap();
            passes(r, 4);
            assert!(stored(r, name), "it is still saved on this computer");
            r.sort_saves(context)?;
            Ok::<_, Failure>(r.store()?.status()?.pending_uploads)
        };
        let mut match_context = context();
        match_context.save_window = Some(super::super::model::SaveWindow {
            after: 1,
            before: None,
        });
        actor
            .call(move |r| {
                assert!(r.preferences.auto_upload);
                assert_eq!(r.snapshot()?["preferences"]["autoUpload"], true);
                r.preferences(true, false, 30, None)?;
                assert_eq!(plays(r, "while-off", &match_context)?, 0);
                assert!(!r.upload_ready(&match_context));
                let hash = {
                    use sha2::{Digest, Sha256};
                    format!("{:x}", Sha256::digest(format!("{:-<20}", "while-off")))
                };
                // The match is linked to its saves all the same.
                assert_eq!(r.store()?.matches_for(&[hash], None)?, ["match-a"]);
                r.preferences(true, true, 30, None)?;
                assert!(plays(r, "once-on", &match_context)? > 0);
                r.preferences(true, false, 30, None)?;
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
        for (server, on) in [("other", true), ("", false)] {
            let actor = start(server);
            actor
                .call(move |r| {
                    assert_eq!(r.preferences.auto_upload, on);
                    Ok(())
                })
                .await
                .unwrap();
            actor.join();
        }
    }
    #[tokio::test]
    async fn completed_match_does_not_turn_later_practice_saves_into_contributions() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        let directory = source.clone();
        actor
            .call(move |r| {
                r.preferences(true, true, 30, Some(directory))?;
                r.associate(context(), 0, 1)
            })
            .await
            .unwrap();
        let now = now_ms();
        actor
            .call(move |r| {
                for _ in 0..4 {
                    r.store()?.scan_step(now, Budget::default())?;
                }
                Ok(())
            })
            .await
            .unwrap();
        fs::write(source.join("match.Civ6Save"), [1; 1024]).unwrap();
        actor
            .call(move |r| {
                for step in 1..30 {
                    r.store()?.scan_step(now + step * 1000, Budget::default())?;
                }
                assert_eq!(r.store()?.status()?.pending_uploads, 1);
                let mut completed = context();
                completed.phase = Some("reported".into());
                r.associate(completed, 0, 1)?;
                for step in 30..34 {
                    r.store()?.scan_step(now + step * 1000, Budget::default())?;
                }
                Ok(())
            })
            .await
            .unwrap();
        fs::write(source.join("practice.Civ6Save"), [2; 1024]).unwrap();
        actor
            .call(move |r| {
                for step in 34..64 {
                    r.store()?.scan_step(now + step * 1000, Budget::default())?;
                }
                assert_eq!(r.store()?.status()?.pending_uploads, 1);
                assert_eq!(r.store()?.status()?.artifacts, 2);
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn cloned_routes_share_one_actor_and_restart_preserves_opt_in() {
        let temp = tempfile::tempdir().unwrap();
        let prefs = temp.path().join("preferences.json");
        let root = temp.path().join("archive");
        let actor = Actor::start(root.clone(), prefs.clone(), None).unwrap();
        let route = actor.clone();
        actor
            .call(|r| r.preferences(true, false, 7, None))
            .await
            .unwrap();
        let state = route.call(|r| r.snapshot()).await.unwrap();
        assert_eq!(state["status"]["recording"], true);
        assert_eq!(state["preferences"]["retentionDays"], 7);
        actor.join();
        let restarted = Actor::start(root, prefs, None).unwrap();
        assert_eq!(
            restarted.call(|r| r.snapshot()).await.unwrap()["status"]["recording"],
            true
        );
        restarted.join();
    }
    #[cfg(windows)]
    #[tokio::test]
    async fn the_game_connection_stays_on_and_says_why_it_cannot_open() {
        let temp = tempfile::tempdir().unwrap();
        let civ = temp.path().join("civ");
        let binaries = civ.join("Base/Binaries/Win64Steam");
        fs::create_dir_all(&binaries).unwrap();
        fs::write(binaries.join("CivilizationVI.exe"), b"").unwrap();
        let key = super::super::game::Game::scope_key(
            &binaries.join("CivilizationVI.exe").canonicalize().unwrap(),
            Some("account-a"),
        );
        let evidence = temp.path().join("game-bridge").join(key).join("evidence");
        fs::create_dir_all(&evidence).unwrap();
        let unreadable = evidence.join(format!("{}.json", "a".repeat(64)));
        fs::write(&unreadable, b"{}").unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        actor
            .call(move |r| {
                r.preferences.game_folder = Some(civ);
                r.enable_game(false, false)?;
                r.set_owner("account-a".into(), "player-a".into(), 1)?;
                r.enable_game(true, false)?;
                assert!(r.preferences.bridge_enabled);
                assert_eq!(r.game_state()["error"]["code"], "evidence_invalid");
                fs::remove_file(&unreadable).unwrap();
                r.set_owner("account-a".into(), "player-a".into(), 1)?;
                assert!(r.game_state()["error"].is_null());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn cancellation_does_not_run_queued_mutation_and_queue_is_bounded() {
        let temp = tempfile::tempdir().unwrap();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("prefs.json"),
            None,
        )
        .unwrap();
        let (release, wait) = mpsc::channel();
        let (started, running) = mpsc::channel();
        actor
            .sender
            .try_send(Box::new(move |_| {
                started.send(()).unwrap();
                wait.recv().unwrap();
            }))
            .unwrap();
        running.recv().unwrap();
        let (reply, result) = oneshot::channel::<()>();
        drop(result);
        actor
            .sender
            .try_send(Box::new(move |r| {
                if !reply.is_closed() {
                    r.preferences.record = false;
                }
            }))
            .unwrap();
        let (drained, drain) = mpsc::channel();
        for _ in 0..15 {
            let drained = drained.clone();
            actor
                .sender
                .try_send(Box::new(move |_| {
                    drained.send(()).unwrap();
                }))
                .unwrap();
        }
        assert!(actor.sender.try_send(Box::new(|_| {})).is_err());
        release.send(()).unwrap();
        for _ in 0..15 {
            drain.recv().unwrap();
        }
        assert!(actor.call(|r| Ok(r.preferences.record)).await.unwrap());
        actor.join();
    }
}
