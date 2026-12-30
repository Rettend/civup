use super::*;
use crate::companion::model::now_ms;
use std::sync::{atomic::AtomicBool, Mutex};
use tokio::{io::AsyncWriteExt, net::TcpListener};

fn saved_bundle(root: &Path) -> (PathBuf, Bundle) {
    let mut entries = super::super::receipt_store::Receipts::open(root)
        .unwrap()
        .entries()
        .unwrap();
    let (_, path, bundle) = entries.pop().expect("prepared upload");
    (path, bundle)
}

fn assert_no_receipts(root: &Path) {
    let store = super::super::receipt_store::Receipts::read_only(root);
    assert!(store.paths().unwrap().is_empty());
}

fn interrupted_zip(root: &Path) {
    let (_, file) = super::super::receipt_store::ZipStage::create(root).unwrap();
    file.set_len(23).unwrap();
    file.sync_all().unwrap();
    drop(file);
    let legacy = tempfile::NamedTempFile::new_in(root).unwrap();
    legacy.as_file().set_len(17).unwrap();
    let (file, _) = legacy.keep().unwrap();
    drop(file); // No destructor cleanup: both interrupted ZIP names survive.
}

#[derive(Clone)]
struct FixtureTransport {
    local: bool,
    origin: String,
    client: reqwest::Client,
    context: CaptureContext,
    revision: Arc<AtomicU64>,
    generation: u64,
}
impl Transport for FixtureTransport {
    fn analyzer(&self) -> Option<Analyzer> {
        self.local.then_some(|path, _, _, capture| {
            assert_eq!(capture.phase.as_deref(), Some("reported"));
            assert_eq!(capture.attempt_id.as_deref(), Some("attempt-a"));
            let input = zip::ZipArchive::new(File::open(path).unwrap()).unwrap();
            if capture.save_window.is_none() {
                assert!(input.file_names().any(|n| n.ends_with("CombatLog.csv")));
            } else {
                assert_eq!(input.len(), 2);
            }
            Ok(super::tests::details_package(json!({})))
        })
    }
    fn current(&self) -> Result<()> {
        if self.revision.load(Ordering::Acquire) == self.generation {
            Ok(())
        } else {
            Err(Failure::new("account_changed"))
        }
    }
    fn queued_credentials(&self) -> impl FnOnce() -> Result<()> + Send + 'static {
        let reserved = self.clone();
        move || reserved.current()
    }
    async fn context(&self, _: &str) -> Result<CaptureContext> {
        self.current()?;
        let response = self
            .send(
                reqwest::Method::GET,
                "/api/games/session-a/capture-context",
                None,
                None,
            )
            .await?;
        serde_json::from_value(response).map_err(|e| Failure::diagnostic("request_failed", e))
    }
    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        stream: Option<(reqwest::Body, u64)>,
    ) -> Result<Value> {
        self.current()?;
        let mut request = self
            .client
            .request(method, format!("{}{path}", self.origin))
            .bearer_auth("synthetic-account-a");
        if let Some(body) = body {
            request = request.json(&body);
        }
        if let Some((body, length)) = stream {
            request = request.body(body).header("Content-Length", length);
        }
        let response = request
            .send()
            .await
            .map_err(|e| Failure::diagnostic("upload_interrupted", e))?;
        let status = response.status().as_u16();
        let result = response
            .json()
            .await
            .map_err(|e| Failure::diagnostic("upload_interrupted", e))?;
        self.current()?;
        if path.ends_with("/analysis") && super::super::details::disabled(status, &result) {
            return Err(Failure::new("details_disabled"));
        }
        Ok(result)
    }
}
#[derive(Default)]
struct Observed {
    requests: Vec<String>,
    parts: Vec<(String, u64, String)>,
    size: u64,
    init_bodies: Vec<Value>,
    init_ids: std::collections::BTreeMap<String, (String, u64)>,
    aborted: Vec<String>,
}

