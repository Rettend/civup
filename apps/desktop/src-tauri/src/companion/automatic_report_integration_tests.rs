//! Native wire/restart tests with trusted synthetic capture contexts, not backend
//! approval/normalization tests. Combined server tests must approve real attempts.
use super::super::{
    actor::Actor,
    model::{now_ms, CaptureContext},
};
use super::*;
use crate::companion::upload::Transport as _;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[derive(Clone)]
struct Fixture {
    origin: String,
    client: reqwest::Client,
    current: Arc<AtomicU64>,
    generation: u64,
    context_reads: Arc<AtomicU64>,
    change_reads: Arc<AtomicU64>,
    version: u64,
    block_prepare: Arc<Mutex<Option<PathBuf>>>,
    started: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
}
fn context(version: u64) -> CaptureContext {
    serde_json::from_value(serde_json::json!({"schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a","sessionId":"session-a","matchId":"match-a","attemptId":"attempt-a","revision":1,"sessionVersion":version,"settingsRevision":2,"expiresAt":now_ms()+120000,"phase":"active","publication":"public-after-match","settings":null,"slots":[{"slot":0,"playerId":"player-a","team":0},{"slot":1,"playerId":"player-b","team":1}]})).unwrap()
}
impl super::super::upload::Transport for Fixture {
    fn queued_credentials(&self) -> impl FnOnce() -> Result<()> + Send + 'static {
        let reserved = self.clone();
        move || reserved.current()
    }
    fn current(&self) -> Result<()> {
        if self.current.load(Ordering::Acquire) == self.generation {
            Ok(())
        } else {
            Err(Failure::new("account_changed"))
        }
    }
    async fn context(&self, session: &str) -> Result<CaptureContext> {
        self.current()?;
        assert_eq!(session, "session-a");
        self.context_reads.fetch_add(1, Ordering::AcqRel);
        Ok(context(self.version))
    }
    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        stream: Option<(reqwest::Body, u64)>,
    ) -> Result<Value> {
        self.current()?;
        assert_eq!(method, reqwest::Method::GET);
        assert_eq!(path, "/api/match/match-a/changes");
        assert!(body.is_none() && stream.is_none());
        self.change_reads.fetch_add(1, Ordering::AcqRel);
        if let Some(path) = self.block_prepare.lock().unwrap().take() {
            let held = path.with_file_name("held-reports");
            fs::rename(&path, held).unwrap();
            fs::write(path, b"blocked").unwrap();
        }
        Ok(
            serde_json::json!({"version":self.version,"revision":3,"hostId":"player-a","phase":"active","roster":["player-a","player-b"],"pending":null}),
        )
    }
}
impl Transport for Fixture {
    async fn report(
        &self,
        path: &str,
        request: &AutomaticRequest,
    ) -> Result<super::super::http::Response> {
        self.current()?;
        let response = self
            .client
            .post(format!("{}{path}", self.origin))
            .bearer_auth("synthetic-account-a")
            .json(&serde_json::to_value(request).unwrap())
            .send()
            .await
            .map_err(io)?;
        let status = response.status().as_u16();
        let body = response.json().await.map_err(io)?;
        self.current()?;
        Ok(super::super::http::Response { status, body })
    }
}
fn pending_directory(root: &Path) -> PathBuf {
    fs::read_dir(root.join("bridge"))
        .unwrap()
        .find(|entry| {
            entry
                .as_ref()
                .is_ok_and(|entry| entry.file_name().to_string_lossy().starts_with("results-"))
        })
        .unwrap()
        .unwrap()
        .path()
        .join("pending")
}
async fn actor(root: &Path, generation: u64) -> Actor {
    let actor = Actor::start(root.join("archive"), root.join("prefs.json"), None).unwrap();
    let root = root.to_path_buf();
    actor
        .call(move |r| r.automatic_fixture(&root, generation))
        .await
        .unwrap();
    actor
}
async fn fixture(
    root: &Path,
    mode: &'static str,
) -> (
    Fixture,
    Arc<Mutex<Vec<Vec<u8>>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let current = Arc::new(AtomicU64::new(0));
    let bodies = Arc::new(Mutex::new(Vec::new()));
    let captured = bodies.clone();
    let changed = current.clone();
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let server_started = started.clone();
    let server_release = release.clone();
    let root = root.to_path_buf();
    let transport = Fixture {
        origin: format!("http://{}", listener.local_addr().unwrap()),
        client: reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap(),
        current,
        generation: 0,
        context_reads: Arc::new(AtomicU64::new(0)),
        change_reads: Arc::new(AtomicU64::new(0)),
        version: 12,
        block_prepare: Arc::new(Mutex::new(None)),
        started,
        release,
    };
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).await.unwrap();
                head.push(byte[0]);
                assert!(head.len() <= 8192);
            }
            let head = String::from_utf8(head).unwrap();
            assert!(
                head.starts_with("POST /api/games/session-a/attempts/attempt-a/report HTTP/1.1")
            );
            assert!(head
                .to_ascii_lowercase()
                .contains("authorization: bearer synthetic-account-a"));
            let length = head
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .and_then(|n| n.trim().parse::<usize>().ok())
                })
                .unwrap();
            assert!(length <= 16 * 1024);
            let mut body = vec![0; length];
            socket.read_exact(&mut body).await.unwrap();
            let value: Value = serde_json::from_slice(&body).unwrap();
            // The complete immutable request is already durable before its first byte
            // is acted on by the simulated server, including every original fence.
            let path = pending_directory(&root)
                .join(format!("{}.json", value["requestId"].as_str().unwrap()));
            let saved: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
            assert_eq!(saved["receipt"]["request"], value);
            captured.lock().unwrap().push(body);
            let count = captured.lock().unwrap().len();
            if mode == "pause" && count == 1 {
                server_started.notify_one();
                server_release.notified().await;
            }
            if mode == "lost" && count == 1 {
                continue;
            }
            let (status, response) = if count == 1 && matches!(mode, "accepted" | "owner") {
                if mode == "owner" {
                    changed.store(1, Ordering::Release);
                }
                (
                    503,
                    serde_json::json!({"accepted":true,"requestId":value["requestId"],"acceptedAt":1200,"error":"synthetic pending"}),
                )
            } else {
                (
                    200,
                    serde_json::json!({"ok":true,"requestId":value["requestId"],"acceptedAt":1200,"appliedAt":1400,"revision":0,"idempotent":true}),
                )
            };
            let response = serde_json::to_vec(&response).unwrap();
            socket.write_all(format!("HTTP/1.1 {status} synthetic\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",response.len()).as_bytes()).await.unwrap();
            socket.write_all(&response).await.unwrap();
        }
    });
    (transport, bodies, server)
}
async fn history(actor: &Actor) -> (String, String, Value) {
    let state = actor.call(|r| r.snapshot()).await.unwrap();
    let item = state["game"]["history"][0].clone();
    (
        item["id"].as_str().unwrap().into(),
        state["game"]["historyIntent"].as_str().unwrap().into(),
        item,
    )
}
#[tokio::test]
async fn accepted_503_and_lost_ack_retries_are_exact_after_restart_and_keep_pending_evidence() {
    for mode in ["accepted", "lost"] {
        let temp = tempfile::tempdir().unwrap();
        let worker = actor(temp.path(), 0).await;
        let (transport, bodies, server) = fixture(temp.path(), mode).await;
        let result = run(
            worker.clone(),
            &transport,
            "account-a".into(),
            "player-a".into(),
            0,
        )
        .await;
        if mode == "accepted" {
            result.unwrap();
        } else {
            assert!(result.is_err());
        }
        assert!(!super::super::analysis::reported(
            &temp.path().join("archive"),
            "attempt-a"
        ));
        let (id, intent, item) = history(&worker).await;
        assert_eq!(item["state"], "ended");
        assert_eq!(item["reportPinned"], true);
        assert_eq!(
            worker
                .call(move |r| r.history_game(&intent, 0)?.remove_history(&id))
                .await
                .unwrap_err()
                .code,
            "evidence_busy"
        );
        worker.join();
        // Keep real legacy NamedTempFile residue without running TempPath cleanup.
        // A process-exit leftover must not change the exact next HTTP request.
        let pending = pending_directory(temp.path());
        let root = pending.parent().unwrap();
        let decision_bytes = fs::read(root.join("decisions.json")).unwrap();
        let mut residue = tempfile::NamedTempFile::new_in(root).unwrap();
        std::io::Write::write_all(&mut residue, &decision_bytes).unwrap();
        let (file, _) = residue.keep().unwrap();
        drop(file);
        fs::write(root.join(staging::NAME), b"{partial decisions write").unwrap();
        fs::write(pending.join(staging::NAME), b"{partial receipt write").unwrap();
        let worker = actor(temp.path(), 0).await;
        let mut changed = transport.clone();
        changed.version = 99;
        run(
            worker.clone(),
            &changed,
            "account-a".into(),
            "player-a".into(),
            0,
        )
        .await
        .unwrap();
        assert_eq!(transport.context_reads.load(Ordering::Acquire), 1);
        assert_eq!(transport.change_reads.load(Ordering::Acquire), 1);
        let output = bodies.lock().unwrap().clone();
        assert_eq!(output.len(), 2);
        assert_eq!(output[0], output[1]);
        let request: Value = serde_json::from_slice(&output[0]).unwrap();
        assert_eq!(request["expectedVersion"], 12);
        assert_eq!(request["expectedRevision"], 3);
        assert_eq!(request["attemptRevision"], 1);
        assert!(super::super::analysis::reported(
            &temp.path().join("archive"),
            "attempt-a"
        ));
        drop(output);
        let (id, intent, item) = history(&worker).await;
        assert_eq!(item["reportPinned"], false);
        worker
            .call(move |r| r.history_game(&intent, 0)?.remove_history(&id))
            .await
            .unwrap();
        assert!(fs::read_dir(pending_directory(temp.path()))
            .unwrap()
            .next()
            .is_none());
        worker.join();
        server.abort();
    }
}
#[tokio::test]
async fn account_replacement_cannot_send_or_finish_the_original_report_and_returning_owner_retries_it(
) {
    let temp = tempfile::tempdir().unwrap();
    let worker = actor(temp.path(), 0).await;
    let (transport, bodies, server) = fixture(temp.path(), "owner").await;
    assert_eq!(
        run(
            worker.clone(),
            &transport,
            "account-a".into(),
            "player-a".into(),
            0
        )
        .await
        .unwrap_err()
        .code,
        "account_changed"
    );
    worker
        .call(|r| r.set_owner("account-b".into(), "player-b".into(), 1))
        .await
        .unwrap();
    let mut replacement = transport.clone();
    replacement.generation = 1;
    run(
        worker.clone(),
        &replacement,
        "account-b".into(),
        "player-b".into(),
        1,
    )
    .await
    .unwrap();
    assert_eq!(bodies.lock().unwrap().len(), 1);
    let root = temp.path().to_path_buf();
    worker
        .call(move |r| r.automatic_fixture(&root, 2))
        .await
        .unwrap();
    replacement.current.store(2, Ordering::Release);
    replacement.generation = 2;
    replacement.version = 300;
    run(
        worker.clone(),
        &replacement,
        "account-a".into(),
        "player-a".into(),
        2,
    )
    .await
    .unwrap();
    let output = bodies.lock().unwrap().clone();
    assert_eq!(output.len(), 2);
    assert_eq!(output[0], output[1]);
    drop(output);
    assert_eq!(transport.context_reads.load(Ordering::Acquire), 1);
    worker.join();
    server.abort();
}
#[tokio::test]
async fn a_failed_pre_send_journal_write_prevents_any_report_post() {
    let temp = tempfile::tempdir().unwrap();
    let worker = actor(temp.path(), 0).await;
    let (transport, bodies, server) = fixture(temp.path(), "completed").await;
    *transport.block_prepare.lock().unwrap() = Some(pending_directory(temp.path()));
    assert!(run(
        worker.clone(),
        &transport,
        "account-a".into(),
        "player-a".into(),
        0
    )
    .await
    .is_err());
    assert!(bodies.lock().unwrap().is_empty());
    worker.join();
    server.abort();
}

