use super::*;
use civup_native::{CaptureStore, ExportLease};
use std::sync::mpsc::{self, Receiver};

struct Rebuild {
    id: String,
    stamp: u64,
    hashes: Vec<String>,
    newest: Option<u64>,
}

fn pending(root: &Path) -> Vec<Rebuild> {
    let mut jobs = Vec::new();
    for row in list(root) {
        let Some(id) = row["id"].as_str() else {
            continue;
        };
        let Some(stamp) = row["at"].as_u64() else {
            continue;
        };
        let path = directory(root).join(format!("{id}.json"));
        let Some(game) = super::super::model::load::<Value>(&path, 64 << 20) else {
            continue;
        };
        let report = &game["report"];
        if game.get("ranked").is_some() || game["localLogVersion"].as_u64().unwrap_or(0) >= 1 {
            continue;
        }
        let Some(hashes) = capture_hashes(report) else {
            continue;
        };
        if game.get("newestSaveAt").is_none() && !hashes.iter().any(|hash| hash == id) {
            continue;
        }
        jobs.push(Rebuild {
            id: id.into(),
            stamp,
            hashes,
            newest: game["newestSaveAt"].as_u64(),
        });
    }
    jobs
}

fn capture_hashes(report: &Value) -> Option<Vec<String>> {
    let rows = report["captures"].as_array()?;
    if rows.is_empty() || rows.len() > 512 {
        return None;
    }
    rows.iter()
        .map(|row| {
            row["sha256"]
                .as_str()
                .filter(|s| valid(s))
                .map(str::to_owned)
        })
        .collect()
}

impl Rebuild {
    fn time(&self, store: &CaptureStore) -> Option<u64> {
        self.newest.or_else(|| {
            let game = store.game_of(self.hashes.last()?).ok()??;
            store.game_saves(game).ok()?.first().map(|save| save.at)
        })
    }

    fn open(
        &self,
        store: &CaptureStore,
        root: &Path,
    ) -> Option<(PathBuf, Vec<ExportLease>, civup_native::GameHold)> {
        let logs = game_logs(store, root, self.hashes.iter().map(String::as_str))?;
        if store
            .linked_attempts(&self.hashes)
            .ok()?
            .iter()
            .any(|id| !reported(root, id))
        {
            return None;
        }
        if !civup_native::log_names(&logs)
            .ok()?
            .iter()
            .any(|name| report_log(name).is_some())
        {
            return None;
        }
        let leases = self
            .hashes
            .iter()
            .map(|hash| store.open_export(hash).ok())
            .collect::<Option<_>>()?;
        let hold = store.hold_game(store.game_of(self.hashes.first()?).ok()??);
        Some((logs, leases, hold))
    }

    fn replace(&self, root: &Path, output: &Path) -> Result<()> {
        let path = directory(root).join(format!("{}.json", self.id));
        let game = super::super::model::load::<Value>(output, 64 << 20)
            .ok_or_else(|| Failure::new("bundle_incomplete"))?;
        let report = &game["report"];
        let stats = report["pace"]["players"].as_array().is_some_and(|players| {
            players.iter().any(|p| {
                p["logTurns"]
                    .as_array()
                    .is_some_and(|turns| !turns.is_empty())
            })
        });
        let recorded = ["combat", "mayhem", "deals"]
            .iter()
            .any(|key| report["logs"][key]["status"] == "recorded");
        if game["localLogVersion"] != 1
            || (!stats && !recorded && !report["military"].is_object())
            || capture_hashes(&game["report"]).as_ref() != Some(&self.hashes)
            || stamp(&path) != Some(self.stamp)
        {
            return Err(Failure::new("recording_changed"));
        }
        store_analysis(output, &directory(root), &self.id)
    }

    fn run(&self, root: &Path, logs: &Path, leases: Vec<ExportLease>) -> Result<()> {
        let _guard = ANALYZER.lock().map_err(failed)?;
        let temp = tempfile::tempdir_in(directory(root)).map_err(failed)?;
        let input = temp.path().join("local.zip");
        let files = leases
            .iter()
            .map(|lease| {
                if !idle() {
                    return Err(Failure::new("cancelled"));
                }
                lease.file()?.try_clone().map_err(failed)
            })
            .collect::<Result<Vec<_>>>()?;
        if !pack_until(&input, files, Some(logs), || !idle())? {
            return Err(Failure::new("bundle_incomplete"));
        }
        let outputs = run(&input, root, Mode::Rebuild)?;
        let [output] = outputs.files.as_slice() else {
            return Err(Failure::new("bundle_incomplete"));
        };
        if !idle() {
            return Err(Failure::new("cancelled"));
        }
        self.replace(root, output)
    }
}

fn idle() -> bool {
    super::super::capture_options::running() == Some(false)
}

#[derive(Default)]
pub(super) struct Queue {
    jobs: Option<(PathBuf, Receiver<Vec<Rebuild>>)>,
    ready: Vec<Rebuild>,
    failed: Arc<Mutex<HashSet<PathBuf>>>,
}