async fn fixture() -> (
    FixtureTransport,
    Arc<Mutex<Observed>>,
    tokio::task::JoinHandle<()>,
) {
    fixture_losing("part").await
}
async fn fixture_losing(
    fault: &'static str,
) -> (
    FixtureTransport,
    Arc<Mutex<Observed>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut context: CaptureContext = serde_json::from_value(json!({
        "schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a",
        "sessionId":"session-a","matchId":"match-a","attemptId":"attempt-a","revision":1,
        "sessionVersion":3,"settingsRevision":2,"expiresAt":now_ms()+120000,"phase":if fault=="unreported" {"active"} else {"reported"},"publication":"public-after-match"
    })).unwrap();
    if fault == "earlier" {
        context.match_id = Some(context.session_id.clone());
        context.save_window = Some(super::super::model::SaveWindow {
            after: 1,
            before: Some(now_ms() + 60_000),
        });
        context.slots = serde_json::from_value(json!([
            {"slot":0,"playerId":"player-a","team":0,"leader":"LEADER_A"},
            {"slot":1,"playerId":"player-b","team":1,"leader":"LEADER_B"}
        ]))
        .unwrap();
    }
    let transport = FixtureTransport {
        local: matches!(fault, "unreported" | "details" | "earlier"),
        origin: format!("http://{}", listener.local_addr().unwrap()),
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap(),
        context: context.clone(),
        revision: Arc::new(AtomicU64::new(0)),
        generation: 0,
    };
    let observed = Arc::new(Mutex::new(Observed::default()));
    let output = observed.clone();
    let lost = AtomicBool::new(false);
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                if socket.read_exact(&mut byte).await.is_err() {
                    break;
                }
                head.push(byte[0]);
                assert!(head.len() <= 8192);
            }
            let header = String::from_utf8(head).unwrap();
            let path = header
                .lines()
                .next()
                .unwrap()
                .split_whitespace()
                .nth(1)
                .unwrap()
                .to_owned();
            assert!(header
                .to_lowercase()
                .contains("authorization: bearer synthetic-account-a"));
            let length = header
                .lines()
                .find_map(|line| {
                    line.to_lowercase()
                        .strip_prefix("content-length:")
                        .and_then(|v| v.trim().parse::<u64>().ok())
                })
                .unwrap_or(0);
            let mut remaining = length;
            let mut buffer = [0u8; CHUNK];
            let mut digest = Sha256::new();
            let mut json_body = Vec::new();
            while remaining > 0 {
                let n = (remaining as usize).min(CHUNK);
                socket.read_exact(&mut buffer[..n]).await.unwrap();
                digest.update(&buffer[..n]);
                if !path.contains("/parts/") {
                    json_body.extend_from_slice(&buffer[..n]);
                    assert!(json_body.len() <= 4096);
                }
                remaining -= n as u64;
            }
            output.lock().unwrap().requests.push(path.clone());
            let response = if path.ends_with("capture-context") {
                serde_json::to_value(&context).unwrap()
            } else if path == "/api/games/session-a/attempts/attempt-a/analysis" {
                check_details(&json_body).unwrap();
                if fault == "earlier" && !lost.swap(true, Ordering::AcqRel) {
                    json!({"code":"uploads_disabled"})
                } else {
                    json!({"artifactId":"attempt-a","status":if fault == "earlier" {"retained"} else {"stored"}})
                }
            } else if path == "/api/account/session" {
                json!({"user":{"accountId":"account-a","playerId":"player-a"}})
            } else if path == "/api/external-games" {
                let body: Value = serde_json::from_slice(&json_body).unwrap();
                assert_eq!(body.as_object().unwrap().len(), 2);
                assert_eq!(body["action"], "upload-finished-game");
                assert!(body["commandKey"].as_str().unwrap().starts_with("manual-"));
                json!({"archiveKind":"external","gameId":"external-a","accountId":"account-a","playerId":"player-a","completion":"uploader-attested","publication":"public-after-verification","uploadMode":"manual-only"})
            } else if path.ends_with("/init") {
                let body: Value = serde_json::from_slice(&json_body).unwrap();
                assert!(body["requestId"].as_str().is_some_and(|v| !v.is_empty()));
                output.lock().unwrap().init_bodies.push(body.clone());
                output.lock().unwrap().size = body["fileSizeBytes"].as_u64().unwrap();
                let id = {
                    let mut out = output.lock().unwrap();
                    let count = out.init_ids.len();
                    out.init_ids
                        .entry(body["requestId"].as_str().unwrap().to_owned())
                        .or_insert_with(|| {
                            (
                                if count == 0 {
                                    "upload-a".into()
                                } else {
                                    format!("upload-{}", count + 1)
                                },
                                body["fileSizeBytes"].as_u64().unwrap(),
                            )
                        })
                        .0
                        .clone()
                };
                if fault == "init" && !lost.swap(true, Ordering::AcqRel) {
                    continue;
                }
                let status = if fault == "recovery-busy" && lost.load(Ordering::Acquire) {
                    "completing"
                } else if fault == "closed"
                    || (fault == "abort-lost" && !output.lock().unwrap().aborted.is_empty())
                {
                    "closed"
                } else if fault == "uploaded" {
                    "uploaded"
                } else if fault == "initializing" && output.lock().unwrap().init_bodies.len() <= 3 {
                    "initializing"
                } else if fault == "complete" && lost.load(Ordering::Acquire) {
                    "uploaded"
                } else {
                    "pending_upload"
                };
                json!({"ok":true,"requestId":body["requestId"],"id":id,"partSizeBytes":PART_BYTES,"status":status})
            } else if path.ends_with("/uploads") {
                let body: Value = serde_json::from_slice(&json_body).unwrap();
                assert_eq!(body["captureVersion"], CAPTURE_VERSION);
                if fault == "approval" && !lost.swap(true, Ordering::AcqRel) {
                    continue;
                }
                let repeated = output
                    .lock()
                    .unwrap()
                    .requests
                    .iter()
                    .filter(|p| p.ends_with("/uploads"))
                    .count()
                    > 1;
                if repeated {
                    json!({"artifactId":"artifact-a","idempotent":true})
                } else if path.starts_with("/api/external-games/") {
                    assert_eq!(body.as_object().unwrap().len(), 3);
                    json!({"artifactId":"artifact-a","publication":"public-after-verification","uploadMode":"manual-only"})
                } else {
                    json!({"artifactId":"artifact-a","publication":"public-after-match"})
                }
            } else if path.contains("/parts/") {
                output.lock().unwrap().parts.push((
                    path.clone(),
                    length,
                    format!("{:x}", digest.finalize()),
                ));
                if matches!(
                    fault,
                    "part" | "abort-completed" | "recovery-busy" | "abort-lost"
                ) && !lost.swap(true, Ordering::AcqRel)
                {
                    continue;
                }
                let number = path.rsplit('/').next().unwrap().parse::<u32>().unwrap();
                json!({"ok":true,"partNumber":number,"etag":format!("part-{number}")})
            } else if path.ends_with("/abort") {
                output.lock().unwrap().aborted.push(path.clone());
                if fault == "abort-lost" && output.lock().unwrap().aborted.len() == 1 {
                    continue;
                }
                if fault == "abort-completed" {
                    json!({"ok":true,"completed":true})
                } else {
                    json!({"ok":true,"aborted":true})
                }
            } else if path.ends_with("/complete") {
                let body: Value = serde_json::from_slice(&json_body).unwrap();
                assert_eq!(body["parts"][0]["partNumber"], 1);
                assert_eq!(body["parts"][0]["etag"], "part-1");
                if fault == "complete" && !lost.swap(true, Ordering::AcqRel) {
                    continue;
                }
                let id = path.split('/').nth(4).unwrap();
                let size = output
                    .lock()
                    .unwrap()
                    .init_ids
                    .values()
                    .find(|(upload, _)| upload == id)
                    .unwrap()
                    .1;
                json!({"ok":true,"id":id,"size":size,"etag":"complete"})
            } else {
                panic!("unexpected fixture route {path}");
            };
            let bytes = serde_json::to_vec(&response).unwrap();
            let status = if response["code"] == "uploads_disabled" {
                "413 Payload Too Large"
            } else {
                "200 OK"
            };
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n", bytes.len()).as_bytes()).await.unwrap();
            socket.write_all(&bytes).await.unwrap();
        }
    });
    (transport, observed, server)
}

#[tokio::test]
async fn lost_init_response_and_pending_receipt_resume_exact_body_after_restart() {
    for fault in ["init", "initializing"] {
        let temp = tempfile::tempdir().unwrap();
        let (transport, observed, server) = fixture_losing(fault).await;
        let actor = capture(temp.path(), &transport.context, 1024).await;
        let root = temp.path().join("upload");
        let store = super::super::receipt_store::Receipts::open(&root).unwrap();
        interrupted_zip(&store.canonical(&transport.context).unwrap());
        let epoch = actor.epoch.load(Ordering::Acquire);
        let progress = Arc::new(Mutex::new(Progress::default()));
        assert!(run(
            actor.clone(),
            transport.clone(),
            "session-a".into(),
            root.clone(),
            epoch,
            progress.clone(),
            None
        )
        .await
        .is_err());
        let saved = saved_bundle(&root).1;
        assert!(saved.init_uncertain);
        assert!(saved.init.is_some());
        assert!(saved.upload_id.is_none());
        actor.join();
        let actor = Actor::start(
            temp.path().join("archive"),
            temp.path().join("preferences.json"),
            None,
        )
        .unwrap();
        run(
            actor.clone(),
            transport,
            "session-a".into(),
            root.clone(),
            0,
            progress,
            None,
        )
        .await
        .unwrap();
        assert_no_receipts(&root);
        let output = observed.lock().unwrap();
        assert_eq!(
            output.init_bodies.len(),
            if fault == "initializing" { 4 } else { 2 }
        );
        assert!(output
            .init_bodies
            .iter()
            .all(|body| body == &output.init_bodies[0]));
        assert_eq!(
            output
                .requests
                .iter()
                .filter(|p| p.ends_with("/uploads"))
                .count(),
            1
        );
        assert_eq!(output.parts.len(), 1);
        actor.join();
        server.abort();
    }
}

#[tokio::test]
async fn terminal_and_legacy_uncertain_init_never_manufacture_new_server_identity() {
    for fault in ["closed", "uploaded"] {
        let temp = tempfile::tempdir().unwrap();
        let (transport, observed, server) = fixture_losing(fault).await;
        let actor = capture(temp.path(), &transport.context, 1024).await;
        let root = temp.path().join("upload");
        let epoch = actor.epoch.load(Ordering::Acquire);
        let progress = Arc::new(Mutex::new(Progress::default()));
        assert_eq!(
            run(
                actor.clone(),
                transport.clone(),
                "session-a".into(),
                root.clone(),
                epoch,
                progress.clone(),
                None
            )
            .await
            .unwrap_err()
            .code,
            "upload_recovery_required"
        );
        assert!(saved_bundle(&root).0.join("bundle.zip").is_file());
        assert!(observed.lock().unwrap().parts.is_empty());
        let (path, mut bundle) = saved_bundle(&root);
        bundle.init = None;
        bundle.init_terminal = false;
        save(&path, &bundle).await.unwrap();
        let requests = observed.lock().unwrap().requests.len();
        assert_eq!(
            run(
                actor.clone(),
                transport,
                "session-a".into(),
                root,
                epoch,
                progress,
                None
            )
            .await
            .unwrap_err()
            .code,
            "upload_recovery_required"
        );
        assert_eq!(observed.lock().unwrap().requests.len(), requests + 1); // fresh context only; no init/parts
        actor.join();
        server.abort();
    }
}

