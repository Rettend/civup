use super::{export, Answer, IN_PROGRESS};
use crate::companion::{
    analysis, capture_options, components::Busy, lifecycle::Lifecycle, model, Companion,
};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};
use tauri::{AppHandle, Manager};

const FAILED: &str = "analysis_failed";
const CLOSED: &str = "close_civ_first";
pub(super) type Save = (civup_native::ExportLease, Option<u32>);

pub(super) struct Stop {
    cancelled: Arc<AtomicBool>,
    priority: Arc<AtomicBool>,
    lifecycle: Arc<Lifecycle>,
    access: std::sync::Weak<()>,
    running: fn() -> Option<bool>,
}
struct Cancel(Arc<AtomicBool>);
impl Drop for Cancel {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}
impl Stop {
    pub(super) fn check(&self) -> Result<(), &'static str> {
        if self.priority.load(Ordering::Acquire) {
            return Err("busy");
        }
        if self.cancelled.load(Ordering::Acquire)
            || self.lifecycle.closed()
            || self.access.upgrade().is_none()
        {
            return Err("cancelled");
        }
        match (self.running)() {
            Some(false) => Ok(()),
            Some(true) => Err(CLOSED),
            None => Err(IN_PROGRESS),
        }
    }
    #[cfg(test)]
    pub(super) fn fake(running: fn() -> Option<bool>) -> Self {
        static ACCESS: std::sync::LazyLock<Arc<()>> = std::sync::LazyLock::new(Default::default);
        Self {
            lifecycle: Arc::default(),
            access: Arc::downgrade(&ACCESS),
            cancelled: Arc::default(),
            priority: Arc::default(),
            running,
        }
    }
}

fn run(mut command: Command, input: Option<Vec<u8>>, stop: &Stop) -> Result<Vec<u8>, &'static str> {
    stop.check()?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000 | 0x40);
    }
    command.stderr(Stdio::null());
    if input.is_some() {
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
    } else {
        command.stdin(Stdio::null()).stdout(Stdio::null());
    }
    let mut child = command.spawn().map_err(|_| FAILED)?;
    let writer = input
        .zip(child.stdin.take())
        .map(|(bytes, mut stdin)| thread::spawn(move || stdin.write_all(&bytes)));
    let reader = child.stdout.take().map(|stdout| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            stdout.take(200001).read_to_end(&mut bytes).map(|_| bytes)
        })
    });
    let status = loop {
        if let Err(e) = stop.check() {
            break Err(e);
        }
        match child.try_wait() {
            Ok(Some(exit)) => break if exit.success() { Ok(()) } else { Err(FAILED) },
            Ok(None) => thread::sleep(Duration::from_millis(100)),
            Err(_) => break Err(FAILED),
        }
    };
    if status.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let written = writer.map(|w| w.join());
    let bytes = reader.map(|r| r.join());
    status?;
    if let Some(result) = written {
        result.map_err(|_| FAILED)?.map_err(|_| FAILED)?;
    }
    match bytes {
        Some(Ok(Ok(bytes))) if bytes.len() <= 200000 => Ok(bytes),
        None => Ok(vec![]),
        _ => Err(FAILED),
    }
}
fn analyzer() -> Result<Command, &'static str> {
    Ok(Command::new(
        std::env::current_exe()
            .map_err(|_| FAILED)?
            .with_file_name("civup-analysis.exe"),
    ))
}

struct Source {
    _hold: civup_native::GameHold,
    report: Option<PathBuf>,
    newest: Option<String>,
    directory: PathBuf,
    saves: Vec<Save>,
    logs: Option<PathBuf>,
}

fn publish(
    dir: &std::path::Path,
    stage: &std::path::Path,
    id: &str,
) -> Result<PathBuf, &'static str> {
    let count = (1..512)
        .find(|i| !stage.join(format!("game.json.{i}")).is_file())
        .unwrap_or(512);
    for i in (0..count).rev() {
        let path = stage.join(if i == 0 {
            "game.json".to_owned()
        } else {
            format!("game.json.{i}")
        });
        if i == 0 || path.is_file() {
            analysis::store_analysis(&path, dir, &analysis::part_id(id, i)).map_err(|_| FAILED)?;
        }
    }
    Ok(dir.join(format!("{id}.json")))
}

