//! Where the games are kept and for how long, and the work on them that waits for Civ to close.
use super::{
    actor::Recorder,
    civ_logs::CivLogs,
    components::Busy,
    model::{load, persist, CaptureContext, Preferences},
    Companion, Failure, Result,
};
use civup_native::Packed;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    cell::Cell,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};

pub(super) const FILE: &str = "storage.json";
/// The same settings beside the games, in case the file above is lost.
const COPY: &str = "storage-copy.json";
const SIZES_GB: [u16; 4] = [2, 5, 10, 20];
const MOVE_LOG: &str = "archive-move.jsonl";
const DATABASE: &str = "capture.sqlite3";
/// The folder made for the games in the one a player picks.
const FOLDER: &str = "CivUp games";
const RETRY: Duration = Duration::from_secs(300);
const PACK_PAUSE: Duration = Duration::from_secs(30);
/// Civ writes its logs until it closes, a while after the last save.
const LOGS_AFTER_SAVE_MS: u64 = 20 * 60_000;
const LOGS_BEFORE_SAVE_MS: u64 = 10 * 60_000;

/// Kept apart from the preferences, which an older CivUp resets if they hold anything new.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Storage {
    /// Where the games are, when not in the app's own folder.
    pub folder: Option<PathBuf>,
    #[serde(rename = "sizeGb")]
    pub size_gb: u16,
    /// CivUp never removes a game by itself.
    #[serde(rename = "keepForever", alias = "keep_forever")]
    pub keep_forever: bool,
    /// The new folder the games are being moved to.
    pub moving: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    clearing: Option<PathBuf>,
    /// Where the games were before the last move. CivUp leaves it as it was.
    #[serde(default, rename = "oldFolder")]
    pub old_folder: Option<PathBuf>,
    /// The settings could not be read for sure, so every game stays until the player chooses.
    #[serde(default)]
    pub unsure: bool,
    #[serde(default)]
    pub choose: bool,
}

impl Default for Storage {
    fn default() -> Self {
        Self {
            folder: None,
            size_gb: SIZES_GB[0],
            keep_forever: false,
            moving: None,
            clearing: None,
            old_folder: None,
            unsure: false,
            choose: false,
        }
    }
}

impl Storage {
    pub(super) fn doubted(self) -> Self {
        Self {
            keep_forever: true,
            unsure: true,
            choose: false,
            ..self
        }
    }

    /// What a settings file says, when all of it can be read.
    pub fn stored(file: &Path) -> Option<Self> {
        let stored = load::<Self>(file, 32 * 1024)?;
        let stored = if stored.unsure {
            stored.doubted()
        } else if stored.choose {
            Self {
                keep_forever: true,
                ..stored
            }
        } else {
            stored
        };
        SIZES_GB.contains(&stored.size_gb).then_some(stored)
    }

    /// The settings to run with, and whether this install has never kept games before. Call it
    /// before anything of this start is written.
    pub fn read(preferences_file: &Path, default_root: &Path) -> (Self, bool) {
        let file = preferences_file.with_file_name(FILE);
        let copy = default_root.join(COPY);
        let used = preferences_file.try_exists().unwrap_or(true)
            || preferences_file
                .with_file_name("recorder-identity.json")
                .exists()
            || default_root.join(DATABASE).exists()
            || copy.exists();
        // Read as written too: a missing number of days is filled in on reading.
        let days = load::<Preferences>(preferences_file, 32 * 1024)
            .is_some_and(|read| read.validate().is_ok())
            && load::<Value>(preferences_file, 32 * 1024)
                .is_some_and(|read| read.get("retentionDays").is_some());
        let storage = match Self::stored(&file) {
            // How many days games stay is in the preferences.
            Some(stored) if !days && (!stored.keep_forever || stored.choose) => stored.doubted(),
            Some(stored) => stored,
            None if !used && !file.exists() => return (Self::default(), true),
            None if days && !file.exists() && !copy.exists() => Self {
                choose: true,
                keep_forever: true,
                ..Self::default()
            },
            None => Self {
                folder: Self::stored(&copy).and_then(|copy| copy.folder),
                ..Self::default()
            }
            .doubted(),
        };
        (storage, false)
    }

    pub fn bytes(&self) -> u64 {
        if self.keep_forever {
            i64::MAX as u64
        } else {
            u64::from(self.size_gb) << 30
        }
    }
}

struct Clearing {
    thread: thread::JoinHandle<civup_native::Result<()>>,
    stop: Arc<AtomicBool>,
    target: PathBuf,
}

struct Deletion {
    old: PathBuf,
    thread: thread::JoinHandle<civup_native::Result<()>>,
    reply: tokio::sync::oneshot::Sender<Result<()>>,
    cancel: Arc<AtomicBool>,
}

#[derive(Default)]
pub(super) struct Work {
    deleting: Option<Deletion>,
    clearing: Option<Clearing>,
    packing: Option<(
        thread::JoinHandle<civup_native::Result<Packed>>,
        Arc<AtomicBool>,
    )>,
    pub pack_at: Option<Instant>,
    /// The thread copying the games to a new folder. It holds the store until it is done.
    pub moving: Option<
        thread::JoinHandle<(
            civup_native::CaptureStore,
            civup_native::Result<civup_native::ArchiveCopy>,
        )>,
    >,
    /// What the store last said, shown while a move holds it.
    pub before_move: Option<civup_native::Status>,
    pub interrupted: bool,
    old_size: std::cell::OnceCell<u64>,
    move_at: Option<Instant>,
    move_error: Option<&'static str>,
    /// The game Civ's logs were last read into, and its newest save then.
    logged: Option<(i64, u64)>,
    picked_up: bool,
}

impl Work {
    pub(super) fn processing(&self) -> bool {
        self.deleting.is_some()
            || self.clearing.is_some()
            || self.moving.is_some()
            || self.packing.is_some()
    }
}

/// Tests must not pause for a real game open on this computer.
fn civ_running() -> Option<bool> {
    if cfg!(test) {
        return Some(false);
    }
    super::capture_options::running()
}

fn move_code(error: &civup_native::Error) -> &'static str {
    eprintln!("[companion:archive] {error:?}");
    match error {
        civup_native::Error::StorageFull => "storage_full",
        civup_native::Error::Io(e) if e.kind() == std::io::ErrorKind::StorageFull => "storage_full",
        _ => "storage_failed",
    }
}

/// Makes a new folder for the games inside a picked one.
fn new_folder(picked: &Path) -> Result<PathBuf> {
    for n in 1..1000 {
        let name = match n {
            1 => FOLDER.to_owned(),
            _ => format!("{FOLDER} {n}"),
        };
        let folder = picked.join(name);
        match fs::create_dir(&folder) {
            Ok(()) => return Ok(folder),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => break,
        }
    }
    Err(Failure::new("invalid_folder"))
}