#[tokio::test]
async fn lost_registration_ack_uses_existing_artifact_and_canonical_version_not_a_new_upload() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("approval").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let root = temp.path().join("upload");
    let epoch = actor.epoch.load(Ordering::Acquire);
    let progress = Arc::new(Mutex::new(Progress::default()));
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        root.clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    assert!(saved_bundle(&root).1.artifact_id.is_none());
    run(
        actor.clone(),
        transport,
        "session-a".into(),
        root,
        epoch,
        progress,
        None,
    )
    .await
    .unwrap();
    let output = observed.lock().unwrap();
    assert_eq!(
        output
            .requests
            .iter()
            .filter(|p| p.ends_with("/init"))
            .count(),
        2
    );
    assert_eq!(
        output
            .requests
            .iter()
            .filter(|p| p.ends_with("/uploads"))
            .count(),
        2
    );
    assert_eq!(output.parts.len(), 1);
    actor.join();
    server.abort();
}
#[tokio::test]
async fn explicit_external_upload_resumes_same_zip_without_canonical_association_or_capture_queue()
{
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture().await;
    let actor = Actor::start(
        temp.path().join("archive"),
        temp.path().join("prefs.json"),
        None,
    )
    .unwrap();
    let source = temp.path().join("practice.Civ6Save");
    fs::write(&source, [3; 4096]).unwrap();
    let root = temp.path().join("manual");
    let store = super::super::receipt_store::Receipts::open(&root).unwrap();
    interrupted_zip(&store.manual("account-a", "player-a", true).unwrap());
    let progress = Arc::new(Mutex::new(Progress::default()));
    assert!(manual_start(
        actor.clone(),
        transport.clone(),
        vec![source],
        root.clone(),
        0,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let bundle = saved_bundle(&root).1;
    assert!(bundle.context.is_none());
    assert!(bundle.tickets.is_empty());
    assert!(bundle.external.is_some());
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        0
    );
    actor.join();
    let actor = Actor::start(
        temp.path().join("archive"),
        temp.path().join("prefs.json"),
        None,
    )
    .unwrap();
    manual_resume(actor.clone(), transport, root, 0, progress.clone(), None)
        .await
        .unwrap();
    assert_eq!(
        progress.lock().unwrap().external_game_id.as_deref(),
        Some("external-a")
    );
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        0
    );
    let output = observed.lock().unwrap();
    assert!(!output
        .requests
        .iter()
        .any(|p| p.contains("/attempts/") || p.ends_with("capture-context")));
    assert_eq!(
        output
            .requests
            .iter()
            .filter(|p| p.as_str() == "/api/external-games")
            .count(),
        1
    );
    assert_eq!(output.parts[0], output.parts[1]);
    actor.join();
    server.abort();
}
#[tokio::test]
async fn uploaded_init_receipt_only_replays_existing_registration_and_completion() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("complete").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let root = temp.path().join("upload");
    let epoch = actor.epoch.load(Ordering::Acquire);
    let progress = Arc::new(Mutex::new(Progress::default()));
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        root.clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    assert!(saved_bundle(&root).1.artifact_id.is_some());
    run(
        actor.clone(),
        transport,
        "session-a".into(),
        root,
        epoch,
        progress,
        None,
    )
    .await
    .unwrap();
    let output = observed.lock().unwrap();
    assert_eq!(output.parts.len(), 1);
    assert_eq!(
        output
            .requests
            .iter()
            .filter(|p| p.ends_with("/uploads"))
            .count(),
        1
    );
    assert_eq!(
        output
            .requests
            .iter()
            .filter(|p| p.ends_with("/complete"))
            .count(),
        2
    );
    assert_eq!(output.init_bodies[0], output.init_bodies[1]);
    actor.join();
    server.abort();
}

#[derive(Clone)]
struct ScopedTransport {
    inner: FixtureTransport,
    context: CaptureContext,
    fail_after_complete: bool,
    fail_next_context: Arc<AtomicBool>,
}
impl Transport for ScopedTransport {
    fn analyzer(&self) -> Option<Analyzer> {
        None
    }
    fn queued_credentials(&self) -> impl FnOnce() -> Result<()> + Send + 'static {
        self.inner.queued_credentials()
    }
    fn current(&self) -> Result<()> {
        self.inner.current()
    }
    async fn context(&self, _: &str) -> Result<CaptureContext> {
        self.current()?;
        if self.fail_next_context.swap(false, Ordering::AcqRel) {
            return Err(Failure::new("upload_interrupted"));
        }
        Ok(self.context.clone())
    }
    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        stream: Option<(reqwest::Body, u64)>,
    ) -> Result<Value> {
        let result = self.inner.send(method, path, body, stream).await?;
        if path.ends_with("/complete") && self.fail_after_complete {
            self.fail_next_context.store(true, Ordering::Release);
        }
        Ok(result)
    }
}