impl Source {
    fn read(self, stop: &Stop) -> Answer {
        let output = if let Some(path) = self.report {
            path
        } else {
            let id = self.newest.ok_or("no_files")?;
            let cached = self.directory.join(format!("{id}.json"));
            if cached.is_file() {
                return model::load(&cached, 64 << 20).ok_or(FAILED);
            }
            std::fs::create_dir_all(&self.directory).map_err(|_| FAILED)?;
            let temp = tempfile::tempdir_in(&self.directory).map_err(|_| FAILED)?;
            let zip = temp.path().join("game.zip");
            let mut files = Vec::<File>::new();
            for (save, _) in &self.saves {
                stop.check()?;
                files.push(
                    save.file()
                        .map_err(|_| FAILED)?
                        .try_clone()
                        .map_err(|_| FAILED)?,
                );
            }
            if analysis::pack_until(&zip, files, self.logs.as_deref(), || stop.check().is_err())
                .is_err()
            {
                stop.check()?;
                return Err(FAILED);
            }
            let mut command = analyzer()?;
            command
                .current_dir(temp.path())
                .arg(zip)
                .arg(temp.path().join("game.json"))
                .args(["local", "--civ-stopped"]);
            run(command, None, stop)?;
            stop.check()?;
            publish(&self.directory, temp.path(), &id)?
        };
        model::load(&output, 64 << 20).ok_or(FAILED)
    }
}