impl Recorder {
    pub(super) fn persist_storage(&mut self, next: Storage) -> Result<()> {
        persist(&self.preferences_file.with_file_name(FILE), &next)?;
        if self.storage.old_folder != next.old_folder {
            self.work.old_size.take();
        }
        self.storage = next;
        if let Err(error) = persist(&self.default_root.join(COPY), &self.storage) {
            eprintln!("[companion:archive] {error:?}");
        }
        Ok(())
    }

    /// Writes down what this start found, so that the next one finds the same.
    pub(super) fn keep_settings(&mut self, new: bool) -> Result<()> {
        let file = self.preferences_file.with_file_name(FILE);
        if new {
            persist(&self.preferences_file, &self.preferences)?;
        }
        // A file that is there and can't be read stays as it is.
        if Storage::stored(&file).is_some() || !file.exists() {
            self.persist_storage(self.storage.clone())?;
        }
        Ok(())
    }

    /// Keeps every game until the player chooses again.
    pub(super) fn doubt(&mut self) -> Result<()> {
        let next = self.storage.clone().doubted();
        self.budget = next.bytes();
        self.persist_storage(next)
    }

    pub fn set_storage(&mut self, size_gb: u16, keep_forever: bool) -> Result<()> {
        if !SIZES_GB.contains(&size_gb) {
            return Err(Failure::new("invalid_preferences"));
        }
        if !keep_forever && (self.storage.keep_forever || size_gb < self.storage.size_gb) {
            self.store()?.check_limits(true)?;
        }
        // The days go with the choice: without them it would be asked for again.
        self.save_preferences()?;
        self.persist_storage(Storage {
            size_gb,
            keep_forever,
            unsure: false,
            choose: false,
            ..self.storage.clone()
        })?;
        self.budget = self.storage.bytes();
        if let Some(store) = &mut self.store {
            store.set_limit(self.budget);
        }
        self.forget_full();
        Ok(())
    }

    /// Whether the chosen folder can be opened. A missing drive must not start an empty archive.
    pub(super) fn archive_present(&self) -> bool {
        self.storage.folder.is_none() || self.root.join(DATABASE).is_file()
    }

    /// Opens the store again once what stopped it is gone.
    pub(super) fn follow_folder(&mut self) {
        if self.store.is_some() && !self.archive_present() {
            self.store = None;
            self.error = Some(Failure::new("archive_missing"));
        }
        if self.store.is_none() {
            if let Err(error) = self.reopen() {
                self.error = Some(error);
            }
        }
    }

    pub(super) fn follow_logs_folder(&mut self) {
        if self.app.is_some() {
            self.civ_logs = CivLogs::default_source()
                .map(|source| CivLogs::new(source, self.root.join("logs")));
        }
    }

    /// The app's own data folder, where going back puts the games.
    fn own_folder(&self) -> Result<&Path> {
        self.default_root
            .parent()
            .ok_or_else(|| Failure::new("storage_failed"))
    }