#[tokio::test]
async fn queued_completed_receipt_cannot_finish_tickets_after_account_replacement_without_a_selected_context(
) {
    let temp = tempfile::tempdir().unwrap();
    let (inner, observed, server) = fixture_losing("none").await;
    let actor = capture(temp.path(), &inner.context, 1024).await;
    let root = temp.path().join("recording-upload");
    let progress = Arc::new(Mutex::new(Progress::default()));
    let epoch = actor.epoch.load(Ordering::Acquire);
    let mut transport = ScopedTransport {
        context: inner.context.clone(),
        inner,
        fail_after_complete: true,
        fail_next_context: Arc::new(AtomicBool::new(false)),
    };
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        root.clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let (path, original) = saved_bundle(&root);
    assert!(original.server_completed && !original.local_reconciled);
    let tickets = original
        .tickets
        .iter()
        .map(|v| UploadSerde::deserialize(v.clone().into_deserializer()).unwrap())
        .collect::<Vec<_>>();
    let pending = actor
        .call(|r| {
            assert!(r.context.is_none());
            Ok(r.store()?.status()?.pending_uploads)
        })
        .await
        .unwrap();
    assert!(pending > 0);
    let (entered, ready) = tokio::sync::oneshot::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let queued_actor = actor.clone();
    let blocker = tokio::spawn(async move {
        queued_actor
            .call(move |r| {
                assert!(r.context.is_none());
                let _ = entered.send(());
                blocked.recv().unwrap();
                Ok(())
            })
            .await
    });
    ready.await.unwrap();
    transport.fail_after_complete = false;
    let context = transport.context.clone();
    let completion_error = {
        let completion = finish(&actor, &transport, &context, &tickets, epoch);
        tokio::pin!(completion);
        // Scoped context refresh is immediately ready. This poll puts the actual
        // completion closure behind the barrier before changing the generation.
        std::future::poll_fn(|cx| {
            assert!(std::future::Future::poll(completion.as_mut(), cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        transport.inner.revision.store(1, Ordering::Release);
        assert_eq!(actor.epoch.load(Ordering::Acquire), epoch);
        release.send(()).unwrap();
        blocker.await.unwrap().unwrap();
        // No Tokio credential-watch cancellation wraps this call: the actor job's
        // reserved-generation verifier itself must return the error.
        completion.await.unwrap_err()
    };
    assert_eq!(completion_error.code, "account_changed");
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        pending
    );
    assert!(!read_bundle(&path).unwrap().unwrap().local_reconciled);
    let requests = observed.lock().unwrap().requests.len();
    transport.inner.revision.store(2, Ordering::Release);
    transport.inner.generation = 2;
    run(
        actor.clone(),
        transport,
        "session-a".into(),
        root,
        epoch,
        progress,
        None,
    )
    .await
    .unwrap();
    assert!(!path.exists());
    assert_eq!(observed.lock().unwrap().requests.len(), requests);
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        0
    );
    actor.join();
    server.abort();
}

#[tokio::test]
async fn completed_a_with_failed_local_finish_survives_b_upload_and_reconciles_after_restart_without_uploading_again(
) {
    let temp = tempfile::tempdir().unwrap();
    let (inner, observed, server) = fixture_losing("none").await;
    let actor = capture(temp.path(), &inner.context, 1024).await;
    let root = temp.path().join("recording-upload");
    let progress = Arc::new(Mutex::new(Progress::default()));
    let a = ScopedTransport {
        context: inner.context.clone(),
        inner: inner.clone(),
        fail_after_complete: true,
        fail_next_context: Arc::new(AtomicBool::new(false)),
    };
    let epoch = actor.epoch.load(Ordering::Acquire);
    assert!(run(
        actor.clone(),
        a.clone(),
        "session-a".into(),
        root.clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let (a_path, a_bundle) = saved_bundle(&root);
    assert!(a_bundle.server_completed);
    assert!(!a_bundle.local_reconciled);
    assert!(a_path.join("bundle.zip").is_file());
    let mut b_context = inner.context.clone();
    b_context.account_id = Some("account-b".into());
    b_context.player_id = "player-b".into();
    b_context.session_id = "session-b".into();
    b_context.attempt_id = Some("attempt-b".into());
    let auth = b_context.association().unwrap();
    actor
        .call(move |r| {
            let artifact = r.store()?.list("", 1)?;
            r.store()?
                .queue_manual_upload(&artifact[0].sha256, &auth, now_ms())?;
            Ok(())
        })
        .await
        .unwrap();
    let b = ScopedTransport {
        context: b_context,
        inner: inner.clone(),
        fail_after_complete: false,
        fail_next_context: Arc::new(AtomicBool::new(false)),
    };
    run(
        actor.clone(),
        b,
        "session-b".into(),
        root.clone(),
        epoch,
        progress.clone(),
        None,
    )
    .await
    .unwrap();
    let saved_a = read_bundle(&a_path).unwrap().unwrap();
    assert!(saved_a.server_completed && !saved_a.local_reconciled);
    assert!(a_path.join("bundle.zip").is_file());
    assert_eq!(
        super::super::receipt_store::Receipts::open(&root)
            .unwrap()
            .entries()
            .unwrap()
            .len(),
        1
    );
    let requests = observed.lock().unwrap().requests.len();
    actor.join();
    let actor = Actor::start(
        temp.path().join("archive"),
        temp.path().join("preferences.json"),
        None,
    )
    .unwrap();
    run(
        actor.clone(),
        ScopedTransport {
            fail_after_complete: false,
            ..a
        },
        "session-a".into(),
        root,
        0,
        progress,
        None,
    )
    .await
    .unwrap();
    assert_eq!(observed.lock().unwrap().requests.len(), requests);
    assert!(!a_path.exists());
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        0
    );
    actor.join();
    server.abort();
}

#[tokio::test]
async fn paused_receipts_protect_done_inputs_from_retention_and_delete_across_restart() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, _, server) = fixture_losing("none").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let root = temp.path().join("recording-upload");
    let context = transport.context.clone();
    let inputs = actor
        .call(move |r| r.bundle_inputs(&context))
        .await
        .unwrap();
    let hash = inputs[0].0.sha256.clone();
    let tickets = inputs.iter().map(|(t, _)| t.clone()).collect::<Vec<_>>();
    let context = transport.context.clone();
    let done = tickets.clone();
    actor
        .call(move |r| r.finish(&done, &context))
        .await
        .unwrap();
    let path = super::super::receipt_store::Receipts::open(&root)
        .unwrap()
        .canonical(&transport.context)
        .unwrap();
    let bundle = build(
        &path,
        transport.context.clone(),
        inputs,
        Vec::new(),
        json!({}),
        &actor.epoch,
        actor.epoch.load(Ordering::Acquire),
    )
    .unwrap();
    save(&path, &bundle).await.unwrap();
    actor.invalidate();
    let pinned = hash.clone();
    actor
        .call(move |r| {
            r.last_now = now_ms() + 86_400_000;
            r.retain(r.last_now)?;
            assert_eq!(r.store()?.status()?.artifacts, 1);
            assert_eq!(
                r.delete_saved(&pinned).unwrap_err().code,
                "recording_pinned"
            );
            Ok(())
        })
        .await
        .unwrap();
    actor.join();
    let actor = Actor::start(
        temp.path().join("archive"),
        temp.path().join("preferences.json"),
        None,
    )
    .unwrap();
    actor
        .call(move |r| {
            r.last_now = now_ms() + 86_400_000;
            r.retain(r.last_now)?;
            assert_eq!(r.delete_saved(&hash).unwrap_err().code, "recording_pinned");
            Ok(())
        })
        .await
        .unwrap();
    let mut bundle = read_bundle(&path).unwrap().unwrap();
    bundle.server_completed = true;
    bundle.local_reconciled = true;
    archive_receipt(&path, &bundle).unwrap();
    actor
        .call(|r| {
            r.last_now = now_ms() + 86_400_000;
            r.retain(r.last_now)?;
            assert_eq!(r.store()?.status()?.artifacts, 0);
            Ok(())
        })
        .await
        .unwrap();
    actor.join();
    server.abort();
}

/// Contexts last two minutes, which a busy machine can spend on one test.
fn renewed(context: &CaptureContext) -> CaptureContext {
    let mut context = context.clone();
    context.expires_at = now_ms() + 120_000;
    context
}

#[tokio::test]
async fn a_replaced_link_deletes_its_unfinished_uploads_and_frees_their_saves() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, _, server) = fixture_losing("none").await;
    let context = transport.context.clone();
    let actor = capture(temp.path(), &context, 1024).await;
    let root = temp.path().join("recording-upload");
    let inputs = actor
        .call(move |r| r.bundle_inputs(&renewed(&context)))
        .await
        .unwrap();
    let hash = inputs[0].0.sha256.clone();
    let receipts = super::super::receipt_store::Receipts::open(&root).unwrap();
    // One upload was only being prepared, the other has its ZIP and was cut off.
    let mut earlier = transport.context.clone();
    for id in ["attempt-earlier", "attempt-older", "attempt-oldest"] {
        earlier.attempt_id = Some(id.into());
        receipts.canonical(&earlier).unwrap();
    }
    let path = receipts.canonical(&transport.context).unwrap();
    let bundle = build(
        &path,
        transport.context.clone(),
        inputs,
        Vec::new(),
        json!({}),
        &actor.epoch,
        actor.epoch.load(Ordering::Acquire),
    )
    .unwrap();
    save(&path, &bundle).await.unwrap();
    assert!(storage_summary(&root).2);

    let mut relinked = renewed(&transport.context);
    relinked.attempt_id = Some("attempt-b".into());
    relinked.phase = Some("active".into());
    // Four unfinished uploads are as many as are kept.
    assert_eq!(
        receipts.canonical(&relinked).unwrap_err().code,
        "upload_storage_full"
    );
    let next = relinked.clone();
    actor
        .call(move |r| {
            let epoch = r.epoch.load(Ordering::Acquire);
            r.associate(relinked, 0, epoch)?;
            assert_eq!(r.store()?.status()?.pending_uploads, 0);
            r.delete_saved(&hash)
        })
        .await
        .unwrap();
    assert!(!storage_summary(&root).2);
    assert!(!path.exists() && receipts.paths().unwrap().is_empty());
    receipts.canonical(&next).unwrap();
    actor.join();
    server.abort();
}

