use crate::account::{self, AccountState, CredentialReservation};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::{
    collections::HashMap,
    future::Future,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{ipc::Channel, Emitter, Manager};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    protocol::{Message, WebSocketConfig},
};

const REQUEST_LIMIT: usize = 256 * 1024;
const RESPONSE_LIMIT: usize = 2 * 1024 * 1024;
// Match the client HTTP limit; shell startup can overlap ten requests.
const MAX_REQUESTS: usize = 16;
const SOCKET_LIMIT: usize = 256 * 1024;
const STEADY_CONNECTION: Duration = Duration::from_secs(30);
const PING_EVERY: Duration = Duration::from_secs(30);
const FAILED: &str = "Could not connect to the match. Try again.";
#[derive(Default)]
pub struct Transport {
    requests: Mutex<HashMap<String, RequestHandle>>,
    sockets: Mutex<HashMap<String, SocketHandle>>,
    socket_generation: AtomicU64,
}
struct RequestHandle {
    cancel: Option<oneshot::Sender<()>>,
    prepared: Option<PreparedRequest>,
}
struct PreparedRequest {
    cancelled: oneshot::Receiver<()>,
    credentials: CredentialReservation,
}
struct SocketHandle {
    commands: mpsc::Sender<SocketCommand>,
    cancel: Option<oneshot::Sender<()>>,
    epoch: Arc<AtomicU64>,
    generation: u64,
    path: String,
    revision: u64,
}
enum SocketCommand {
    Send(u64, String, crate::companion::Admission),
    Ack,
}
pub fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
fn mode(value: &str) -> bool {
    ["ffa", "1v1", "2v2", "3v3", "4v4", "5v5", "6v6"].contains(&value)
}
fn page_limit(value: &str, maximum: u32) -> bool {
    value
        .parse::<u32>()
        .is_ok_and(|n| (1..=maximum).contains(&n))
}
fn allowed_read_query(parts: &[&str], key: &str, value: &str) -> bool {
    match (parts, key) {
        (["sessions"], "mode") => value.split(',').count() <= 7 && value.split(',').all(mode),
        (["sessions"], "running") => value == "1",
        (["sessions"], "limit") => page_limit(value, 50),
        (["sessions"], "cursor") => {
            value.len() <= 256
                && value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_:".contains(&c))
        }
        (["social", "players"], "q") => {
            let prefix = value.trim();
            (2..=32).contains(&prefix.len())
                && prefix
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.".contains(&c))
        }
        (["social", "players"], "limit") => page_limit(value, 20),
        (["social", "friends"], "state") => ["accepted", "incoming", "outgoing"].contains(&value),
        (["social", "inbox"], "filter") => ["all", "unread", "actionable"].contains(&value),
        (["social", "friends" | "inbox"], "limit")
        | (["social", "sessions", _, "chat"], "limit") => page_limit(value, 50),
        (["social", "friends" | "inbox"], "cursor") => {
            value.len() <= 300
                && value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"+/_=-".contains(&c))
        }
        (["social", "presence"], "playerIds") => {
            value.is_empty()
                || (value.split(',').count() <= 50
                    && value.split(',').all(|id| {
                        !id.is_empty() && id.len() <= 20 && id.bytes().all(|c| c.is_ascii_digit())
                    }))
        }
        (["social", "sessions", _, "chat"], "before")
        | (["social", "sessions", _, "chat", "audit"], "before") => value
            .parse::<u64>()
            .is_ok_and(|n| (1..=9_007_199_254_740_991).contains(&n)),
        (["moderation", "matches", "audit"], "before") => value
            .parse::<u64>()
            .is_ok_and(|n| n <= 9_007_199_254_740_991),
        _ => false,
    }
}
pub fn allowed_api(method: &str, value: &str) -> bool {
    if value.len() > 2048 || !value.starts_with("/api/") || value.contains(['\\', '#']) {
        return false;
    }
    let (path, query) = value.split_once('?').unwrap_or((value, ""));
    let parts: Vec<_> = path.split('/').skip(2).collect();
    if parts.iter().any(|p| {
        p.is_empty()
            || p.len() > 160
            || !p
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    }) {
        return false;
    }
    if !query.is_empty() {
        if method != "GET" {
            return false;
        }
        let Ok(url) = tauri::Url::parse(&format!("https://local.invalid{value}")) else {
            return false;
        };
        let mut seen = std::collections::HashSet::new();
        for (key, value) in url.query_pairs() {
            if !seen.insert(key.to_string()) {
                return false;
            }
            if !allowed_read_query(&parts, &key, &value) {
                return false;
            }
        }
    }
    match (method, parts.as_slice()) {
        ("GET" | "POST", ["match", _, "votes"]) => true,
        (
            "GET",
            ["match", _, "changes"]
            | ["match", _, "changes", "history"]
            | ["match-notifications"]
            | ["moderation", "matches", "audit"]
            | ["moderation", "matches", _, "audit"]
            | ["moderation", "accounts"]
            | ["moderation", "activity-features"]
            | ["moderation", "accounts", "audit"],
        ) => true,
        // This exposes routes, not moderator authority. The service checks the
        // current app role; caller-provided actor/moderator fields grant nothing.
        (
            "POST",
            ["match", _, "changes"]
            | ["moderation", "accounts", _, "role"]
            | ["moderation", "activity-features"]
            | ["moderation", "players", _, "trophies"],
        ) => true,
        ("DELETE", ["moderation", "players", _, "trophies", _]) => true,
        ("POST", ["match-notifications", _, revision, "read"]) => {
            revision.bytes().all(|c| c.is_ascii_digit())
        }
        (
            "GET",
            ["games", _, "capture-context" | "lobby-context" | "analysis-review"]
            | ["game-artifacts", _],
        ) => true,
        ("POST", ["games", _, "save-requests", turn]) => {
            turn.parse::<u16>().is_ok_and(|v| (1..=10000).contains(&v))
        }
        (
            "POST",
            ["games", _, "attempts" | "civ-lobby"]
            | ["games", _, "attempts", _, "uploads"]
            | ["games", _, "attempts", _, "report"]
            | ["game-artifacts", _, "analyze"],
        ) => true,
        (
            "GET",
            ["social", "me" | "players" | "friends" | "controls" | "presence" | "preferences" | "inbox"]
            | ["social", "inbox", "counts"]
            | ["social", "invites", _]
            | ["social", "sessions", _, "chat"]
            | ["social", "sessions", _, "chat", "audit"],
        ) => true,
        (
            "POST",
            ["social", "friends", "requests"]
            | ["social", "friends", "requests", _, "accept"]
            | ["social", "presence" | "invites"]
            | ["social", "inbox", "read"]
            | ["social", "invites", _, "respond"]
            | ["social", "sessions", _, "chat"]
            | ["social", "sessions", _, "chat", "moderation"],
        ) => true,
        ("PUT", ["social", "privacy" | "preferences"] | ["social", "controls", _]) => true,
        ("DELETE", ["social", "friends" | "invites", _] | ["social", "friends", "requests", _]) => {
            true
        }
        ("GET", ["sessions"] | ["sessions", _]) => true,
        ("GET", ["sessions", _, "voice"]) => true,
        ("POST", ["sessions", _, "voice", "venue" | "moderation"]) => true,
        ("POST", ["sessions"] | ["sessions", _, "join"]) => true,
        ("GET", ["activity", "session" | "channel", _]) => true,
        ("GET", ["activity", "launch", _, _]) => true,
        ("POST", ["activity", "target"]) => true,
        ("GET", ["match" | "lobby", _]) => true,
        ("GET", ["match" | "lobby", "user", _]) => true,
        ("GET", ["match", "state", _]) => true,
        ("GET", ["match", _, "civblitz", "download"]) => true,
        ("POST", ["match", _, "report" | "scrub"]) => true,
        ("GET", ["lobby-ranks", m, _]) => mode(m),
        // The service still requires ENABLE_DEBUG_LOBBY_FILL and sign-in; filling is host-only.
        ("GET" | "POST", ["lobby", m, "fill-test"]) => mode(m),
        (
            "POST",
            ["lobby", m, "config" | "mode" | "place" | "remove" | "transfer-host" | "arrange" | "start"
            | "repeat-draft" | "cancel"],
        ) => mode(m),
        _ => false,
    }
}
fn socket_path(value: &str) -> bool {
    let parts: Vec<_> = value.split('/').collect();
    matches!(parts.as_slice(),["","parties","session" | "activity",id] if valid_id(id))
}
fn socket_url(origin: &str, path: &str) -> Option<String> {
    if origin.is_empty() || !socket_path(path) {
        return None;
    }
    // IPC and native observers use logical /parties paths. The Activity
    // service exposes their authenticated network routes under /api/parties.
    Some(format!("{}/api{path}", origin.replacen("http", "ws", 1)))
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientResponse {
    status: u16,
    body: String,
    content_type: Option<String>,
}
#[tauri::command]
pub fn client_prepare(
    state: tauri::State<'_, Transport>,
    account: tauri::State<'_, AccountState>,
    id: String,
) -> Result<(), String> {
    state.prepare_request(&account, id)
}
impl Transport {
    pub(super) fn prepare_request(&self, account: &AccountState, id: String) -> Result<(), String> {
        if !valid_id(&id) {
            return Err("This request is not supported in the app.".into());
        }
        let mut requests = self.requests.lock().map_err(|_| FAILED)?;
        if requests.len() >= MAX_REQUESTS || requests.contains_key(&id) {
            return Err("Too many requests. Try again in a moment.".into());
        }
        let (cancel, receiver) = oneshot::channel();
        requests.insert(
            id,
            RequestHandle {
                cancel: Some(cancel),
                prepared: Some(PreparedRequest {
                    cancelled: receiver,
                    credentials: account.reserve_credentials()?,
                }),
            },
        );
        Ok(())
    }
    pub(super) async fn run_request<T, F, Fut>(
        &self,
        account: &AccountState,
        id: &str,
        request: F,
    ) -> Result<T, String>
    where
        F: FnOnce(String, u64) -> Fut,
        Fut: Future<Output = Result<T, String>>,
    {
        let mut prepared = self
            .requests
            .lock()
            .map_err(|_| FAILED)?
            .get_mut(id)
            .and_then(|v| v.prepared.take())
            .ok_or("The request was cancelled.")?;
        let result = tokio::select! {
            biased;
            _ = &mut prepared.cancelled => Err("The request was cancelled.".into()),
            value = account.with_reserved_credentials(prepared.credentials, request) => value,
        };
        self.requests.lock().map_err(|_| FAILED)?.remove(id);
        result
    }
}
#[tauri::command]
pub async fn client_request(
    app: tauri::AppHandle,
    id: String,
    method: String,
    path: String,
    body: Option<String>,
) -> Result<ClientResponse, String> {
    if !valid_id(&id)
        || !allowed_api(&method, &path)
        || body.as_ref().is_some_and(|s| s.len() > REQUEST_LIMIT)
        || (method == "GET" && body.is_some())
    {
        return Err("This request is not supported in the app.".into());
    }
    if account::service_origin().is_empty() {
        return Err("Match access is not configured for this build.".into());
    }
    let state = app.state::<AccountState>();
    let _admission = if method != "GET" {
        Some(crate::companion::admit(&app).ok_or(FAILED)?)
    } else {
        None
    };
    let transport = app.state::<Transport>();
    let account = &*state;
    let app = &app;
    transport
        .run_request(account, &id, |token, revision| async move {
            let mut request = account
                .client
                .request(
                    reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| FAILED)?,
                    format!("{}{path}", account::service_origin()),
                )
                .bearer_auth(token)
                .header("Accept", "application/json");
            if let Some(body) = body {
                request = request
                    .header("Content-Type", "application/json")
                    .body(body);
            }
            let response = request.send().await.map_err(|_| FAILED)?;
            let status = response.status().as_u16();
            // No Set-Cookie, authorization, injected identity or Location headers reach JS.
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .filter(|v| v.len() <= 128)
                .map(str::to_owned);
            if status == 401 {
                account.reject_session(revision)?;
                let _ = app.emit("account-changed", ());
                return Ok(ClientResponse {
                    status,
                    body: STANDARD.encode(b"{\"error\":\"Sign in with Discord to continue.\"}"),
                    content_type: Some("application/json".into()),
                });
            }
            let mut body = account::bounded_bytes(response, RESPONSE_LIMIT).await?;
            // Legacy Activity contexts can contain a separate socket grant. Native
            // uses its header credential exclusively; do not deliver that grant to JS.
            if content_type
                .as_deref()
                .is_some_and(|v| v.starts_with("application/json"))
            {
                if let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(&body) {
                    strip_credentials(&mut value);
                    body = serde_json::to_vec(&value).map_err(|_| FAILED)?;
                }
            }
            if !account.is_revision(revision) {
                return Err("Your sign-in changed. Try again.".into());
            }
            if (200..300).contains(&status) && method != "GET" {
                crate::discord::observe_social_change(app, revision, &path);
            }
            Ok(ClientResponse {
                status,
                body: STANDARD.encode(body),
                content_type,
            })
        })
        .await
}
#[tauri::command]
pub fn client_cancel(state: tauri::State<'_, Transport>, id: String) {
    if let Ok(mut requests) = state.requests.lock() {
        cancel_request(&mut requests, &id);
    }
}
fn cancel_request(requests: &mut HashMap<String, RequestHandle>, id: &str) {
    if requests.get(id).is_some_and(|v| v.prepared.is_some()) {
        // A cancel may overtake an async command's first poll. Removing its
        // reservation prevents that command from starting network I/O.
        requests.remove(id);
    } else if let Some(cancel) = requests.get_mut(id).and_then(|v| v.cancel.take()) {
        let _ = cancel.send(());
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SocketEvent {
    kind: &'static str,
    data: Option<String>,
    code: u16,
    retry_count: u32,
    terminal: bool,
    epoch: u64,
}
fn event(kind: &'static str, code: u16, retry_count: u32, terminal: bool) -> SocketEvent {
    SocketEvent {
        kind,
        data: None,
        code,
        retry_count,
        terminal,
        epoch: 0,
    }
}
fn retry_delay(retry: u32) -> Duration {
    if retry == 0 {
        return Duration::ZERO;
    }
    Duration::from_millis((500u64 << retry.min(6)).min(30_000))
}
/// Only drops in quick succession lengthen the wait.
fn drops_after(retry: u32, connected: Duration) -> u32 {
    if connected >= STEADY_CONNECTION {
        0
    } else {
        retry
    }
}
#[tauri::command]
pub fn client_socket_open(
    app: tauri::AppHandle,
    id: String,
    path: String,
    events: Channel<SocketEvent>,
) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("This match connection is not supported in the app.".into());
    }
    let url = socket_url(account::service_origin(), &path)
        .ok_or("This match connection is not supported in the app.")?;
    let state = app.state::<AccountState>();
    let (token, revision, mut changed) = state.snapshot()?;
    let token = token.ok_or("Sign in with Discord to continue.")?;
    let (commands, mut receiver) = mpsc::channel(32);
    let (cancel, mut cancelled) = oneshot::channel();
    let epoch = Arc::new(AtomicU64::new(0));
    let generation = app
        .state::<Transport>()
        .socket_generation
        .fetch_add(1, Ordering::AcqRel)
        + 1;
    {
        let transport = app.state::<Transport>();
        let mut sockets = transport.sockets.lock().map_err(|_| FAILED)?;
        if sockets.len() >= 8 || sockets.contains_key(&id) {
            return Err("Too many match connections.".into());
        }
        sockets.insert(
            id.clone(),
            SocketHandle {
                commands,
                cancel: Some(cancel),
                epoch: epoch.clone(),
                generation,
                path: path.clone(),
                revision,
            },
        );
    }
    tauri::async_runtime::spawn(async move {
        let work = async {
            let mut outstanding = 0usize;
            let mut retry = 0;
            let mut connected_epoch = 0;
            loop {
                tokio::time::sleep(retry_delay(retry)).await;
                let Ok(mut request) = url.as_str().into_client_request() else {
                    break;
                };
                let Ok(header) = format!("Bearer {token}").parse() else {
                    break;
                };
                request.headers_mut().insert("Authorization", header);
                let config = WebSocketConfig::default()
                    .max_message_size(Some(SOCKET_LIMIT))
                    .max_frame_size(Some(SOCKET_LIMIT))
                    .max_write_buffer_size(SOCKET_LIMIT * 2);
                let attempt = tokio::time::timeout(
                    Duration::from_secs(15),
                    tokio_tungstenite::connect_async_with_config(request, Some(config), false),
                )
                .await;
                let mut websocket = match attempt {
                    Ok(Ok((socket, _))) => socket,
                    error => {
                        let code = match &error {
                            Ok(Err(tokio_tungstenite::tungstenite::Error::Http(response)))
                                if response.status().as_u16() == 401 =>
                            {
                                4401
                            }
                            Ok(Err(tokio_tungstenite::tungstenite::Error::Http(response)))
                                if response.status().as_u16() == 403 =>
                            {
                                4403
                            }
                            _ => 1006,
                        };
                        let terminal = code >= 4400;
                        if code == 4401 {
                            let _ = app.state::<AccountState>().reject_session(revision);
                            let _ = app.emit("account-changed", ());
                        }
                        if events.send(event("close", code, retry, terminal)).is_err() || terminal {
                            break;
                        }
                        retry = retry.saturating_add(1);
                        continue;
                    }
                };
                let opened = tokio::time::Instant::now();
                connected_epoch += 1;
                epoch.store(connected_epoch, Ordering::SeqCst);
                crate::discord::observe_socket_opened(
                    &app,
                    revision,
                    generation,
                    connected_epoch,
                    &path,
                );
                if events
                    .send(SocketEvent {
                        epoch: connected_epoch,
                        ..event("open", 0, retry, false)
                    })
                    .is_err()
                {
                    break;
                }
                let mut code = 1006;
                let mut ping = tokio::time::interval_at(opened + PING_EVERY, PING_EVERY);
                ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut heard = true;
                loop {
                    tokio::select! {
                        _=ping.tick()=>{
                            // Reads stop while the page is behind, so silence proves nothing then.
                            if outstanding<16 && !heard {break;}
                            heard=outstanding>=16;
                            if !tokio::time::timeout(Duration::from_secs(10),websocket.send(Message::Ping(Default::default()))).await.is_ok_and(|v|v.is_ok()) {break;}
                        },
                        command=receiver.recv()=>match command {
                            Some(SocketCommand::Ack)=>{
                                if outstanding>=16 { crate::discord::observe_socket_opened(&app,revision,generation,connected_epoch,&path); }
                                outstanding=outstanding.saturating_sub(1);
                            },
                            Some(SocketCommand::Send(sent_epoch,data,_admission))=>{
                                if sent_epoch!=connected_epoch {continue;}
                                if !tokio::time::timeout(Duration::from_secs(10),websocket.send(Message::Text(data.into()))).await.is_ok_and(|v|v.is_ok()) {break;}
                            }
                            None=>return,
                        },
                        message=websocket.next(), if outstanding<16=>match {heard=true;message} {
                            Some(Ok(Message::Text(text)))=>{
                                crate::discord::observe_socket(&app,revision,generation,connected_epoch,&path,&text);
                                outstanding+=1;
                                // The bounded JS ACK gate may stop all socket reads.
                                // Stop local audio before entering it, never wait
                                // indefinitely for a WebView to deliver revocation.
                                if outstanding>=16 { crate::discord::observe_socket_paused(&app,revision,generation,connected_epoch,&path); }
                                if events.send(SocketEvent{data:Some(text.to_string()),..event("message",0,retry,false)}).is_err() {return;}
                            }
                            Some(Ok(Message::Close(frame)))=>{code=frame.map_or(1000,|f|u16::from(f.code));break;}
                            Some(Ok(Message::Ping(_)))=>{if websocket.flush().await.is_err(){break;}}
                            Some(Ok(Message::Binary(_)))=>{code=1003;break;}
                            Some(Err(tokio_tungstenite::tungstenite::Error::Capacity(_)))=>{code=1009;break;}
                            Some(Err(_))|None=>break,
                            _=>{},
                        }
                    }
                }
                epoch.store(0, Ordering::SeqCst);
                crate::discord::observe_socket_closed(
                    &app,
                    revision,
                    generation,
                    connected_epoch,
                    &path,
                );
                if code == 4401 {
                    let _ = app.state::<AccountState>().reject_session(revision);
                    let _ = app.emit("account-changed", ());
                }
                retry = drops_after(retry, opened.elapsed());
                let terminal = code >= 4400;
                if events.send(event("close", code, retry, terminal)).is_err() || terminal {
                    break;
                }
                // Never replay messages queued for a previous connection.
                while let Ok(command) = receiver.try_recv() {
                    if let SocketCommand::Ack = command {
                        outstanding = outstanding.saturating_sub(1);
                    }
                }
                retry = retry.saturating_add(1);
            }
        };
        tokio::select! { biased; _=&mut cancelled=>{}, _=changed.changed()=>{let _=events.send(event("close",4401,0,true));}, _=work=>{} }
        let closed_epoch = epoch.swap(0, Ordering::SeqCst);
        crate::discord::observe_socket_closed(&app, revision, generation, closed_epoch, &path);
        if let Ok(mut sockets) = app.state::<Transport>().sockets.lock() {
            if sockets
                .get(&id)
                .is_some_and(|v| Arc::ptr_eq(&v.epoch, &epoch))
            {
                sockets.remove(&id);
            }
        };
    });
    Ok(())
}
#[tauri::command]
pub fn client_socket_send(
    app: tauri::AppHandle,
    state: tauri::State<'_, Transport>,
    id: String,
    data: String,
    epoch: u64,
) -> Result<bool, String> {
    if data.len() > SOCKET_LIMIT {
        return Err("The match message was too large.".into());
    }
    let sockets = state.sockets.lock().map_err(|_| FAILED)?;
    let socket = sockets.get(&id).ok_or(FAILED)?;
    enqueue_socket_message(
        socket,
        epoch,
        data,
        crate::companion::admit(&app).ok_or(FAILED)?,
    )
}
fn enqueue_socket_message(
    socket: &SocketHandle,
    epoch: u64,
    data: String,
    admission: crate::companion::Admission,
) -> Result<bool, String> {
    // The epoch belongs to the JS send call, not the later IPC handler. Keep it
    // unchanged through both this check and the actor's queue consumption check.
    if epoch == 0 || socket.epoch.load(Ordering::SeqCst) != epoch {
        return Ok(false);
    }
    socket
        .commands
        .try_send(SocketCommand::Send(epoch, data, admission))
        .map(|_| true)
        .map_err(|_| "The match connection is busy. Try again.".into())
}
#[tauri::command]
pub fn client_socket_ack(state: tauri::State<'_, Transport>, id: String) -> Result<(), String> {
    let sockets = state.sockets.lock().map_err(|_| FAILED)?;
    sockets
        .get(&id)
        .ok_or(FAILED)?
        .commands
        .try_send(SocketCommand::Ack)
        .map_err(|_| FAILED.into())
}
#[tauri::command]
pub fn client_socket_close(app: tauri::AppHandle, state: tauri::State<'_, Transport>, id: String) {
    if let Ok(mut sockets) = state.sockets.lock() {
        if let Some(socket) = sockets.get_mut(&id) {
            let epoch = socket.epoch.swap(0, Ordering::SeqCst);
            crate::discord::observe_socket_closed(
                &app,
                socket.revision,
                socket.generation,
                epoch,
                &socket.path,
            );
            if let Some(cancel) = socket.cancel.take() {
                let _ = cancel.send(());
            }
        }
    }
}
pub fn dispose(app: &tauri::AppHandle) {
    let state = app.state::<Transport>();
    if let Ok(mut sockets) = state.sockets.lock() {
        for (_, socket) in sockets.drain() {
            let epoch = socket.epoch.swap(0, Ordering::SeqCst);
            crate::discord::observe_socket_closed(
                app,
                socket.revision,
                socket.generation,
                epoch,
                &socket.path,
            );
            if let Some(cancel) = socket.cancel {
                let _ = cancel.send(());
            }
        }
    }
    if let Ok(mut requests) = state.requests.lock() {
        for (_, request) in requests.drain() {
            if let Some(cancel) = request.cancel {
                let _ = cancel.send(());
            }
        }
    };
}
fn strip_credentials(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for key in [
                "token",
                "accessToken",
                "refreshToken",
                "access_token",
                "refresh_token",
                "idToken",
                "codeVerifier",
                "clientSecret",
                "authorization",
            ] {
                map.remove(key);
            }
            if let Some(grant) = map.get_mut("sessionAccessToken") {
                *grant = serde_json::Value::Null;
            }
            for child in map.values_mut() {
                strip_credentials(child);
            }
        }
        serde_json::Value::Array(values) => {
            for child in values {
                strip_credentials(child);
            }
        }
        _ => {}
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn api_allowlist_is_relative_method_specific_and_bounded() {
        for (method, path) in [
            ("GET", "/api/sessions?limit=25&mode=ffa"),
            ("GET", "/api/sessions?limit=25&mode=4v4,5v5,6v6&running=1"),
            ("POST", "/api/sessions/synthetic-session/join"),
            ("POST", "/api/lobby/2v2/config"),
            ("GET", "/api/activity/session/session-1"),
            ("POST", "/api/match/match-1/report"),
            ("GET", "/api/games/session-1/lobby-context"),
            ("POST", "/api/games/session-1/civ-lobby"),
        ] {
            assert!(allowed_api(method, path), "{path}");
        }
        for path in [
            "https://evil.test/api/sessions",
            "//evil.test/api/sessions",
            "/api/account/token",
            "/api/sessions/../account/token",
            "/api/sessions/%2e%2e",
            "/api/sessions\\x",
            "/api/sessions?token=secret",
            "/api/sessions?limit=51",
            "/api/sessions?mode=4v4,,6v6",
            "/api/sessions?mode=4v4,7v7",
            "/api/sessions?mode=ffa,ffa,ffa,ffa,ffa,ffa,ffa,ffa",
            "/api/sessions?running=2",
            "/api/social/players?running=1",
            "/api/sessions?limit=1&limit=2",
            "/api/sessions#x",
            "/api/internal/replay",
        ] {
            assert!(!allowed_api("GET", path), "{path}");
        }
        assert!(!allowed_api("DELETE", "/api/sessions"));
    }
    #[test]
    fn test_player_fill_allows_only_supported_modes_and_methods() {
        for method in ["GET", "POST"] {
            for mode in ["ffa", "1v1", "2v2", "3v3", "4v4", "5v5", "6v6"] {
                let path = format!("/api/lobby/{mode}/fill-test");
                assert!(allowed_api(method, &path), "{method} {path}");
            }
            for path in [
                "/api/lobby/invalid/fill-test",
                "/api/lobby/FFA/fill-test",
                "/api/lobby/7v7/fill-test",
                "/api/lobby//fill-test",
                "/api/lobby/%66fa/fill-test",
                "/api/lobby/ffa/../fill-test",
                "/api/lobby/ffa/fill-test/",
                "/api/lobby/ffa/fill-test/extra",
                "/api/lobby/ffa/fill-test?userId=synthetic-host",
                "/api/lobby/ffa/fill-test#extra",
                "https://evil.test/api/lobby/ffa/fill-test",
            ] {
                assert!(!allowed_api(method, path), "{method} {path}");
            }
        }
        for method in ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get", "post"] {
            assert!(!allowed_api(method, "/api/lobby/ffa/fill-test"), "{method}");
        }
    }
    #[test]
    fn archive_actions_allow_participant_json_workflows_but_not_processor_access() {
        for (method, path) in [
            ("GET", "/api/games/session-1/capture-context"),
            ("POST", "/api/games/session-1/attempts"),
            ("POST", "/api/games/session-1/attempts/attempt-1/uploads"),
            ("POST", "/api/games/session-1/attempts/attempt-1/report"),
            ("GET", "/api/game-artifacts/artifact-1"),
            ("POST", "/api/game-artifacts/artifact-1/analyze"),
        ] {
            assert!(allowed_api(method, path), "{method} {path}");
        }
        for (method, path) in [
            ("GET", "/api/games/session-1/attempts"),
            ("GET", "/api/games/session-1/attempts/attempt-1/report"),
            ("PUT", "/api/games/session-1/attempts/attempt-1/report"),
            (
                "POST",
                "/api/games/session-1/attempts/attempt-1/report/extra",
            ),
            ("POST", "/api/commands/automatic-result"),
            ("DELETE", "/api/game-artifacts/artifact-1"),
            ("POST", "/api/games/session-1/capture-context"),
            ("POST", "/api/internal/game-analysis/claim"),
            ("GET", "/api/internal/game-analysis/job-1/source"),
            ("POST", "/api/internal/game-analysis/job-1/complete"),
            ("POST", "/api/game-analysis/jobs/claim"),
            ("PUT", "/api/uploads/autosaves/upload-1/parts/1"),
            (
                "POST",
                "/api/game-artifacts/artifact-1/analyze?secret=not-a-client-credential",
            ),
        ] {
            assert!(!allowed_api(method, path), "{method} {path}");
        }
    }
    #[test]
    fn social_actions_keep_read_update_removal_and_chat_permissions_separate() {
        for (method, path) in [
            ("GET", "/api/social/me"),
            ("GET", "/api/social/players?q=synthetic.player&limit=20"),
            ("GET", "/api/social/friends?state=incoming&limit=20"),
            ("POST", "/api/social/friends/requests"),
            ("POST", "/api/social/friends/requests/request-1/accept"),
            ("DELETE", "/api/social/friends/requests/request-1"),
            ("DELETE", "/api/social/friends/123456789"),
            ("GET", "/api/social/controls"),
            ("PUT", "/api/social/controls/123456789"),
            ("PUT", "/api/social/privacy"),
            (
                "GET",
                "/api/social/presence?playerIds=123456789%2C987654321",
            ),
            ("POST", "/api/social/presence"),
            ("GET", "/api/social/preferences"),
            ("PUT", "/api/social/preferences"),
            ("GET", "/api/social/inbox?filter=actionable&limit=50"),
            ("GET", "/api/social/inbox/counts"),
            ("POST", "/api/social/inbox/read"),
            ("POST", "/api/social/invites"),
            ("GET", "/api/social/invites/invite-1"),
            ("POST", "/api/social/invites/invite-1/respond"),
            ("DELETE", "/api/social/invites/invite-1"),
            (
                "GET",
                "/api/social/sessions/session-1/chat?before=123&limit=40",
            ),
            ("POST", "/api/social/sessions/session-1/chat"),
            (
                "GET",
                "/api/social/sessions/session-1/chat/audit?before=123",
            ),
            ("POST", "/api/social/sessions/session-1/chat/moderation"),
        ] {
            assert!(allowed_api(method, path), "{method} {path}");
        }
        let cursor = STANDARD.encode(br#"[1700000000000,"request-1"]"#);
        assert!(allowed_api(
            "GET",
            &format!("/api/social/friends?cursor={cursor}")
        ));
        for (method, path) in [
            ("POST", "/api/social/preferences"),
            ("DELETE", "/api/social/privacy"),
            ("GET", "/api/social/friends/requests/request-1/accept"),
            ("PUT", "/api/social/sessions/session-1/chat/moderation"),
            ("POST", "/api/social/sessions/session-1/chat/audit"),
            ("GET", "/api/social/players?q=synthetic&limit=21"),
            ("GET", "/api/social/inbox?filter=all&filter=unread"),
            ("GET", "/api/social/me?token=not-a-client-credential"),
            ("GET", "/api/social/presence?playerIds=not-a-player"),
            ("GET", "/api/social/sessions/session-1/chat?before=0"),
            ("GET", "/api/social/sessions/session-1/chat/audit?limit=50"),
            ("GET", "/api/social/../internal/game-analysis/claim"),
            (
                "POST",
                "/api/social/sessions/session-1/chat/moderation/extra",
            ),
        ] {
            assert!(!allowed_api(method, path), "{method} {path}");
        }
        let players = (1..=51)
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join(",");
        assert!(!allowed_api(
            "GET",
            &format!("/api/social/presence?playerIds={players}")
        ));
    }
    #[test]
    fn match_votes_are_private_reads_and_single_team_writes() {
        let path = "/api/match/match-1/votes";
        assert!(allowed_api("GET", path));
        assert!(allowed_api("POST", path));
        assert!(!allowed_api("DELETE", path));
        assert!(!allowed_api("GET", "/api/match/match-1/votes?playerId=1"));
        assert!(!allowed_api("GET", "/api/match/match-1/votes/all"));
    }
    #[test]
    fn corrections_and_moderation_expose_only_contracted_controls_and_audits() {
        for (method, path) in [
            ("GET", "/api/match/match-1/changes"),
            ("POST", "/api/match/match-1/changes"),
            ("GET", "/api/match/match-1/changes/history"),
            ("GET", "/api/match-notifications"),
            ("POST", "/api/match-notifications/match-1/0/read"),
            ("POST", "/api/match-notifications/match-1/12/read"),
            ("GET", "/api/moderation/matches/audit?before=1700000000000"),
            ("GET", "/api/moderation/matches/match-1/audit"),
            ("GET", "/api/moderation/accounts"),
            ("GET", "/api/moderation/accounts/audit"),
            ("GET", "/api/moderation/activity-features"),
            ("POST", "/api/moderation/activity-features"),
            ("POST", "/api/moderation/accounts/account-1/role"),
            ("POST", "/api/moderation/players/player-1/trophies"),
            (
                "DELETE",
                "/api/moderation/players/player-1/trophies/trophy-1",
            ),
        ] {
            assert!(allowed_api(method, path), "{method} {path}");
        }
        for (method, path) in [
            ("PUT", "/api/match/match-1/changes"),
            ("POST", "/api/match/match-1/changes/history"),
            ("DELETE", "/api/match/match-1/changes"),
            ("POST", "/api/match-notifications/match-1/latest/read"),
            ("GET", "/api/match-notifications/match-1/0/read"),
            ("DELETE", "/api/moderation/accounts/account-1"),
            ("PUT", "/api/moderation/accounts/account-1/role"),
            ("POST", "/api/moderation/matches/match-1/audit"),
            ("POST", "/api/moderation/accounts/audit"),
            ("POST", "/api/moderation/accounts/account-1/role/extra"),
            ("GET", "/api/moderation/players/player-1/trophies"),
            ("DELETE", "/api/moderation/players/player-1/trophies"),
            ("POST", "/api/moderation/players/player-1/trophies/trophy-1"),
            ("GET", "/api/moderation/matches/audit?before=1&before=2"),
            ("GET", "/api/moderation/matches/audit?before=-1"),
            ("GET", "/api/moderation/accounts?moderator=true"),
            ("GET", "/api/match/match-1/changes?actorId=other-player"),
            ("POST", "/api/internal/match/match-1/changes"),
            ("POST", "/api/internal/game-analysis/job-1/complete"),
        ] {
            assert!(!allowed_api(method, path), "{method} {path}");
        }
    }
    #[test]
    fn socket_paths_have_no_host_query_or_credentials() {
        assert!(socket_path("/parties/session/session-1"));
        assert!(socket_path("/parties/activity/channel-1"));
        for path in [
            "wss://evil.test/parties/session/x",
            "/parties/session/x?token=secret",
            "/parties/session/../x",
            "/parties/session/%2f",
            "/api/parties/session/x",
        ] {
            assert!(!socket_path(path));
            assert!(socket_url("https://service.example", path).is_none());
        }
    }
    #[test]
    fn socket_network_urls_use_activity_api_routes_without_changing_logical_paths() {
        for (origin, scheme) in [
            ("https://service.example", "wss://service.example"),
            ("http://127.0.0.1:43210", "ws://127.0.0.1:43210"),
        ] {
            for path in ["/parties/session/session-1", "/parties/activity/channel-1"] {
                assert!(socket_path(path));
                assert_eq!(
                    socket_url(origin, path),
                    Some(format!("{scheme}/api{path}"))
                );
            }
        }
        assert!(socket_url("", "/parties/session/session-1").is_none());
        for path in [
            "/api/parties/activity/channel-1",
            "/parties/main/session-1",
            "/parties/session/session-1/extra",
            "/parties/activity/channel-1#fragment",
            "/parties/session/session-1?token=synthetic-secret",
        ] {
            assert!(socket_url("https://service.example", path).is_none());
        }
    }
    #[tokio::test]
    async fn outgoing_queue_is_bounded_and_dropped_on_disposal() {
        let (sender, receiver) = mpsc::channel(32);
        for _ in 0..32 {
            assert!(sender
                .try_send(SocketCommand::Send(
                    1,
                    "message".into(),
                    crate::companion::test_admission()
                ))
                .is_ok());
        }
        assert!(sender
            .try_send(SocketCommand::Send(
                1,
                "overflow".into(),
                crate::companion::test_admission()
            ))
            .is_err());
        drop(receiver);
        assert!(sender.try_send(SocketCommand::Ack).is_err());
    }
    #[test]
    fn reconnect_waits_grow_to_thirty_seconds_and_reset_after_a_steady_connection() {
        assert_eq!(retry_delay(0), Duration::ZERO);
        assert!(retry_delay(1) < retry_delay(2));
        assert_eq!(retry_delay(u32::MAX), Duration::from_secs(30));
        assert_eq!(drops_after(50, STEADY_CONNECTION), 0);
        assert_eq!(drops_after(50, Duration::from_secs(1)), 50);
    }
    #[test]
    fn an_ipc_send_delivered_after_reconnect_cannot_enter_the_new_connection_queue() {
        let (commands, mut receiver) = mpsc::channel(32);
        let (cancel, _) = oneshot::channel();
        let epoch = Arc::new(AtomicU64::new(1));
        let socket = SocketHandle {
            commands,
            cancel: Some(cancel),
            epoch: epoch.clone(),
            generation: 1,
            path: "/parties/session/session-1".into(),
            revision: 0,
        };
        let js_send_epoch = 1;
        // Reconnect happens BEFORE the delayed IPC handler executes, not merely
        // after a message has already reached the Rust queue.
        epoch.store(2, Ordering::SeqCst);
        assert!(!enqueue_socket_message(
            &socket,
            js_send_epoch,
            "old-action".into(),
            crate::companion::test_admission()
        )
        .unwrap());
        assert!(receiver.try_recv().is_err());
        assert!(enqueue_socket_message(
            &socket,
            2,
            "new-action".into(),
            crate::companion::test_admission()
        )
        .unwrap());
        match receiver.try_recv().unwrap() {
            SocketCommand::Send(sent_epoch, data, _) => {
                assert_eq!(sent_epoch, 2);
                assert_eq!(data, "new-action");
            }
            _ => panic!("Expected the current connection's message"),
        }
        epoch.store(0, Ordering::SeqCst);
        assert!(!enqueue_socket_message(
            &socket,
            2,
            "disconnected-action".into(),
            crate::companion::test_admission()
        )
        .unwrap());
        assert!(receiver.try_recv().is_err());
    }
    #[tokio::test]
    async fn http_cancel_covers_prepared_and_already_started_requests() {
        let (cancel, receiver) = oneshot::channel();
        let (_, changed) = tokio::sync::watch::channel(0);
        let mut requests = HashMap::from([(
            "prepared".into(),
            RequestHandle {
                cancel: Some(cancel),
                prepared: Some(PreparedRequest {
                    cancelled: receiver,
                    credentials: CredentialReservation {
                        revision: 0,
                        changed,
                    },
                }),
            },
        )]);
        cancel_request(&mut requests, "prepared");
        assert!(!requests.contains_key("prepared"));
        let (cancel, receiver) = oneshot::channel();
        requests.insert(
            "started".into(),
            RequestHandle {
                cancel: Some(cancel),
                prepared: None,
            },
        );
        cancel_request(&mut requests, "started");
        assert!(receiver.await.is_ok());
        // Keep the active slot until the cancelled task finishes cleanup.
        assert!(requests.contains_key("started"));
    }
    #[test]
    fn legacy_context_credentials_never_reach_javascript() {
        let mut value = serde_json::json!({"selection":{"kind":"match","sessionAccessToken":"private","matchId":"synthetic"},"token":"private","nested":[{"accessToken":"private","phase":"draft"}]});
        strip_credentials(&mut value);
        assert_eq!(
            value,
            serde_json::json!({"selection":{"kind":"match","matchId":"synthetic","sessionAccessToken":null},"nested":[{"phase":"draft"}]})
        );
    }
    #[test]
    fn shared_voice_views_do_not_open_native_token_or_admission_endpoints() {
        for (method, path) in [
            ("GET", "/api/sessions/session-a/voice"),
            ("POST", "/api/sessions/session-a/voice/venue"),
            ("POST", "/api/sessions/session-a/voice/moderation"),
        ] {
            assert!(allowed_api(method, path));
        }
        for path in [
            "/api/discord-sdk/config",
            "/api/discord-sdk/token",
            "/api/discord-sdk/token/refresh",
            "/api/sessions/session-a/voice/descriptor",
            "/api/sessions/session-a/voice/admission",
        ] {
            for method in ["GET", "POST", "DELETE", "PUT"] {
                assert!(!allowed_api(method, path));
            }
        }
        let mut value = serde_json::json!({"refreshToken":"private","nested":{"refresh_token":"private","access_token":"private","codeVerifier":"private","phase":"open"}});
        strip_credentials(&mut value);
        assert_eq!(value, serde_json::json!({"nested":{"phase":"open"}}));
    }
}