    /// Makes a new folder in a picked one and starts moving the games there. None goes back to
    /// the app's own.
    pub fn move_archive(&mut self, picked: Option<PathBuf>) -> Result<()> {
        if self.storage.moving.is_some()
            || self.storage.clearing.is_some()
            || self.work.deleting.is_some()
        {
            return Err(Failure::new("recorder_busy"));
        }
        if picked.is_none() && self.root == self.default_root {
            return Ok(());
        }
        let invalid = || Failure::new("invalid_folder");
        let picked = match picked {
            Some(picked) if picked.is_absolute() && picked.is_dir() => picked,
            Some(_) => return Err(invalid()),
            None => self.own_folder()?.to_owned(),
        };
        let whole = |path: &Path| dunce::canonicalize(path).unwrap_or_else(|_| path.to_owned());
        let (picked, current) = (whole(&picked), whole(&self.root));
        // The games are there already.
        let there = current.parent() == Some(&picked)
            && current
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(FOLDER));
        if there || picked == current {
            return Ok(());
        }
        let saves = &self.preferences.save_folders;
        if picked.starts_with(&current) || saves.iter().any(|f| picked.starts_with(whole(f))) {
            return Err(invalid());
        }
        let target = new_folder(&picked)?;
        self.persist_storage(Storage {
            moving: Some(target),
            ..self.storage.clone()
        })?;
        self.halt.store(false, Ordering::Release);
        (self.work.move_at, self.work.move_error) = (None, None);
        Ok(())
    }

    pub fn cancel_move(&mut self) -> Result<()> {
        self.halt.store(true, Ordering::Release);
        // A move that finished first stays finished.
        self.finish_move();
        self.halt.store(false, Ordering::Release);
        let mut next = self.storage.clone();
        let Some(target) = next.moving.take() else {
            return Ok(());
        };
        if self.work.interrupted || self.work.clearing.is_some() {
            next.clearing = Some(target.clone());
        }
        self.persist_storage(next)?;
        self.work.interrupted = false;
        if self.storage.clearing.is_none() {
            let _ = fs::remove_dir(target);
        }
        (self.work.move_at, self.work.move_error) = (None, None);
        Ok(())
    }

    fn clear_step(&mut self, closed: bool) {
        if let Some(job) = &self.work.clearing {
            if !closed {
                job.stop.store(true, Ordering::Release);
            }
            if !job.thread.is_finished() {
                return;
            }
            let job = self.work.clearing.take().unwrap();
            match job.thread.join() {
                Ok(Ok(())) => {
                    if self.storage.clearing.as_ref() == Some(&job.target) {
                        if let Err(e) = self.persist_storage(Storage {
                            clearing: None,
                            ..self.storage.clone()
                        }) {
                            self.error = Some(e);
                            return;
                        }
                    }
                    let _ = fs::remove_file(self.preferences_file.with_file_name(MOVE_LOG));
                    self.work.interrupted = false;
                    self.changed();
                }
                Ok(Err(civup_native::Error::ExportCancelled)) => {}
                _ => self.move_failed("storage_failed"),
            }
            return;
        }
        if !closed || self.work.move_at.is_some_and(|at| Instant::now() < at) {
            return;
        }
        let Some(target) = self
            .storage
            .clearing
            .clone()
            .or_else(|| self.storage.moving.clone())
        else {
            return;
        };
        let source = self.root.clone();
        let halt = self.halt.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let path = target.clone();
        let journal = self.preferences_file.with_file_name(MOVE_LOG);
        let thread = thread::spawn(move || {
            let last = Cell::new(None::<Instant>);
            civup_native::quietly(|| {
                let tracked = journal.try_exists()?.then_some(journal.as_path());
                civup_native::clear_tracked_copy(&source, &path, tracked, &|| {
                    if stopped.load(Ordering::Acquire) || halt.load(Ordering::Acquire) {
                        return true;
                    }
                    if last
                        .get()
                        .is_none_or(|t| t.elapsed() >= Duration::from_millis(100))
                    {
                        last.set(Some(Instant::now()));
                        if civ_running() != Some(false) {
                            stopped.store(true, Ordering::Release);
                            return true;
                        }
                    }
                    false
                })
            })
        });
        self.work.clearing = Some(Clearing {
            target,
            thread,
            stop,
        });
    }

    pub(super) fn finish_clearing(&mut self) {
        if let Some(job) = self.work.clearing.take() {
            job.stop.store(true, Ordering::Release);
            let _ = job.thread.join();
        }
    }
    /// Starts moving the games once Civ is closed and nothing else is using them.
    pub(super) fn move_step(&mut self, closed: bool, free: bool) {
        if self.work.interrupted || self.storage.clearing.is_some() || self.work.clearing.is_some()
        {
            self.clear_step(closed);
            return;
        }
        if let Some(thread) = &self.work.moving {
            if thread.is_finished() {
                self.finish_move();
            }
            return;
        }
        if !closed || !free || self.work.move_at.is_some_and(|at| Instant::now() < at) {
            return;
        }
        let (Some(target), true) = (self.storage.moving.clone(), self.store.is_some()) else {
            return;
        };
        if let Err(code) = self.start_move(target) {
            self.move_failed(code);
        }
        self.changed();
    }

    /// Hands the store to a thread that copies everything, so that nothing else can use the games
    /// meanwhile. The old folder is never changed.
    fn start_move(&mut self, target: PathBuf) -> std::result::Result<(), &'static str> {
        let failed = "storage_failed";
        // Something in the folder that is not from this move stays there, and a new one is made.
        let empty = |folder: &Path| fs::read_dir(folder).is_ok_and(|mut e| e.next().is_none());
        let target = match fs::create_dir(&target) {
            Ok(()) => target,
            Err(_) if empty(&target) => target,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let next = new_folder(target.parent().ok_or(failed)?).map_err(|_| failed)?;
                self.persist_storage(Storage {
                    moving: Some(next.clone()),
                    ..self.storage.clone()
                })
                .map_err(|_| failed)?;
                next
            }
            Err(_) => return Err(failed),
        };
        let Some(store) = self.store.take() else {
            return Ok(());
        };
        self.work.interrupted = false;
        self.work.before_move = store.status().ok();
        let halt = self.halt.clone();
        let journal = self.preferences_file.with_file_name(MOVE_LOG);
        self.work.moving = Some(thread::spawn(move || {
            let looked = Cell::new((Instant::now(), false));
            let stop = || {
                let (at, mut civ) = looked.get();
                if at.elapsed() >= Duration::from_millis(200) {
                    civ = civ_running() == Some(true);
                    looked.set((Instant::now(), civ));
                }
                civ || halt.load(Ordering::Acquire)
            };
            let copied = civup_native::quietly(|| {
                store.copy_tracked(&target, &stop, Some(fs::File::create_new(journal)?))
            });
            (store, copied)
        }));
        Ok(())
    }

    /// Waits for a copy, and switches over to a checked one.
    pub(super) fn finish_move(&mut self) {
        let Some(thread) = self.work.moving.take() else {
            return;
        };
        self.work.before_move = None;
        let done = match thread.join() {
            // The store is held until the new folder is saved.
            Ok((_held, Ok(copy))) => {
                if self.halt.load(Ordering::Acquire)
                    || self.app.is_some() && civ_running() != Some(false)
                {
                    copy.discard();
                    Ok(())
                } else {
                    self.use_new_folder().inspect_err(|_| copy.discard())
                }
            }
            Ok((_, Err(civup_native::Error::InUse))) => Ok(()),
            // Civ started, or the move was given up.
            Ok((_, Err(civup_native::Error::ExportCancelled))) => Ok(()),
            Ok((_, Err(error))) => Err(move_code(&error)),
            Err(_) => Err("storage_failed"),
        };
        let _ = fs::remove_file(self.preferences_file.with_file_name(MOVE_LOG));
        if let Err(code) = done {
            self.move_failed(code);
        }
        if let Err(error) = self.reopen() {
            self.error = Some(error);
        }
        self.changed();
    }

    fn use_new_folder(&mut self) -> std::result::Result<(), &'static str> {
        let Some(target) = self.storage.moving.clone() else {
            return Ok(());
        };
        let old = self.root.clone();
        self.persist_storage(Storage {
            folder: Some(target.clone()),
            moving: None,
            old_folder: Some(old),
            ..self.storage.clone()
        })
        .map_err(|_| "storage_failed")?;
        self.root = target;
        self.work.move_error = None;
        self.follow_logs_folder();
        Ok(())
    }

    fn move_failed(&mut self, code: &'static str) {
        self.work.move_error = Some(code);
        self.work.move_at = Some(Instant::now() + RETRY);
    }

    fn changed(&self) {
        if let Some(app) = &self.app {
            let _ = app.emit("companion-changed", json!({}));
        }
    }

    pub(super) fn storage_state(&self) -> Value {
        let own = self.own_folder().ok().map(dunce::canonicalize);
        let own = own.and_then(|own| own.ok());
        let custom = self.storage.folder.as_deref();
        let custom = custom.is_some_and(|folder| folder.parent() != own.as_deref());
        let old = self
            .storage
            .old_folder
            .as_ref()
            .filter(|old| old.join(DATABASE).is_file());
        json!({"sizeGb": self.storage.size_gb, "keepForever": self.storage.keep_forever,
            "choose": self.storage.choose, "unsure": self.storage.unsure, "custom": custom, "movingTo": self.storage.moving,
            "waiting":self.storage.moving.as_ref().filter(|_| self.work.moving.is_none()).and_then(|_|self.waiting()),
            "oldFolder": old,"deletingOldCopy":self.work.deleting.is_some(),
            "oldFolderBytes":old.and_then(|path| self.work.old_size.get().copied().or_else(||{if self.work.deleting.is_some(){return None;} let size=civup_native::old_folder_bytes(path).ok()?;let _=self.work.old_size.set(size);Some(size)})),
            "moveError": self.work.move_error})
    }

    fn waiting(&self) -> Option<&'static str> {
        if self.cadence.running() != Some(false) {
            return Some("civ");
        }
        if self.work.packing.is_some() {
            return Some("packing");
        }
        let idle = self.app.as_ref().is_none_or(|app| {
            app.try_state::<Companion>().is_some_and(|state| {
                !state.upload_busy.load(Ordering::Acquire)
                    && !state.analysis_busy.load(Ordering::Acquire)
                    && !state.recording_dialog_busy.load(Ordering::Acquire)
            })
        });
        (!idle
            || self.work.logged.is_some()
            || self.store.is_none()
            || self.practice.rebuilding()
            || !self.practice.analysing.keys().0.is_empty())
        .then_some("busy")
    }

    fn start_delete(
        &mut self,
        old: PathBuf,
        guards: Vec<Busy>,
    ) -> Result<tokio::sync::oneshot::Receiver<Result<()>>> {
        if self.work.deleting.is_some()
            || self.storage.moving.is_some()
            || self.storage.old_folder.as_ref() != Some(&old)
        {
            return Err(Failure::new("recorder_busy"));
        }
        let job = self.store()?.old_copy_job(&old)?;
        let (reply, receiver) = tokio::sync::oneshot::channel();
        let halt = self.halt.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let stopped = cancel.clone();
        let thread = thread::spawn(move || {
            let _guards = guards;
            let checked = Cell::new(None::<Instant>);
            let stop = || {
                if stopped.load(Ordering::Acquire) || halt.load(Ordering::Acquire) {
                    return true;
                }
                if checked
                    .get()
                    .is_some_and(|at| at.elapsed() < Duration::from_millis(100))
                {
                    return false;
                }
                let running = civ_running() != Some(false);
                if running {
                    stopped.store(true, Ordering::Release);
                }
                checked.set(Some(Instant::now()));
                running
            };
            civup_native::quietly(|| job.run(stop))
        });
        self.work.deleting = Some(Deletion {
            old,
            thread,
            reply,
            cancel,
        });
        self.changed();
        Ok(receiver)
    }

    pub(super) fn delete_step(&mut self, closed: bool, shutdown: bool) {
        let Some(job) = &self.work.deleting else {
            return;
        };
        if !closed {
            job.cancel.store(true, Ordering::Release);
        }
        if !shutdown && !job.thread.is_finished() {
            return;
        }
        let Some(job) = self.work.deleting.take() else {
            return;
        };
        self.work.old_size.take();
        let result = match job.thread.join() {
            Ok(Ok(())) if self.storage.old_folder.as_ref() == Some(&job.old) => self
                .persist_storage(Storage {
                    old_folder: None,
                    ..self.storage.clone()
                }),
            Ok(Err(
                civup_native::Error::InUse
                | civup_native::Error::AlreadyOpen
                | civup_native::Error::ExportCancelled,
            )) => Err(Failure::new("recorder_busy")),
            Ok(Err(e)) => Err(Failure::diagnostic("old_copy_differs", e)),
            _ => Err(Failure::new("storage_failed")),
        };
        let _ = job.reply.send(result);
        self.changed();
    }
    pub(super) fn archive_step(&mut self) {
        let closed = self.cadence.running() == Some(false);
        self.delete_step(closed, false);
        if self.work.deleting.is_none() {
            self.pack_step(closed);
        }
        self.move_step(closed, self.waiting().is_none());
    }

    pub(super) fn finish_packing(&mut self) {
        if let Some((job, stop)) = self.work.packing.take() {
            stop.store(true, Ordering::Release);
            if let (Ok(Ok(done)), Some(store)) = (job.join(), &mut self.store) {
                if let Err(error) = store.packed(done) {
                    eprintln!("[companion:archive] {error:?}");
                }
            }
        }
    }

    /// Packs one game's saves and logs at a time, and stops between saves once Civ starts.
    pub(super) fn pack_step(&mut self, closed: bool) {
        if let Some((job, stop)) = &self.work.packing {
            if !closed {
                stop.store(true, Ordering::Release);
            }
            if !job.is_finished() {
                return;
            }
            let done = self.work.packing.take().map(|(job, _)| job.join());
            let stored = match (done, &mut self.store) {
                (Some(Ok(Ok(done))), Some(store)) => store.packed(done),
                (Some(Ok(Err(error))), _) => Err(error),
                _ => return,
            };
            self.work.pack_at = None;
            if let Err(error) = stored {
                eprintln!("[companion:archive] {error:?}");
                self.work.pack_at = Some(Instant::now() + RETRY);
            }
            self.changed();
            return;
        }
        if !closed
            || self.work.logged.is_some()
            || self.storage.moving.is_some() && self.work.move_error.is_none()
            || self.work.pack_at.is_some_and(|at| Instant::now() < at)
        {
            return;
        }
        self.work.pack_at = Some(Instant::now() + PACK_PAUSE);
        if self.store.is_none() {
            return;
        }
        let Ok(Some(keep)) = self.keep() else {
            return;
        };
        match self.store.as_mut().map(|store| store.pack_job(&keep)) {
            Some(Ok(Some(job))) => {
                let stop = Arc::new(AtomicBool::new(false));
                let stopped = stop.clone();
                self.work.packing = Some((thread::spawn(move || job.run(&stopped)), stop));
            }
            Some(Err(error)) => eprintln!("[companion:archive] {error:?}"),
            _ => {}
        }
    }

    /// Reads Civ's logs into the game being played.
    pub(super) fn collect_logs(&mut self) {
        let Some(logs) = &self.civ_logs else {
            return;
        };
        let playing = self
            .list
            .playing
            .filter(|_| self.preferences.record)
            .and_then(|_| self.store.as_ref()?.newest_game().ok()?);
        // Missing logs only leave charts unavailable; they never stop the recording.
        if let Some((game, at)) = playing {
            // A new save shows the logs are this game's even where Civ started them over.
            let follow = self.work.logged == Some((game, at));
            if logs
                .collect(game, self.list.civ_since.unwrap_or(0), follow)
                .is_ok()
            {
                self.work.logged = Some((game, at));
            }
        } else if let Some((game, _)) = self.work.logged.take() {
            let _ = logs.collect(game, 0, true);
        }
    }

    /// Civ's logs outlive it, so a game CivUp was not open for can still have them.
    pub(super) fn pick_up_logs(&mut self) {
        if self.work.picked_up || self.reading_saves() {
            return;
        }
        match self.cadence.running() {
            Some(false) => self.work.picked_up = true,
            running => {
                self.work.picked_up = running == Some(true);
                return;
            }
        }
        let (Some(logs), Some(store)) = (&self.civ_logs, &self.store) else {
            return;
        };
        let Ok(Some((game, at))) = store.newest_game() else {
            return;
        };
        let Some(written) = logs.written() else {
            return;
        };
        // Later ones are of a game with no save here.
        if !self.preferences.record
            || written > at.saturating_add(LOGS_AFTER_SAVE_MS)
            || logs.read_at(game).is_some_and(|read| read >= written)
        {
            return;
        }
        let first = store
            .game_saves(game)
            .ok()
            .and_then(|saves| saves.last().map(|save| save.at))
            .unwrap_or(at);
        let _ = logs.collect(game, first.saturating_sub(LOGS_BEFORE_SAVE_MS), false);
    }

    /// The game holding the saves of a linked match.
    fn attempt_game(&self, context: &CaptureContext) -> Option<i64> {
        self.store
            .as_ref()?
            .attempt_game(context.attempt_id.as_deref()?)
            .ok()?
    }

    /// Civ's logs for a recording, with each file's length fixed now so later copying can't change the bundle.
    pub fn log_inputs(&mut self, context: &CaptureContext) -> Result<Vec<(String, fs::File, u64)>> {
        self.index_step();
        let Some(game) = self.attempt_game(context) else {
            return Ok(Vec::new());
        };
        // A match still being played is read up to now.
        let live = self.context.as_ref().filter(|(live, _)| {
            self.preferences.record
                && live.phase.as_deref() == Some("active")
                && live.attempt_id == context.attempt_id
        });
        let current = self.capture.running != Some(true) || self.list.playing == Some(game);
        let newest = self.store.as_ref().and_then(|s| s.newest_game().ok()?);
        if let (Some((live, _)), Some(logs), true) = (
            live,
            &self.civ_logs,
            current && newest.is_some_and(|(newest, _)| newest == game),
        ) {
            let after = live.save_window.as_ref().map_or(0, |window| window.after);
            let _ = logs.collect(game, after, false);
        }
        let Some(logs) = &self.civ_logs else {
            return Ok(Vec::new());
        };
        Ok(logs
            .entries(game)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(name, file)| {
                let len = file.metadata().ok()?.len();
                Some((name, file, len))
            })
            .collect())
    }

    pub fn log_summary(&self, context: &CaptureContext) -> Value {
        match (&self.civ_logs, self.attempt_game(context)) {
            (Some(logs), Some(game)) => logs.summary(game),
            _ => json!({"status": "unavailable"}),
        }
    }
}