#[tokio::test]
async fn cumulative_adapter_bundles_more_than_32_retained_tickets_including_done_after_restart() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, _, server) = fixture().await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let context = transport.context.clone();
    let hash = actor
        .call(move |r| {
            let context = renewed(&context);
            let inputs = r.bundle_inputs(&context)?;
            let tickets = inputs
                .iter()
                .map(|(ticket, _)| ticket.clone())
                .collect::<Vec<_>>();
            r.finish(&tickets, &context)?;
            Ok(tickets[0].sha256.clone())
        })
        .await
        .unwrap();
    for index in 0..40 {
        fs::write(
            temp.path()
                .join("source")
                .join(format!("save-{index}.Civ6Save")),
            [index as u8 + 1; 1024],
        )
        .unwrap();
    }
    let context = transport.context.clone();
    let now = now_ms();
    actor
        .call(move |r| {
            for step in 1..500 {
                r.store()?
                    .scan_step(now + step * 2000, civup_native::Budget::default())?;
            }
            let auth = renewed(&context).association()?;
            for artifact in r.store()?.list("", 100)? {
                if artifact.sha256 != hash {
                    r.store()?
                        .queue_manual_upload(&artifact.sha256, &auth, now_ms())?;
                }
            }
            assert_eq!(r.store()?.status()?.pending_uploads, 40);
            Ok(())
        })
        .await
        .unwrap();
    actor.join();
    let actor = Actor::start(
        temp.path().join("archive"),
        temp.path().join("preferences.json"),
        None,
    )
    .unwrap();
    let context = transport.context.clone();
    let inputs = actor
        .call(move |r| r.bundle_inputs(&renewed(&context)))
        .await
        .unwrap();
    assert_eq!(inputs.len(), 41);
    let root = temp.path().join("cumulative");
    let bundle = build(
        &root,
        transport.context,
        inputs,
        Vec::new(),
        json!({}),
        &actor.epoch,
        0,
    )
    .unwrap();
    assert_eq!(bundle.tickets.len(), 41);
    let zip = zip::ZipArchive::new(File::open(root.join("bundle.zip")).unwrap()).unwrap();
    assert_eq!(zip.len(), 42);
    actor.join();
    server.abort();
}

#[tokio::test]
async fn game_details_pick_up_an_earlier_link_without_tickets_or_a_current_selection() {
    use super::super::save_header::tests::seeded;
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("earlier").await;
    let source = temp.path().join("saves");
    fs::create_dir(&source).unwrap();
    let actor = Actor::start(
        temp.path().join("archive"),
        temp.path().join("prefs.json"),
        None,
    )
    .unwrap();
    let folder = source.clone();
    actor
        .call(move |r| {
            r.preferences(true, false, 30, Some(folder))?;
            for i in 0..4 {
                r.scan_at(now_ms() + i * 2000);
            }
            Ok(())
        })
        .await
        .unwrap();
    let save = seeded(
        1,
        4,
        &[
            (0, "LEADER_A", "CIVILIZATION_A", 3),
            (1, "LEADER_B", "CIVILIZATION_B", 3),
        ],
    );
    let path = source.join("old.Civ6Save");
    fs::write(&path, save).unwrap();
    let context = transport.context.clone();
    let epoch = actor
        .call(move |r| {
            for i in 0..12 {
                r.scan_at(now_ms() + 10000 + i * 2000);
            }
            r.sort_saves(&context)?;
            assert_eq!(r.store()?.status()?.pending_uploads, 0);
            assert_eq!(r.store()?.pending_game_details("account-a")?, ["session-a"]);
            r.preferences(true, true, 30, None)?;
            assert!(r.context.is_none());
            Ok(r.epoch.load(Ordering::Acquire))
        })
        .await
        .unwrap();
    let result = automatic_run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        temp.path().join("upload"),
        epoch,
        Arc::default(),
        None,
    )
    .await;
    assert_eq!(result.unwrap_err().code, "details_disabled");
    actor
        .call(|r| {
            assert_eq!(r.store()?.pending_game_details("account-a")?, ["session-a"]);
            Ok(())
        })
        .await
        .unwrap();
    automatic_run(
        actor.clone(),
        transport,
        "session-a".into(),
        temp.path().join("upload"),
        epoch,
        Arc::default(),
        None,
    )
    .await
    .unwrap();
    actor
        .call(|r| {
            assert!(r.store()?.pending_game_details("account-a")?.is_empty());
            assert_eq!(r.store()?.status()?.artifacts, 1);
            Ok(())
        })
        .await
        .unwrap();
    assert!(path.exists());
    assert_eq!(
        observed
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|p| p.ends_with("/analysis"))
            .count(),
        2
    );
    assert!(observed.lock().unwrap().parts.is_empty());
    actor.join();
    server.abort();
}

#[tokio::test]
async fn game_details_never_resume_a_multipart_match_zip() {
    let temp = tempfile::tempdir().unwrap();
    let (mut transport, observed, server) = fixture_losing("init").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let root = temp.path().join("upload");
    let epoch = actor.epoch.load(Ordering::Acquire);
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        root.clone(),
        epoch,
        Arc::default(),
        None
    )
    .await
    .is_err());
    assert!(saved_bundle(&root).1.init_uncertain);
    transport.local = true;
    observed.lock().unwrap().requests.clear();
    let error = automatic_run(
        actor.clone(),
        transport,
        "session-a".into(),
        root,
        epoch,
        Arc::default(),
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "upload_recovery_required");
    assert!(observed
        .lock()
        .unwrap()
        .requests
        .iter()
        .all(|p| p.ends_with("/capture-context")));
    actor.join();
    server.abort();
}

#[tokio::test]
async fn game_details_wait_for_reporting_and_collect_final_log_rows() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("unreported").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let source = temp.path().join("Logs");
    fs::create_dir(&source).unwrap();
    let logs_root = temp.path().join("civ-logs");
    let logs = super::super::civ_logs::CivLogs::new(source.clone(), logs_root.clone());
    let context = transport.context.clone();
    let epoch = actor
        .call(move |r| {
            r.preferences(true, true, 30, None)?;
            let epoch = r.epoch.load(Ordering::Acquire);
            r.associate(context.clone(), 0, epoch)?;
            r.use_civ_logs(logs);
            assert!(!r.upload_ready(&context));
            let mut status = super::super::capture_options::Status::default();
            status.running = Some(true);
            r.capture_tick(status, now_ms());
            status.running = Some(false);
            r.capture_tick(status, now_ms() + 1_000);
            r.capture_tick(status, now_ms() + 20_000);
            assert_eq!(r.snapshot()?["resultPrompt"]["sessionId"], "session-a");
            assert!(!r.upload_ready(&context));
            Ok(epoch)
        })
        .await
        .unwrap();
    fs::write(source.join("CombatLog.csv"), "Game Turn, Attacker\n42, 0\n").unwrap();
    let root = temp.path().join("recording-upload");
    let refused = automatic_run(
        actor.clone(),
        transport,
        "session-a".into(),
        root.clone(),
        epoch,
        Arc::new(Mutex::new(Progress::default())),
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(refused.code, "game_not_completed");
    assert!(!observed
        .lock()
        .unwrap()
        .requests
        .iter()
        .any(|p| p.ends_with("/analysis")));
    server.abort();
    let (transport, observed, server) = fixture_losing("details").await;
    automatic_run(
        actor.clone(),
        transport,
        "session-a".into(),
        root.clone(),
        epoch,
        Arc::new(Mutex::new(Progress::default())),
        None,
    )
    .await
    .unwrap();
    assert_no_receipts(&root);
    assert!(observed.lock().unwrap().parts.is_empty());
    assert!(observed
        .lock()
        .unwrap()
        .requests
        .iter()
        .any(|p| p.ends_with("/analysis")));
    let logs = super::super::civ_logs::CivLogs::new(source, logs_root);
    let game = actor
        .call(|r| Ok(r.store()?.attempt_game("attempt-a")?.unwrap()))
        .await
        .unwrap();
    assert!(logs
        .entries(game)
        .unwrap()
        .iter()
        .any(|(name, _)| name.ends_with("CombatLog.csv")));
    actor.join();
    server.abort();
}