async fn wait_for_analysis(
    mut task: tokio::task::JoinHandle<Answer>,
    mut cancel: Cancel,
    limit: Duration,
    building: Arc<AtomicBool>,
) -> Answer {
    match tokio::time::timeout(limit, &mut task).await {
        Ok(done) => done.map_err(|_| FAILED)?,
        Err(_) if building.load(Ordering::Acquire) => {
            cancel.0 = Arc::default();
            Err("still_working")
        }
        Err(_) => Err("timeout"),
    }
}
pub(super) async fn call(
    app: &AppHandle,
    access: &Arc<()>,
    name: &str,
    input: &Value,
    game: Option<&civup_native::Game>,
    result: Value,
    pending: export::Pending,
) -> Answer {
    let companion = app.state::<Companion>();
    let turn = companion
        .analysis_turn
        .clone()
        .try_lock_owned()
        .map_err(|_| "busy")?;
    if companion.player_analysis.load(Ordering::Acquire) {
        return Err("busy");
    }
    let busy =
        Busy::admitted(&companion.analysis_busy, &companion.lifecycle).map_err(|_| "busy")?;
    let exporting = name == "export";
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "storage_failed")?
        .join("ai-exports");
    let mut request = json!({"tool":name,"input":input});
    let source = if let Some(game) = game {
        let id = game.id;
        let analysis = game
            .analysis
            .as_ref()
            .filter(|(_, facts)| game.saves == 0 || facts.at >= game.at)
            .map(|(key, _)| key.clone());
        let turns = input["turns"].as_array().cloned();
        let logs = !exporting || input["logs"] == true;
        if name == "review" {
            request["ownerSlot"] = json!(super::owner(game));
            request["result"] = result;
        }
        Some(
            companion
                .actor
                .call(move |r| {
                    let directory = analysis::directory(&r.root);
                    let logs = logs.then(|| r.root.join("logs").join(id.to_string()));
                    let store = r.store()?;
                    let entries = store.game_saves(id)?;
                    let newest = entries.first().map(|save| save.hash.clone());
                    let report = newest
                        .iter()
                        .chain(analysis.iter())
                        .filter(|key| key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit()))
                        .map(|key| directory.join(format!("{key}.json")))
                        .find(|path| path.is_file());
                    let mut saves = vec![];
                    if exporting || report.is_none() {
                        for save in entries.into_iter().rev() {
                            if turns.as_ref().is_some_and(|wanted| {
                                save.turn.is_none_or(|t| !wanted.contains(&json!(t)))
                            }) {
                                continue;
                            }
                            saves.push((store.open_export(&save.hash)?, save.turn));
                        }
                    }
                    Ok(Source {
                        _hold: store.hold_game(id),
                        directory,
                        newest,
                        report,
                        saves,
                        logs,
                    })
                })
                .await
                .map_err(|_| FAILED)?,
        )
    } else {
        None
    };
    let cancel = Cancel(Arc::default());
    let stop = Stop {
        cancelled: cancel.0.clone(),
        priority: companion.player_analysis.clone(),
        lifecycle: companion.lifecycle.clone(),
        access: Arc::downgrade(access),
        running: capture_options::running,
    };
    let building = Arc::new(AtomicBool::new(
        !exporting && source.as_ref().is_some_and(|s| s.report.is_none()),
    ));
    let writing = building.clone();
    let task = tokio::task::spawn_blocking(move || {
        civup_native::quietly(|| {
            let _turn = turn;
            let _busy = busy;
            let _guard = analysis::ANALYZER.try_lock().map_err(|_| "busy")?;
            stop.check()?;
            if let Some(source) = source {
                if exporting {
                    return export::run(
                        &root,
                        &source.saves,
                        source.logs.as_deref(),
                        &stop,
                        &pending,
                    );
                }
                request["report"] = source.read(&stop)?;
                writing.store(false, Ordering::Release);
            }
            let mut command = analyzer()?;
            command.arg("query");
            let bytes = run(
                command,
                Some(serde_json::to_vec(&request).map_err(|_| FAILED)?),
                &stop,
            )?;
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
            if !value.is_object() {
                return Err(FAILED);
            }
            super::schema::query_answer(&request, value)
        })
    });
    wait_for_analysis(task, cancel, Duration::from_secs(80), building).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sidecar_fixture() {
        if std::env::var_os("CIVUP_AI_SYNTHETIC_CHILD").is_some() {
            thread::sleep(Duration::from_secs(30));
        }
    }
    #[test]
    fn civ_start_kills_the_running_child() {
        use std::sync::atomic::AtomicUsize;
        static CHECKS: AtomicUsize = AtomicUsize::new(0);
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "companion::ai::work::tests::sidecar_fixture"])
            .env("CIVUP_AI_SYNTHETIC_CHILD", "1");
        let stop = Stop::fake(|| Some(CHECKS.fetch_add(1, Ordering::Relaxed) >= 2));
        let start = std::time::Instant::now();
        assert_eq!(run(command, None, &stop), Err("close_civ_first"));
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn published_analysis_survives_the_query_and_uses_the_page_cache() {
        let t = tempfile::tempdir().unwrap();
        let dir = analysis::directory(t.path());
        std::fs::create_dir_all(&dir).unwrap();
        let stage = tempfile::tempdir_in(&dir).unwrap();
        let id = "a".repeat(64);
        std::fs::write(stage.path().join("game.json"), b"{}").unwrap();
        std::fs::write(stage.path().join("game.json.1"), b"{}").unwrap();
        publish(&dir, stage.path(), &id).unwrap();
        drop(stage);
        for i in 0..2 {
            assert!(dir
                .join(format!("{}.json", analysis::part_id(&id, i)))
                .is_file());
        }
    }

    #[tokio::test]
    async fn detached_analysis_stops_on_shutdown_or_access_revocation() {
        for shutdown in [true, false] {
            let access = Arc::new(());
            let mut stop = Stop::fake(|| Some(false));
            stop.access = Arc::downgrade(&access);
            let lifecycle = stop.lifecycle.clone();
            let cancel = Cancel(stop.cancelled.clone());
            let (go, start) = tokio::sync::oneshot::channel();
            let (send, done) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(async move {
                start.await.unwrap();
                send.send(stop.check()).unwrap();
                Ok(Value::Null)
            });
            assert_eq!(
                wait_for_analysis(
                    task,
                    cancel,
                    Duration::from_millis(5),
                    Arc::new(AtomicBool::new(true))
                )
                .await,
                Err("still_working")
            );
            if shutdown {
                lifecycle.close().unwrap();
            } else {
                drop(access);
            }
            go.send(()).unwrap();
            assert_eq!(done.await.unwrap(), Err("cancelled"));
        }
    }
    #[tokio::test]
    async fn a_long_analysis_outlives_the_call_but_yields_to_the_player() {
        let stop = Stop::fake(|| Some(false));
        let cancel = Cancel(stop.cancelled.clone());
        let priority = stop.priority.clone();
        let (go, start) = tokio::sync::oneshot::channel();
        let (send, done) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            start.await.unwrap();
            let first = stop.check();
            stop.priority.store(true, Ordering::Release);
            send.send((first, stop.check())).unwrap();
            Ok(Value::Null)
        });
        assert_eq!(
            wait_for_analysis(
                task,
                cancel,
                Duration::from_millis(5),
                Arc::new(AtomicBool::new(true))
            )
            .await,
            Err("still_working")
        );
        assert!(!priority.load(Ordering::Acquire));
        go.send(()).unwrap();
        assert_eq!(done.await.unwrap(), (Ok(()), Err("busy")));
    }
}