#[tokio::test]
async fn shutdown_drains_the_admitted_report_and_keeps_its_original_request_if_local_ack_is_lost() {
    let temp = tempfile::tempdir().unwrap();
    let worker = actor(temp.path(), 0).await;
    let (transport, bodies, server) = fixture(temp.path(), "pause").await;
    let lifecycle = Arc::new(super::super::lifecycle::Lifecycle::default());
    let busy = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let guard = super::super::components::Busy::admitted(&busy, &lifecycle).unwrap();
    let running = worker.clone();
    let network = transport.clone();
    let task = tokio::spawn(async move {
        let _guard = guard;
        run(running, &network, "account-a".into(), "player-a".into(), 0).await
    });
    transport.started.notified().await;
    assert!(busy.load(Ordering::Acquire));
    let stopped = worker.clone();
    let shutdown = tokio::spawn(async move {
        lifecycle
            .prepare(|| stopped.shutdown(), async move {
                tokio::task::spawn_blocking(move || worker.join())
                    .await
                    .unwrap();
                Ok(())
            })
            .await
    });
    tokio::task::yield_now().await;
    assert!(!shutdown.is_finished());
    transport.release.notify_one();
    assert!(task.await.unwrap().is_err());
    shutdown.await.unwrap().unwrap();
    assert!(!busy.load(Ordering::Acquire));
    let worker = actor(temp.path(), 0).await;
    run(
        worker.clone(),
        &transport,
        "account-a".into(),
        "player-a".into(),
        0,
    )
    .await
    .unwrap();
    let output = bodies.lock().unwrap().clone();
    assert_eq!(output.len(), 2);
    assert_eq!(output[0], output[1]);
    drop(output);
    worker.join();
    server.abort();
}