#[tokio::test]
async fn recording_bundles_include_civ_logs_for_the_linked_match_and_note_them_in_quality() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, _, server) = fixture().await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let source = temp.path().join("Logs");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("CombatLog.csv"), "Game Turn, Attacker\n1, 0\n").unwrap();
    fs::write(source.join("Lua.log"), "not uploaded").unwrap();
    let logs_root = temp.path().join("civ-logs");
    let context = transport.context.clone();
    let attempt = context.attempt_id.clone().unwrap();
    let logs = super::super::civ_logs::CivLogs::new(source.clone(), logs_root);
    let (inputs, logs, quality) = actor
        .call(move |r| {
            let inputs = r.bundle_inputs(&context)?;
            r.index_step();
            let game = r.store()?.attempt_game(&attempt)?.unwrap();
            // The recorder reads the logs every few seconds while the match is played.
            logs.collect(game, 0, false).unwrap();
            fs::write(
                source.join("CombatLog.csv"),
                "Game Turn, Attacker\n1, 0\n2, 1\n",
            )
            .unwrap();
            logs.collect(game, 0, true).unwrap();
            r.use_civ_logs(logs);
            let logs = r.log_inputs(&context)?;
            let mut quality = r.quality()?;
            quality["civLogs"] = r.log_summary(&context);
            Ok((inputs, logs, quality))
        })
        .await
        .unwrap();
    let root = temp.path().join("with-logs");
    let epoch = actor.epoch.load(Ordering::Acquire);
    build(
        &root,
        transport.context,
        inputs,
        logs,
        quality,
        &actor.epoch,
        epoch,
    )
    .unwrap();
    let mut zip = zip::ZipArchive::new(File::open(root.join("bundle.zip")).unwrap()).unwrap();
    let mut text = String::new();
    zip.by_name("logs/CombatLog.csv")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, "Game Turn, Attacker\n1, 0\n2, 1\n");
    assert!(zip.by_name("logs/Lua.log").is_err());
    let mut quality = String::new();
    zip.by_name("quality.json")
        .unwrap()
        .read_to_string(&mut quality)
        .unwrap();
    let quality: Value = serde_json::from_str(&quality).unwrap();
    assert_eq!(
        quality["quality"]["civLogs"]["files"][0]["name"],
        "CombatLog.csv"
    );
    actor.join();
    server.abort();
}

#[tokio::test]
async fn stop_recovers_original_init_aborts_exact_upload_and_requires_explicit_new_operation() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("part").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let roots = [
        temp.path().join("recording-upload"),
        temp.path().join("manual-game-upload"),
    ];
    let progress = Arc::new(Mutex::new(Progress::default()));
    let epoch = actor.epoch.load(Ordering::Acquire);
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        roots[0].clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let (path, before) = saved_bundle(&roots[0]);
    let id = format!("0-{}", path.file_name().unwrap().to_str().unwrap());
    recover(
        actor.clone(),
        transport.clone(),
        roots.clone(),
        (id.clone(), RecoveryAction::Stop),
        epoch,
        progress.clone(),
        None,
    )
    .await
    .unwrap();
    let stopped = read_bundle(&path).unwrap().unwrap();
    assert!(matches!(stopped.disposition, Some(Disposition::Stopped)));
    assert!(!stopped.server_completed);
    assert!(path.join("bundle.zip").exists());
    assert_eq!(
        observed.lock().unwrap().aborted,
        vec![format!(
            "/api/uploads/autosaves/{}/abort",
            before.upload_id.unwrap()
        )]
    );
    recover(
        actor.clone(),
        transport.clone(),
        roots.clone(),
        (id, RecoveryAction::RemoveLocal),
        epoch,
        progress.clone(),
        None,
    )
    .await
    .unwrap();
    assert!(!path.exists());
    let calls = observed.lock().unwrap().init_bodies.len();
    assert_eq!(
        automatic_run(
            actor.clone(),
            transport.clone(),
            "session-a".into(),
            roots[0].clone(),
            epoch,
            progress.clone(),
            None
        )
        .await
        .unwrap_err()
        .code,
        "upload_paused"
    );
    assert_eq!(observed.lock().unwrap().init_bodies.len(), calls);
    run(
        actor.clone(),
        transport,
        "session-a".into(),
        roots[0].clone(),
        epoch,
        progress,
        None,
    )
    .await
    .unwrap();
    let output = observed.lock().unwrap();
    assert_eq!(output.init_bodies[0], output.init_bodies[1]);
    assert_ne!(
        output.init_bodies[0]["requestId"],
        output.init_bodies.last().unwrap()["requestId"]
    );
    actor.join();
    server.abort();
}

#[tokio::test]
async fn abort_completed_response_reconciles_instead_of_deleting_published_recording() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("abort-completed").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let roots = [
        temp.path().join("recording-upload"),
        temp.path().join("manual-game-upload"),
    ];
    let progress = Arc::new(Mutex::new(Progress::default()));
    let epoch = actor.epoch.load(Ordering::Acquire);
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        roots[0].clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let (path, _) = saved_bundle(&roots[0]);
    let id = format!("0-{}", path.file_name().unwrap().to_str().unwrap());
    recover(
        actor.clone(),
        transport,
        roots,
        (id, RecoveryAction::Stop),
        epoch,
        progress.clone(),
        None,
    )
    .await
    .unwrap();
    assert!(!path.exists());
    assert_eq!(progress.lock().unwrap().state, "completed");
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        0
    );
    assert_eq!(observed.lock().unwrap().aborted.len(), 1);
    assert!(!observed
        .lock()
        .unwrap()
        .requests
        .iter()
        .any(|p| p.contains("/delete")));
    actor.join();
    server.abort();
}