#[tauri::command]
pub async fn companion_delete_old_copy(app: tauri::AppHandle) -> Result<Value> {
    {
        let state = app.state::<Companion>();
        let _admission = state.lifecycle.enter()?;
        let done = state
            .actor
            .call(|r| {
                let Some(old) = r.storage.old_folder.clone() else {
                    return Ok(None);
                };
                if r.storage.moving.is_some() || r.waiting().is_some() {
                    return Err(Failure::new("recorder_busy"));
                }
                let busy = || Failure::new("recorder_busy");
                let app = r.app.as_ref().ok_or_else(busy)?;
                let state = app.state::<Companion>();
                let _guards = [
                    &state.upload_busy,
                    &state.analysis_busy,
                    &state.recording_dialog_busy,
                ]
                .map(|flag| Busy::admitted(flag, &state.lifecycle).map_err(|_| busy()))
                .into_iter()
                .collect::<Result<Vec<_>>>()?;
                r.start_delete(old, _guards).map(Some)
            })
            .await?;
        if let Some(done) = done {
            done.await.map_err(|_| Failure::new("recorder_stopped"))??;
        }
        state.actor.notify();
    }
    super::companion_state(app).await
}

#[tauri::command]
pub async fn companion_storage_preview(
    app: tauri::AppHandle,
    days: Option<u16>,
    size_gb: Option<u16>,
) -> Result<Value> {
    if days.is_none() && size_gb.is_none()
        || days.is_some_and(|d| !(1..=365).contains(&d))
        || size_gb.is_some_and(|s| !SIZES_GB.contains(&s))
    {
        return Err(Failure::new("invalid_preferences"));
    }
    app.state::<Companion>()
        .actor
        .call(move |r| {
            let keep = r
                .protected(true)?
                .ok_or_else(|| Failure::new("recorder_busy"))?;
            let oldest =
                days.map(|d| super::model::now_ms().saturating_sub(u64::from(d) * 86_400_000));
            let size = size_gb.map(|s| u64::from(s) << 30);
            let (games, bytes) = r
                .store()?
                .preview(oldest, size, &keep)
                .map_err(|e| match e {
                    civup_native::Error::ArchiveNotReady => Failure::from(e),
                    _ => Failure::diagnostic("storage_failed", e),
                })?;
            Ok(json!({"games":games,"bytes":bytes}))
        })
        .await
}