impl Queue {
    fn load(&mut self, root: &Path, store: &CaptureStore, mut batch: Vec<Rebuild>) {
        if let Ok(failed) = self.failed.lock() {
            batch.retain(|job| !failed.contains(&root.join(&job.id)));
        }
        batch.sort_by_cached_key(|job| job.time(store));
        self.ready = batch;
    }
}

impl Practice {
    pub(in crate::companion) fn rebuilding(&self) -> bool {
        self.busy.load(Ordering::Acquire)
    }

    pub(in crate::companion) fn refresh(
        &mut self,
        app: &tauri::AppHandle,
        store: &CaptureStore,
        root: &Path,
    ) {
        if self.rebuilding() {
            return;
        }
        if self
            .rebuild
            .jobs
            .as_ref()
            .is_none_or(|(dir, _)| dir != root)
        {
            let (send, receive) = mpsc::channel();
            self.rebuild.jobs = Some((root.to_owned(), receive));
            self.rebuild.ready.clear();
            let dir = root.to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = send.send(pending(&dir));
            });
        }
        let Some((_, jobs)) = &self.rebuild.jobs else {
            return;
        };
        if let Ok(batch) = jobs.try_recv() {
            self.rebuild.load(root, store, batch);
        }
        while let Some(job) = self.rebuild.ready.pop() {
            let Some((logs, leases, hold)) = job.open(store, root) else {
                continue;
            };
            let root = root.to_owned();
            let app = app.clone();
            let busy = self.busy.clone();
            let failed = self.rebuild.failed.clone();
            busy.store(true, Ordering::Release);
            tauri::async_runtime::spawn_blocking(move || {
                let _hold = hold;
                if let Err(error) = civup_native::quietly(|| job.run(&root, &logs, leases)) {
                    if error.code != "cancelled" {
                        if let Ok(mut failed) = failed.lock() {
                            failed.insert(root.join(&job.id));
                        }
                        eprintln!("[companion:analysis] {error:?}");
                    }
                }
                busy.store(false, Ordering::Release);
                let _ = app.emit("companion-changed", json!({}));
            });
            break;
        }
    }

    pub(in crate::companion) fn pause_refresh(&mut self) {
        self.rebuild.jobs = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_local_reports_are_replaced_once_newest_first() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut store = CaptureStore::open(root.to_owned(), Default::default()).unwrap();
        let hash = store.import_save(b"save", 1).unwrap();
        let game = store
            .import_game("game", 1, &[(hash.clone(), Default::default())])
            .unwrap();
        let old = json!({"newestSaveAt":2,"report":{"captures":[{"sha256":hash}]}});
        let path = |id: &str| directory(root).join(format!("{id}.json"));
        fs::create_dir_all(directory(root)).unwrap();
        let mut older = old.clone();
        older["newestSaveAt"] = json!(1);
        fs::write(path(&hash), old.to_string()).unwrap();
        fs::write(path(&"a".repeat(64)), older.to_string()).unwrap();
        let mut ranked = old.clone();
        ranked["ranked"] = json!("active");
        fs::write(path(&"b".repeat(64)), ranked.to_string()).unwrap();

        let mut queue = Queue::default();
        queue.load(root, &store, pending(root));
        assert_eq!(queue.ready.len(), 2);
        let job = queue.ready.pop().unwrap();
        assert_eq!(job.id, hash);
        assert!(job.open(&store, root).is_none());
        civup_native::write_log(&root.join(format!("logs/{game}/CombatLog.csv")), b"combat")
            .unwrap();
        assert!(job.open(&store, root).is_some());
        let missing = Rebuild {
            hashes: vec![hash.clone(), "c".repeat(64)],
            id: hash.clone(),
            stamp: job.stamp,
            newest: job.newest,
        };
        assert!(missing.open(&store, root).is_none());
        let output = directory(root).join("replacement");
        fs::write(&output, "{}").unwrap();
        assert!(job.replace(root, &output).is_err());
        assert_eq!(fs::read_to_string(path(&hash)).unwrap(), old.to_string());
        let mut new = old.clone();
        new["localLogVersion"] = json!(1);
        fs::write(&output, new.to_string()).unwrap();
        assert!(job.replace(root, &output).is_err());
        new["report"]["logs"] = json!({"deals":{"status":"recorded"}});
        fs::write(&output, new.to_string()).unwrap();
        let stale = Rebuild {
            stamp: 0,
            hashes: job.hashes.clone(),
            ..missing
        };
        assert!(stale.replace(root, &output).is_err());
        assert_eq!(fs::read_to_string(path(&hash)).unwrap(), old.to_string());
        queue.failed.lock().unwrap().insert(root.join(&hash));
        queue.load(root, &store, pending(root));
        assert_eq!(queue.ready.len(), 1);
        assert_ne!(queue.ready[0].id, hash);
        job.replace(root, &output).unwrap();
        assert_eq!(fs::read_to_string(path(&hash)).unwrap(), new.to_string());
        assert_eq!(pending(root).len(), 1);
        assert_ne!(pending(root)[0].id, hash);
    }
}