#[tokio::test]
async fn legacy_uncertain_upload_requires_preserve_and_other_owner_cannot_dispose_it() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("init").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let roots = [
        temp.path().join("recording-upload"),
        temp.path().join("manual-game-upload"),
    ];
    let progress = Arc::new(Mutex::new(Progress::default()));
    let epoch = actor.epoch.load(Ordering::Acquire);
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        roots[0].clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let (path, mut bundle) = saved_bundle(&roots[0]);
    bundle.init = None;
    save(&path, &bundle).await.unwrap();
    let id = format!("0-{}", path.file_name().unwrap().to_str().unwrap());
    let calls = observed.lock().unwrap().init_bodies.len();
    assert_eq!(
        recover(
            actor.clone(),
            transport.clone(),
            roots.clone(),
            (id.clone(), RecoveryAction::Stop),
            epoch,
            progress.clone(),
            None
        )
        .await
        .unwrap_err()
        .code,
        "upload_unknown_status"
    );
    assert_eq!(observed.lock().unwrap().init_bodies.len(), calls);
    assert!(observed.lock().unwrap().aborted.is_empty());
    bundle.context.as_mut().unwrap().account_id = Some("account-b".into());
    save(&path, &bundle).await.unwrap();
    assert_eq!(
        recover(
            actor.clone(),
            transport.clone(),
            roots.clone(),
            (id.clone(), RecoveryAction::Preserve),
            epoch,
            progress.clone(),
            None
        )
        .await
        .unwrap_err()
        .code,
        "account_changed"
    );
    assert!(read_bundle(&path).unwrap().unwrap().disposition.is_none());
    bundle.context.as_mut().unwrap().account_id = Some("account-a".into());
    save(&path, &bundle).await.unwrap();
    recover(
        actor.clone(),
        transport.clone(),
        roots.clone(),
        (id, RecoveryAction::Preserve),
        epoch,
        progress,
        None,
    )
    .await
    .unwrap();
    let kept = read_bundle(&path).unwrap().unwrap();
    assert!(matches!(
        kept.disposition,
        Some(Disposition::PreservedUnknown)
    ));
    assert!(!kept.init_terminal);
    assert!(!kept.server_completed);
    assert!(path.join("bundle.zip").exists());
    assert_eq!(
        recovery_items(&transport, &roots, false).await.unwrap(),
        json!([])
    );
    let listed = recovery_items(&transport, &roots, true).await.unwrap();
    assert_eq!(listed[0]["state"], "unknown");
    assert_eq!(listed[0]["canRemove"], true);
    actor.join();
    server.abort();
}

#[tokio::test]
async fn paused_upload_is_not_automatically_resumed_and_uses_the_original_key_on_explicit_resume() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("part").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let roots = [
        temp.path().join("recording-upload"),
        temp.path().join("manual-game-upload"),
    ];
    let progress = Arc::new(Mutex::new(Progress::default()));
    let epoch = actor.epoch.load(Ordering::Acquire);
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        roots[0].clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let (path, _) = saved_bundle(&roots[0]);
    let id = path.file_name().unwrap().to_str().unwrap().to_owned();
    pause_receipt(&roots[0], &id).unwrap();
    assert_eq!(
        automatic_run(
            actor.clone(),
            transport.clone(),
            "session-a".into(),
            roots[0].clone(),
            epoch,
            progress.clone(),
            None
        )
        .await
        .unwrap_err()
        .code,
        "upload_paused"
    );
    recover(
        actor.clone(),
        transport,
        roots,
        (format!("0-{id}"), RecoveryAction::Resume),
        epoch,
        progress,
        None,
    )
    .await
    .unwrap();
    let output = observed.lock().unwrap();
    assert_eq!(output.init_bodies.len(), 2);
    assert_eq!(output.init_bodies[0], output.init_bodies[1]);
    actor.join();
    server.abort();
}

#[tokio::test]
async fn export_worker_keeps_actor_responsive_and_shared_shutdown_waits_for_cooperative_cancellation(
) {
    let temp = tempfile::tempdir().unwrap();
    let (transport, _, server) = fixture_losing("none").await;
    let actor = capture(temp.path(), &transport.context, 1024 * 1024).await;
    let lease = actor
        .call(|r| {
            let a = r.store()?.list("", 1)?;
            Ok(r.store()?.open_export(&a[0].sha256)?)
        })
        .await
        .unwrap();
    let lifecycle = Arc::new(super::super::lifecycle::Lifecycle::default());
    let guard =
        super::super::components::Busy::admitted(&Arc::new(AtomicBool::new(false)), &lifecycle)
            .unwrap();
    let running = lifecycle.clone();
    let (started, wait) = std::sync::mpsc::channel();
    let (release, blocked) = std::sync::mpsc::channel();
    let output = temp.path().join("export.Civ6Save");
    let destination = output.clone();
    let worker = tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let mut first = true;
        lease.copy_to(&destination, |_| {
            if first {
                first = false;
                started.send(()).unwrap();
                blocked.recv().unwrap();
            }
            running.closed()
        })
    });
    wait.recv().unwrap();
    assert!(actor
        .call(|r| Ok(r.snapshot()?["status"]["available"] == true))
        .await
        .unwrap());
    let stopped = actor.clone();
    let shutdown = tokio::spawn(async move {
        lifecycle
            .prepare(|| stopped.shutdown(), async move {
                tokio::task::spawn_blocking(move || actor.join())
                    .await
                    .unwrap();
                Ok(())
            })
            .await
    });
    tokio::task::yield_now().await;
    assert!(!shutdown.is_finished());
    release.send(()).unwrap();
    assert!(matches!(
        worker.await.unwrap(),
        Err(civup_native::Error::ExportCancelled)
    ));
    shutdown.await.unwrap().unwrap();
    assert!(!output.exists());
    server.abort();
}

#[tokio::test]
async fn a_match_with_more_saves_than_one_upload_takes_still_uploads() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("none").await;
    let context = transport.context.clone();
    let actor = capture(temp.path(), &context, 1024).await;
    for index in 0..520u32 {
        let path = temp.path().join(format!("source/save-{index}.Civ6Save"));
        fs::write(path, index.to_le_bytes()).unwrap();
    }
    let now = now_ms();
    actor
        .call(move |r| {
            let mut step = 0;
            while r.store()?.status()?.artifacts < 521 {
                step += 1;
                assert!(step < 20_000, "the saves were not all recorded");
                r.store()?
                    .scan_step(now + step * 2000, civup_native::Budget::default())?;
            }
            let auth = renewed(&context).association()?;
            let mut after = String::new();
            loop {
                let page = r.store()?.list(&after, 100)?;
                let Some(last) = page.last() else {
                    return Ok(());
                };
                after = last.sha256.clone();
                for artifact in page {
                    r.store()?
                        .queue_manual_upload(&artifact.sha256, &auth, now_ms())?;
                }
            }
        })
        .await
        .unwrap();
    let root = temp.path().join("recording-upload");
    let expected = actor.epoch.load(Ordering::Acquire);
    run(
        actor.clone(),
        transport,
        "session-a".into(),
        root.clone(),
        expected,
        Arc::default(),
        None,
    )
    .await
    .unwrap();
    assert!(!observed.lock().unwrap().parts.is_empty());
    let status = actor.call(|r| Ok(r.store()?.status()?)).await.unwrap();
    assert_eq!((status.artifacts, status.pending_uploads), (521, 0));
    assert_no_receipts(&root);
    actor.join();
    server.abort();
}

async fn capture(temp: &Path, context: &CaptureContext, size: u64) -> Actor {
    let source = temp.join("source");
    fs::create_dir(&source).unwrap();
    let actor = Actor::start(temp.join("archive"), temp.join("preferences.json"), None).unwrap();
    let folder = source.clone();
    actor
        .call(move |r| r.preferences(true, false, 30, Some(folder)))
        .await
        .unwrap();
    let time = now_ms();
    actor
        .call(move |r| {
            for _ in 0..3 {
                r.store()?
                    .scan_step(time, civup_native::Budget::default())?;
            }
            Ok(())
        })
        .await
        .unwrap();
    let file = File::create(source.join("synthetic.Civ6Save")).unwrap();
    file.set_len(size).unwrap();
    drop(file);
    let context = context.clone();
    actor
        .call(move |r| {
            for i in 1..=(size / (64 * 1024) + 256) {
                r.store()?
                    .scan_step(time + i * 2000, civup_native::Budget::default())?;
            }
            let artifacts = r.store()?.list("", 100)?;
            assert_eq!(artifacts.len(), 1);
            let association = renewed(&context).association()?;
            r.store()?
                .queue_manual_upload(&artifacts[0].sha256, &association, now_ms())?;
            Ok(())
        })
        .await
        .unwrap();
    actor
}