#[tauri::command]
pub async fn companion_set_storage(
    app: tauri::AppHandle,
    size_gb: u16,
    keep_forever: bool,
) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    state
        .actor
        .call(move |r| r.set_storage(size_gb, keep_forever))
        .await?;
    state.actor.notify();
    Ok(())
}

/// Asks for a folder, or goes back to the app's own. False when nothing was picked.
#[tauri::command]
pub async fn companion_move_archive(app: tauri::AppHandle, reset: bool) -> Result<bool> {
    let state = app.state::<Companion>();
    let picked = if reset {
        None
    } else {
        let _dialog = Busy::admitted(&state.recording_dialog_busy, &state.lifecycle)
            .map_err(|_| Failure::new("recorder_busy"))?;
        match rfd::AsyncFileDialog::new().pick_folder().await {
            Some(folder) => Some(folder.path().to_owned()),
            None => return Ok(false),
        }
    };
    let _admission = state.lifecycle.enter()?;
    state.actor.call(move |r| r.move_archive(picked)).await?;
    state.actor.notify();
    Ok(true)
}

#[tauri::command]
pub async fn companion_cancel_archive_move(app: tauri::AppHandle) -> Result<()> {
    let state = app.state::<Companion>();
    let _admission = state.lifecycle.enter()?;
    // Read by a move that is copying, before the recorder gets to the rest.
    state.actor.halt.store(true, Ordering::Release);
    state.actor.call(|r| r.cancel_move()).await?;
    state.actor.notify();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::companion::actor::Actor;
    use crate::companion::model::now_ms;
    use sha2::{Digest, Sha256};

    fn start(temp: &Path) -> Actor {
        let saves = temp.join("saves");
        fs::create_dir_all(&saves).unwrap();
        let preferences = temp.join("prefs.json");
        persist(
            &preferences,
            &Preferences {
                save_folders: vec![saves],
                auto_upload: false,
                bridge_enabled: false,
                ..Default::default()
            },
        )
        .unwrap();
        Actor::start(temp.join("archive"), preferences, None).unwrap()
    }

    /// Writes a save and records it into a game.
    fn save(r: &mut Recorder, temp: &Path, name: &str) -> String {
        let text = format!("{name:-<2000}");
        let hash = format!("{:x}", Sha256::digest(&text));
        fs::write(temp.join(format!("saves/{name}.Civ6Save")), &text).unwrap();
        until(r, |r| {
            r.scan_at(now_ms().max(r.last_now) + 2000);
            r.index_step();
            !r.reading_saves() && read(r, &hash).is_some()
        });
        hash
    }

    fn read(r: &mut Recorder, hash: &str) -> Option<Vec<u8>> {
        let lease = r.store().unwrap().open_export(hash).ok()?;
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut lease.file().ok()?, &mut bytes).ok()?;
        Some(bytes)
    }

    fn until(r: &mut Recorder, mut done: impl FnMut(&mut Recorder) -> bool) {
        // Work done at background priority can wait minutes on a busy machine.
        let started = Instant::now();
        while !done(r) {
            assert!(
                started.elapsed() < Duration::from_secs(900),
                "still waiting"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn settle(r: &mut Recorder) {
        until(r, |r| {
            r.index_step();
            r.work.pack_at = None;
            r.pack_step(true);
            r.work.packing.is_none() && r.store().unwrap().check_limits(true).is_ok()
        });
    }

    #[tokio::test]
    async fn limits_cannot_bypass_an_uncertain_preview() {
        let t = tempfile::tempdir().unwrap();
        let folder = t.path().to_owned();
        let actor = start(&folder);
        actor
            .call(move |r| {
                r.set_storage(10, false)?;
                fs::write(folder.join("saves/example.Civ6Save"), vec![1; 2000]).unwrap();
                until(r, |r| {
                    r.scan_at(now_ms().max(r.last_now) + 2000);
                    r.store().unwrap().status().unwrap().artifacts > 0
                });
                let days = r.preferences.retention_days;
                assert_eq!(
                    r.preferences(true, false, 7, None).unwrap_err().code,
                    "archive_not_ready"
                );
                assert_eq!(r.preferences.retention_days, days);
                assert_eq!(
                    r.set_storage(2, false).unwrap_err().code,
                    "archive_not_ready"
                );
                assert_eq!(r.storage.size_gb, 10);
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }

    #[tokio::test]
    async fn dont_delete_keeps_every_game() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().to_owned();
        let actor = start(&folder);
        actor
            .call(move |r| {
                let hash = save(r, &folder, "a");
                assert_eq!(
                    r.set_storage(3, false).unwrap_err().code,
                    "invalid_preferences"
                );
                r.set_storage(5, true)?;
                r.retain(i64::MAX as u64)?;
                assert!(read(r, &hash).is_some());
                let read_back =
                    |r: &Recorder| Storage::read(&r.preferences_file, &r.default_root).0;
                let saved = read_back(r);
                assert!(saved.keep_forever && saved.size_gb == 5 && !saved.unsure);
                settle(r);
                r.set_storage(2, false)?;
                r.retain(i64::MAX as u64)?;
                assert!(read(r, &hash).is_none());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }

    #[test]
    fn preferences_alone_distinguish_an_upgrade_from_a_new_install() {
        let folder = tempfile::tempdir().unwrap();
        let prefs = folder.path().join("prefs.json");
        let archive = folder.path().join("archive");
        let (stored, new) = Storage::read(&prefs, &archive);
        assert!(new && !stored.choose && !stored.unsure && !stored.keep_forever);
        persist(&prefs, &Preferences::default()).unwrap();
        let (stored, new) = Storage::read(&prefs, &archive);
        assert!(!new && stored.choose && stored.keep_forever && !stored.unsure);
        fs::write(&prefs, "broken").unwrap();
        let (stored, new) = Storage::read(&prefs, &archive);
        assert!(!new && stored.unsure && stored.keep_forever && !stored.choose);
    }

    #[tokio::test]
    async fn an_upgrade_waits_for_a_choice_across_restarts() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path();
        let actor = start(folder);
        actor.join();
        fs::remove_file(folder.join(FILE)).unwrap();
        fs::remove_file(folder.join("archive").join(COPY)).unwrap();
        for confirm in [false, true] {
            let actor = start(folder);
            actor
                .call(move |r| {
                    assert!(r.storage.choose && !r.storage.unsure && r.storage.keep_forever);
                    if confirm {
                        r.set_storage(2, true)?;
                    }
                    Ok(())
                })
                .await
                .unwrap();
            actor.join();
        }
        let stored = Storage::stored(&folder.join(FILE)).unwrap();
        assert!(!stored.choose && !stored.unsure && stored.keep_forever);
        persist(&folder.join(FILE), &Storage::default()).unwrap();
        fs::write(folder.join("prefs.json"), "{}").unwrap();
        assert!(
            Storage::read(&folder.join("prefs.json"), &folder.join("archive"))
                .0
                .unsure
        );
    }

    #[tokio::test]
    async fn settings_that_cant_be_read_for_sure_keep_every_game() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().to_owned();
        let settings = folder.join(FILE);
        let actor = start(&folder);
        let inside = folder.clone();
        actor
            .call(move |r| {
                let stored = Storage::stored(&inside.join(FILE)).unwrap();
                assert!(stored.choose && !stored.unsure && stored.keep_forever);
                r.set_storage(2, false)?;
                save(r, &inside, "CIV6a");
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
        let hash = format!("{:x}", Sha256::digest(format!("{:-<2000}", "CIV6a")));
        let broken = [
            None,
            Some("{}"),
            Some("not settings"),
            Some(r#"{"sizeGb":2,"keep"#),
            Some(r#"{"sizeGb":3,"keepForever":false}"#),
        ];
        for text in broken {
            match text {
                Some(text) => fs::write(&settings, text).unwrap(),
                None => fs::remove_file(&settings).unwrap(),
            }
            let actor = start(&folder);
            let hash = hash.clone();
            actor
                .call(move |r| {
                    assert!(r.storage.unsure && r.storage.keep_forever, "{text:?}");
                    r.retain(i64::MAX as u64)?;
                    assert!(read(r, &hash).is_some(), "{text:?}");
                    Ok(())
                })
                .await
                .unwrap();
            actor.join();
            // Only a choice ends the doubt.
            let read = Storage::read(&folder.join("prefs.json"), &folder.join("archive")).0;
            assert!(read.unsure && read.keep_forever, "{text:?}");
            persist(&settings, &Storage::default()).unwrap();
        }
        // A lost index is rebuilt, and asks again what may go.
        fs::remove_file(folder.join("archive").join(DATABASE)).unwrap();
        let actor = start(&folder);
        let rebuilt = hash.clone();
        actor
            .call(move |r| {
                assert!(r.storage.unsure && r.storage.keep_forever);
                assert!(read(r, &rebuilt).is_some());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
        // The days games stay are in the preferences.
        let preferences = folder.join("prefs.json");
        fs::write(&preferences, "{}").unwrap();
        assert!(
            Storage::read(&preferences, &folder.join("archive"))
                .0
                .unsure
        );
        fs::remove_file(&preferences).unwrap();
        assert!(
            Storage::read(&preferences, &folder.join("archive"))
                .0
                .unsure
        );
        // A settings file alone, with deletion on, is not enough either.
        let alone = folder.join("alone");
        fs::create_dir(&alone).unwrap();
        persist(&alone.join(FILE), &Storage::default()).unwrap();
        let read = Storage::read(&alone.join("prefs.json"), &alone.join("archive")).0;
        assert!(read.unsure && read.keep_forever);
        // A choice writes the days down too, so that it is not asked for again.
        fs::remove_file(&preferences).ok();
        let actor = start(&folder);
        actor
            .call(|r| {
                settle(r);
                r.set_storage(2, false)
            })
            .await
            .unwrap();
        actor.join();
        assert!(preferences.is_file());
        assert!(
            !Storage::read(&preferences, &folder.join("archive"))
                .0
                .unsure
        );
        fs::remove_file(&preferences).unwrap();
        // Without the file, the copy beside the games says where they are.
        let elsewhere = Storage {
            folder: Some(folder.join("drive")),
            ..Storage::default()
        };
        persist(&folder.join("archive").join(COPY), &elsewhere).unwrap();
        fs::remove_file(&settings).unwrap();
        let found = Storage::read(&preferences, &folder.join("archive")).0;
        assert!(found.unsure && found.folder == elsewhere.folder);
    }

    /// Every file of a folder and what it holds.
    fn contents(folder: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        let mut found = Vec::new();
        let mut folders = vec![folder.to_owned()];
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else if path
                    .file_name()
                    .is_some_and(|name| name != "capture.lock" && name != COPY)
                {
                    found.push((path.clone(), fs::read(path).unwrap()));
                }
            }
        }
        found.sort();
        found
    }

    #[tokio::test]
    async fn a_failed_settings_write_removes_the_finished_copy() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().to_owned();
        let actor = start(&folder);
        actor
            .call(move |r| {
                let hash = save(r, &folder, "a");
                let picked = folder.join("drive");
                fs::create_dir(&picked).unwrap();
                r.move_archive(Some(picked.clone()))?;
                r.cadence
                    .looked(Some(((true, false), None)), Instant::now());
                assert_eq!(r.storage_state()["waiting"], "civ");
                let settings = folder.join(FILE);
                fs::remove_file(&settings).unwrap();
                fs::create_dir(&settings).unwrap();
                moved(r);
                assert_eq!(r.work.move_error, Some("storage_failed"));
                assert!(read(r, &hash).is_some());
                assert!(!picked.join(FOLDER).exists());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }

    #[tokio::test]
    async fn checking_the_old_copy_leaves_recording_available_and_stops_for_civ() {
        let t = tempfile::tempdir().unwrap();
        let folder = t.path().to_owned();
        let actor = start(&folder);
        actor
            .call(move |r| {
                save(r, &folder, "first");
                let picked = folder.join("drive");
                fs::create_dir(&picked).unwrap();
                r.move_archive(Some(picked))?;
                moved(r);
                r.index_step();
                let old = r.storage.old_folder.clone().unwrap();
                let mut done = r.start_delete(old.clone(), vec![])?;
                assert_eq!(r.storage_state()["deletingOldCopy"], true);
                assert!(r.store.is_some());
                r.delete_step(false, false);
                let hash = save(r, &folder, "second");
                assert!(read(r, &hash).is_some());
                until(r, |r| {
                    r.delete_step(false, false);
                    r.work.deleting.is_none()
                });
                assert_eq!(done.try_recv().unwrap().unwrap_err().code, "recorder_busy");
                assert!(old.join(DATABASE).exists());
                assert_eq!(r.storage_state()["deletingOldCopy"], false);
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    #[tokio::test]
    async fn cancelling_an_interrupted_move_clears_its_files_without_borrowing_the_store() {
        let t = tempfile::tempdir().unwrap();
        let folder = t.path().to_owned();
        let actor = start(&folder);
        actor
            .call(move |r| {
                let hash = save(r, &folder, "first");
                let target = folder.join("drive").join(FOLDER);
                fs::create_dir_all(target.join("blobs")).unwrap();
                let copy = target.join("blobs").join(&hash);
                fs::copy(r.root.join("blobs").join(&hash), &copy).unwrap();
                fs::write(target.join("notes.txt"), "mine").unwrap();
                r.persist_storage(Storage {
                    moving: Some(target.clone()),
                    ..r.storage.clone()
                })?;
                r.work.interrupted = true;
                r.move_step(true, true);
                assert!(r.store.is_some() && r.work.clearing.is_some());
                r.move_step(false, true);
                r.cancel_move()?;
                assert!(r.storage.moving.is_none() && r.store.is_some());
                until(r, |r| {
                    r.move_step(true, true);
                    r.storage.clearing.is_none()
                });
                assert!(!copy.exists());
                assert_eq!(fs::read(target.join("notes.txt")).unwrap(), b"mine");
                assert!(read(r, &hash).is_some());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
    /// Lets a move run to its end.
    fn moved(r: &mut Recorder) {
        r.move_step(true, true);
        until(r, |r| {
            r.move_step(true, true);
            r.work.moving.is_none()
                && r.work.clearing.is_none()
                && !r.work.interrupted
                && (r.storage.moving.is_none() || r.work.move_error.is_some())
        });
    }

    #[tokio::test]
    async fn the_games_move_to_a_new_folder_and_the_old_one_is_left_as_it_was() {
        let temp = tempfile::tempdir().unwrap();
        let folder = dunce::canonicalize(temp.path()).unwrap();
        let actor = start(&folder);
        actor
            .call(move |r| {
                let hash = save(r, &folder, "a");
                let old = r.root.clone();
                let logs = old.join("logs/1");
                fs::create_dir_all(&logs).unwrap();
                fs::write(logs.join("CombatLog.csv"), "turn 1").unwrap();
                let picked = folder.join("drive");
                fs::create_dir(&picked).unwrap();
                fs::write(picked.join("mine.txt"), "mine").unwrap();
                assert_eq!(
                    r.move_archive(Some(folder.join("saves"))).unwrap_err().code,
                    "invalid_folder"
                );
                let new = picked.join("CivUp games");
                r.move_archive(Some(picked.clone()))?;
                assert_eq!(r.storage.moving, Some(new.clone()));
                // Nothing is copied while Civ runs.
                r.move_step(false, true);
                assert!(r.work.moving.is_none() && contents(&new).is_empty());
                r.cancel_move()?;
                assert!(!new.exists() && r.storage.moving.is_none());

                // Stopped while copying, the games stay and nothing is left behind.
                r.move_archive(Some(picked.clone()))?;
                r.halt.store(true, Ordering::Release);
                r.move_step(true, true);
                assert!(r.store.is_none() && r.store().err().unwrap().code == "recorder_busy");
                assert_eq!(r.snapshot()?["status"]["available"], json!(true));
                // Nothing else opens the games meanwhile.
                r.follow_folder();
                assert!(r.store.is_none() && r.error.is_none());
                r.finish_move();
                assert!(r.root == old && r.storage.moving == Some(new.clone()));
                assert!(!new.exists() || contents(&new).is_empty());
                assert!(read(r, &hash).is_some());
                r.halt.store(false, Ordering::Release);

                // Something put in the folder since stays, and another one is made.
                fs::create_dir_all(&new).unwrap();
                fs::write(new.join("theirs.txt"), "theirs").unwrap();
                let before = contents(&old);
                moved(r);
                let second = picked.join("CivUp games 2");
                assert_eq!(r.root, second);
                assert_eq!(r.storage.folder, Some(second.clone()));
                assert_eq!(contents(&old), before);
                assert_eq!(contents(&new).len(), 1);
                assert_eq!(read(r, &hash).unwrap().len(), 2000);
                assert!(second.join("logs/1/CombatLog.csv").is_file());
                assert!(picked.join("mine.txt").is_file());
                let state = r.storage_state();
                assert_eq!(state["oldFolder"], json!(old));
                assert!(state["oldFolderBytes"].as_u64().unwrap() > 2000);
                assert_eq!(state["custom"], json!(true));
                // Picking where they are already changes nothing.
                r.move_archive(Some(picked.clone()))?;
                assert!(r.storage.moving.is_none());

                r.store = None;
                let away = folder.join("away");
                fs::rename(&second, &away).unwrap();
                r.follow_folder();
                assert!(r.store.is_none() && !second.exists());
                assert_eq!(r.error.as_ref().unwrap().code, "archive_missing");
                fs::rename(&away, &second).unwrap();
                r.follow_folder();
                assert!(r.store.is_some() && r.error.is_none());

                // Going back makes a new folder in the app's own.
                let before = contents(&old);
                r.move_archive(None)?;
                moved(r);
                assert_eq!(r.root, folder.join("CivUp games"));
                assert_eq!(contents(&old), before);
                assert!(read(r, &hash).is_some());
                assert_eq!(r.storage_state()["custom"], json!(false));
                assert_eq!(r.storage_state()["oldFolder"], json!(second));
                fs::remove_dir_all(&second).unwrap();
                assert_eq!(r.storage_state()["oldFolder"], Value::Null);

                // A move that never finished is cleared away at the next start.
                let half = folder.join("half/CivUp games");
                fs::create_dir_all(half.join("logs/1")).unwrap();
                fs::write(half.join("logs/1/CombatLog.csv"), "turn 1").unwrap();
                fs::write(half.join("logs/1/x.civup-copy"), "tu").unwrap();
                fs::write(r.root.join("logs/1/CombatLog.csv"), "turn 1").unwrap();
                r.persist_storage(Storage {
                    moving: Some(half.clone()),
                    ..r.storage.clone()
                })?;
                r.work.interrupted = true;
                r.move_step(false, true);
                assert!(half.join("logs/1/x.civup-copy").is_file());
                moved(r);
                assert_eq!(r.root, half);
                assert!(!half.join("logs/1/x.civup-copy").exists());
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }

    #[tokio::test]
    async fn logs_go_with_the_game_being_played_and_closed_games_are_packed() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().to_owned();
        let actor = start(&folder);
        actor
            .call(move |r| {
                let source = folder.join("Logs");
                fs::create_dir(&source).unwrap();
                let log = source.join("CombatLog.csv");
                let started = now_ms() - 60_000;
                let first = save(r, &folder, "a");
                r.civ_logs = Some(CivLogs::new(source, r.root.join("logs")));
                let game = r.store()?.newest_game()?.unwrap().0;
                let text = |r: &Recorder| {
                    let path = r.root.join("logs").join(game.to_string());
                    fs::read_to_string(path.join("CombatLog.csv")).unwrap()
                };

                // Civ is closed and CivUp saw none of the game's logs.
                fs::write(&log, "Turn\n1\n").unwrap();
                r.cadence
                    .looked(Some(((false, false), None)), Instant::now());
                until(r, |r| {
                    r.index_step();
                    r.pick_up_logs();
                    r.work.picked_up
                });
                assert_eq!(text(r), "Turn\n1\n");

                let second = save(r, &folder, "b");
                r.list
                    .follow_playing(r.store.as_ref(), Some(started), false);
                fs::write(&log, "Turn\n1\n2\n").unwrap();
                r.collect_logs();
                assert_eq!(text(r), "Turn\n1\n2\n");
                // Nothing is packed while the logs are still being read.
                r.pack_step(true);
                assert!(r.work.packing.is_none());
                fs::write(&log, "Turn\n1\n2\n3\n").unwrap();
                r.list.follow_playing(None, None, false);
                r.collect_logs();
                assert_eq!(text(r), "Turn\n1\n2\n3\n");

                r.last_now = now_ms() + 3_600_000;
                let blob = r.root.join("blobs").join(&first);
                until(r, |r| {
                    r.work.pack_at = None;
                    r.pack_step(true);
                    !blob.is_file() && r.work.packing.is_none()
                });
                let logs = r.root.join("logs").join(game.to_string());
                assert!(logs.join("CombatLog.csv.zst").is_file());
                assert!(!logs.join("CombatLog.csv").exists());
                assert_eq!(
                    read(r, &first).unwrap(),
                    format!("{:-<2000}", "a").as_bytes()
                );
                assert_eq!(
                    read(r, &second).unwrap(),
                    format!("{:-<2000}", "b").as_bytes()
                );
                Ok(())
            })
            .await
            .unwrap();
        actor.join();
    }
}