#[tokio::test]
async fn busy_recovery_and_lost_abort_ack_keep_the_original_operation_until_exact_resolution() {
    for fault in ["recovery-busy", "abort-lost"] {
        let temp = tempfile::tempdir().unwrap();
        let (transport, observed, server) = fixture_losing(fault).await;
        let actor = capture(temp.path(), &transport.context, 1024).await;
        let roots = [
            temp.path().join("recording-upload"),
            temp.path().join("manual-game-upload"),
        ];
        let progress = Arc::new(Mutex::new(Progress::default()));
        let epoch = actor.epoch.load(Ordering::Acquire);
        assert!(run(
            actor.clone(),
            transport.clone(),
            "session-a".into(),
            roots[0].clone(),
            epoch,
            progress.clone(),
            None
        )
        .await
        .is_err());
        let (path, original) = saved_bundle(&roots[0]);
        let id = format!("0-{}", path.file_name().unwrap().to_str().unwrap());
        assert!(recover(
            actor.clone(),
            transport.clone(),
            roots.clone(),
            (id.clone(), RecoveryAction::Stop),
            epoch,
            progress.clone(),
            None
        )
        .await
        .is_err());
        let unresolved = read_bundle(&path).unwrap().unwrap();
        assert!(unresolved.unresolved());
        assert!(unresolved.paused());
        assert!(unresolved.disposition.is_none());
        assert_eq!(unresolved.upload_id, original.upload_id);
        assert!(path.join("bundle.zip").exists());
        assert_eq!(observed.lock().unwrap().init_ids.len(), 1);
        let bodies = observed.lock().unwrap().init_bodies.clone();
        assert!(bodies.iter().all(|b| *b == bodies[0]));
        if fault == "abort-lost" {
            recover(
                actor.clone(),
                transport,
                roots,
                (id, RecoveryAction::Stop),
                epoch,
                progress,
                None,
            )
            .await
            .unwrap();
            let stopped = read_bundle(&path).unwrap().unwrap();
            assert!(matches!(stopped.disposition, Some(Disposition::Stopped)));
            assert_eq!(observed.lock().unwrap().aborted.len(), 1);
        } else {
            assert!(observed.lock().unwrap().aborted.is_empty());
        }
        actor.join();
        server.abort();
    }
}

#[tokio::test]
async fn completed_but_unregistered_upload_cannot_release_original_tickets_on_resume() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture_losing("uploaded").await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let roots = [
        temp.path().join("recording-upload"),
        temp.path().join("manual-game-upload"),
    ];
    let progress = Arc::new(Mutex::new(Progress::default()));
    let epoch = actor.epoch.load(Ordering::Acquire);
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        roots[0].clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let (path, _) = saved_bundle(&roots[0]);
    let id = format!("0-{}", path.file_name().unwrap().to_str().unwrap());
    assert_eq!(
        recover(
            actor.clone(),
            transport.clone(),
            roots.clone(),
            (id.clone(), RecoveryAction::Stop),
            epoch,
            progress.clone(),
            None
        )
        .await
        .unwrap_err()
        .code,
        "upload_completed_unlinked"
    );
    assert_eq!(
        recover(
            actor.clone(),
            transport.clone(),
            roots.clone(),
            (id, RecoveryAction::Resume),
            epoch,
            progress,
            None
        )
        .await
        .unwrap_err()
        .code,
        "upload_completed_unlinked"
    );
    let receipt = read_bundle(&path).unwrap().unwrap();
    assert!(receipt.server_completed && !receipt.local_reconciled && receipt.unresolved());
    assert!(path.join("bundle.zip").exists());
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        recovery_items(&transport, &roots, true).await.unwrap()[0]["canResume"],
        false
    );
    assert!(observed.lock().unwrap().aborted.is_empty());
    actor.join();
    server.abort();
}
async fn resume_fixture(size: u64) {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture().await;
    let actor = capture(temp.path(), &transport.context, size).await;
    let root = temp.path().join("upload");
    let progress = Arc::new(Mutex::new(Progress::default()));
    let epoch = actor.epoch.load(Ordering::Acquire);
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        root.clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        1
    );
    let before = saved_bundle(&root).1;
    assert!(before.parts.is_empty());
    assert!(before.artifact_id.is_some());
    // Restart the real actor with the same immutable recording, not a fresh fake queue.
    actor.join();
    let actor = Actor::start(
        temp.path().join("archive"),
        temp.path().join("preferences.json"),
        None,
    )
    .unwrap();
    let epoch = actor.epoch.load(Ordering::Acquire);
    run(
        actor.clone(),
        transport,
        "session-a".into(),
        root.clone(),
        epoch,
        progress,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        actor
            .call(|r| Ok(r.store()?.status()?.pending_uploads))
            .await
            .unwrap(),
        0
    );
    assert!(!root.join("upload.json").exists());
    let output = observed.lock().unwrap();
    assert_eq!(
        output
            .requests
            .iter()
            .filter(|p| p.ends_with("/init"))
            .count(),
        2
    );
    assert_eq!(
        output
            .requests
            .iter()
            .filter(|p| p.ends_with("/uploads"))
            .count(),
        1
    );
    assert_eq!(
        output
            .requests
            .iter()
            .filter(|p| p.ends_with("/complete"))
            .count(),
        1
    );
    assert_eq!(output.parts[0], output.parts[1]);
    eprintln!(
        "[synthetic-stream] captured={} zip={} network={} parts={} chunk={}",
        size,
        output.size,
        output.parts.iter().map(|p| p.1).sum::<u64>(),
        output.parts.len(),
        CHUNK
    );
    actor.join();
    server.abort();
}
#[tokio::test]
async fn real_http_retries_identical_part_after_restart_and_finishes_only_after_ack() {
    resume_fixture(1024 * 1024).await;
}
#[tokio::test]
#[ignore = "explicit bounded large-file memory/network profile"]
async fn profile_large_stream() {
    resume_fixture(85 * 1024 * 1024).await;
}
#[tokio::test]
async fn replacement_credentials_and_deleted_capture_never_complete_old_bundle() {
    let temp = tempfile::tempdir().unwrap();
    let (transport, observed, server) = fixture().await;
    let actor = capture(temp.path(), &transport.context, 1024).await;
    let root = temp.path().join("upload");
    let epoch = actor.epoch.load(Ordering::Acquire);
    let progress = Arc::new(Mutex::new(Progress::default()));
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        root.clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    let requests = observed.lock().unwrap().requests.len();
    transport.revision.store(1, Ordering::Release);
    assert!(run(
        actor.clone(),
        transport.clone(),
        "session-a".into(),
        root.clone(),
        epoch,
        progress.clone(),
        None
    )
    .await
    .is_err());
    assert_eq!(observed.lock().unwrap().requests.len(), requests);
    transport.revision.store(0, Ordering::Release);
    actor
        .call(|r| {
            let artifact = r.store()?.list("", 1)?;
            r.store()?.delete(&artifact[0].sha256)?;
            Ok(())
        })
        .await
        .unwrap();
    assert!(run(
        actor.clone(),
        transport,
        "session-a".into(),
        root,
        epoch,
        progress,
        None
    )
    .await
    .is_err());
    assert_eq!(
        observed
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|p| p.ends_with("/complete"))
            .count(),
        0
    );
    actor.join();
    server.abort();
}
