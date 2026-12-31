use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::watch;

const CALLBACK: &str = "civup://oauth/callback";
const ORIGIN: &str = env!("CIVUP_CLIENT_SERVICE_ORIGIN");
pub const APP_ID: &str = env!("CIVUP_DESKTOP_ID");
pub const APP_NAME: &str = env!("CIVUP_DESKTOP_NAME");
const FAILED: &str = "Could not complete sign-in.";
pub fn service_origin() -> &'static str {
    ORIGIN
}
/// Names this build's server in folders and records. Empty when it has none.
pub fn server_key() -> String {
    if ORIGIN.is_empty() {
        return String::new();
    }
    format!("{:x}", Sha256::digest(ORIGIN))[..16].into()
}
/// Where one server's data is kept. Data from before this is outside every such folder.
pub fn server_dir(data: &Path, server: &str) -> PathBuf {
    if server.is_empty() {
        data.into()
    } else {
        data.join("servers").join(server)
    }
}
/// The page's own storage, apart for each server. None keeps the default.
pub fn webview_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let data = app.path().app_local_data_dir().ok()?;
    Some(server_dir(&data, &server_key())).filter(|dir| *dir != data)
}

trait CredentialStore: Send + Sync {
    fn read(&self, key: &str) -> Result<Option<String>, String>;
    fn write(&self, key: &str, value: &str) -> Result<(), String>;
    fn remove(&self, key: &str) -> Result<(), String>;
}
struct WindowsCredentials;
fn entry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(APP_ID, &format!("{ORIGIN}:{key}"))
        .map_err(|_| "Could not access Windows Credential Manager.".into())
}
impl CredentialStore for WindowsCredentials {
    fn read(&self, key: &str) -> Result<Option<String>, String> {
        match entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("Could not read your saved sign-in.".into()),
        }
    }
    fn write(&self, key: &str, value: &str) -> Result<(), String> {
        entry(key)?
            .set_password(value)
            .map_err(|_| "Could not save your sign-in.".into())
    }
    fn remove(&self, key: &str) -> Result<(), String> {
        match entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("Could not remove your saved sign-in.".into()),
        }
    }
}

#[derive(Default)]
struct Transactions {
    generation: u64,
    revision: u64,
}
pub struct AccountState {
    transactions: Mutex<Transactions>,
    store: Box<dyn CredentialStore>,
    pub client: reqwest::Client,
    revision: watch::Sender<u64>,
    auth_slots: tokio::sync::Semaphore,
}
pub(super) struct CredentialReservation {
    pub(super) revision: u64,
    pub(super) changed: watch::Receiver<u64>,
}
pub struct CallbackClaim {
    generation: u64,
    pending: Pending,
    code: Option<String>,
    steam_linked: bool,
}
impl Default for AccountState {
    fn default() -> Self {
        Self::new(Box::new(WindowsCredentials))
    }
}
impl AccountState {
    fn new(store: Box<dyn CredentialStore>) -> Self {
        Self {
            transactions: Mutex::new(Transactions::default()),
            store,
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(25))
                .connect_timeout(Duration::from_secs(10))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("Could not initialize HTTP client"),
            revision: watch::channel(0).0,
            auth_slots: tokio::sync::Semaphore::new(4),
        }
    }
    fn replace_transaction(&self) -> Result<u64, String> {
        let mut guard = self.transactions.lock().map_err(|_| FAILED)?;
        guard.generation += 1;
        self.store.remove("pending")?;
        Ok(guard.generation)
    }
    fn save_pending(&self, generation: u64, pending: &Pending) -> Result<bool, String> {
        let guard = self.transactions.lock().map_err(|_| FAILED)?;
        if guard.generation != generation {
            return Ok(false);
        }
        self.store.write(
            "pending",
            &serde_json::to_string(pending).map_err(|_| FAILED)?,
        )?;
        Ok(true)
    }
    fn consume_pending(&self) -> Result<(u64, Pending), String> {
        let guard = self.transactions.lock().map_err(|_| FAILED)?;
        let value = self.store.read("pending")?.ok_or(FAILED)?;
        self.store.remove("pending")?;
        Ok((
            guard.generation,
            serde_json::from_str(&value).map_err(|_| FAILED)?,
        ))
    }
    fn save_session(&self, generation: u64, token: &str) -> Result<bool, String> {
        let mut guard = self.transactions.lock().map_err(|_| FAILED)?;
        if guard.generation != generation {
            return Ok(false);
        }
        self.clear_optional_discord();
        self.store.write("session", token)?;
        guard.revision += 1;
        self.revision.send_replace(guard.revision);
        Ok(true)
    }
    pub fn snapshot(&self) -> Result<(Option<String>, u64, watch::Receiver<u64>), String> {
        let guard = self.transactions.lock().map_err(|_| FAILED)?;
        Ok((
            self.store.read("session")?,
            guard.revision,
            self.revision.subscribe(),
        ))
    }
    pub(super) fn reserve_credentials(&self) -> Result<CredentialReservation, String> {
        let guard = self.transactions.lock().map_err(|_| FAILED)?;
        Ok(CredentialReservation {
            revision: guard.revision,
            changed: self.revision.subscribe(),
        })
    }
    fn reserved_token(&self, reservation: &CredentialReservation) -> Result<String, String> {
        let guard = self.transactions.lock().map_err(|_| FAILED)?;
        // Check before reading Credential Manager, not after obtaining a possibly
        // different account's token on the async command's first poll.
        if guard.revision != reservation.revision {
            return Err("Your sign-in changed. Try again.".into());
        }
        self.store
            .read("session")?
            .ok_or_else(|| "Sign in with Discord to continue.".into())
    }
    pub(super) async fn with_reserved_credentials<T, F, Fut>(
        &self,
        mut reservation: CredentialReservation,
        request: F,
    ) -> Result<T, String>
    where
        F: FnOnce(String, u64) -> Fut,
        Fut: Future<Output = Result<T, String>>,
    {
        let token = self.reserved_token(&reservation)?;
        let revision = reservation.revision;
        tokio::select! {
            biased;
            _ = reservation.changed.changed() => Err("Your sign-in changed. Try again.".into()),
            value = async { request(token, revision).await } => value,
        }
    }
    async fn exchange_callback<F, Fut>(
        &self,
        claim: CallbackClaim,
        exchange: F,
    ) -> Result<bool, String>
    where
        F: FnOnce(String, String) -> Fut,
        Fut: Future<Output = Result<String, String>>,
    {
        if self.transactions.lock().map_err(|_| FAILED)?.generation != claim.generation {
            return Ok(false);
        }
        let _slot = self
            .auth_slots
            .try_acquire()
            .map_err(|_| "Too many account requests. Try again in a moment.")?;
        if claim.pending.expires_at < now() {
            return Err(FAILED.into());
        }
        // Older servers finish a Steam link with a code instead.
        if claim.pending.link_steam && claim.steam_linked {
            return Ok(true);
        }
        let code = claim.code.ok_or(FAILED)?;
        let token = exchange(code, claim.pending.verifier).await?;
        if token.is_empty() || token.len() > 16384 {
            return Err(FAILED.into());
        }
        self.save_session(claim.generation, &token)
    }
    pub fn is_revision(&self, revision: u64) -> bool {
        self.transactions
            .lock()
            .is_ok_and(|v| v.revision == revision)
    }
    // Native SDK actions are synchronous/nonblocking. Serialize their final
    // start/unmute with credential replacement, without exposing a bearer.
    pub(super) fn at_revision<T>(&self, revision: u64, operation: impl FnOnce() -> T) -> Option<T> {
        let guard = self.transactions.lock().ok()?;
        if guard.revision != revision {
            return None;
        }
        Some(operation())
    }
    // Optional native integrations share the credential transaction lock, not
    // Gau's session/pending keys. A delayed old-account write cannot cross a
    // replacement, including while Credential Manager is being accessed.
    pub(super) fn optional_credential(
        &self,
        revision: u64,
        key: &str,
        value: Option<Option<&str>>,
    ) -> Result<Option<String>, String> {
        let guard = self.transactions.lock().map_err(|_| FAILED)?;
        if guard.revision != revision || !key.starts_with("discord-sdk:") || key.len() > 180 {
            return Err("Your sign-in changed. Try again.".into());
        }
        match value {
            None => {
                if self.store.read("discord-sdk:active")?.as_deref() == Some(key) {
                    self.store.read(key)
                } else {
                    Ok(None)
                }
            }
            Some(Some(value)) => {
                self.store.write(key, value)?;
                self.store.write("discord-sdk:active", key)?;
                Ok(None)
            }
            Some(None) => {
                self.store.remove(key)?;
                if self.store.read("discord-sdk:active")?.as_deref() == Some(key) {
                    self.store.remove("discord-sdk:active")?;
                }
                Ok(None)
            }
        }
    }
    pub(super) fn discord_cleanup<T>(
        &self,
        revision: u64,
        key: &str,
        update: impl FnOnce(Option<String>) -> Result<(Option<String>, T), String>,
    ) -> Result<T, String> {
        let guard = self.transactions.lock().map_err(|_| FAILED)?;
        if guard.revision != revision
            || !key.starts_with("discord-sdk:")
            || !key.ends_with(":cleanup")
            || key.len() > 180
        {
            return Err("Your sign-in changed. Try again.".into());
        }
        // No active-token marker: required sign-out and optional token removal
        // must not erase original cancellation pairs. Access still requires the
        // captured account revision and the original identity/application key.
        let (value, result) = update(self.store.read(key)?)?;
        if let Some(value) = value {
            self.store.write(key, &value)?;
        }
        Ok(result)
    }
    fn clear_optional_discord(&self) {
        let active = self.store.read("discord-sdk:active").ok().flatten();
        // Remove enablement before the payload. Failed optional cleanup cannot
        // block required account sign-out, and orphaned payloads cannot restore.
        let _ = self.store.remove("discord-sdk:active");
        if let Some(key) = active.filter(|key| {
            key.starts_with("discord-sdk:") && key != "discord-sdk:active" && key.len() <= 180
        }) {
            let _ = self.store.remove(&key);
        }
    }
    pub fn reject_session(&self, revision: u64) -> Result<(), String> {
        let mut guard = self.transactions.lock().map_err(|_| FAILED)?;
        if guard.revision == revision {
            self.clear_optional_discord();
            self.store.remove("session")?;
            guard.revision += 1;
            self.revision.send_replace(guard.revision);
        }
        Ok(())
    }
    fn sign_out_local(&self) -> Result<Option<String>, String> {
        let mut guard = self.transactions.lock().map_err(|_| FAILED)?;
        guard.generation += 1;
        guard.revision += 1;
        self.revision.send_replace(guard.revision);
        self.clear_optional_discord();
        // Always try both removals, even if one credential cannot be read/deleted.
        let token = self.store.read("session").ok().flatten();
        let pending = self.store.remove("pending");
        let session = self.store.remove("session");
        session?;
        pending?;
        Ok(token)
    }
}

#[derive(Serialize, Deserialize)]
struct Pending {
    #[serde(default)]
    link_steam: bool,
    verifier: String,
    expires_at: u64,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn endpoint(path: &str) -> Result<String, String> {
    if ORIGIN.is_empty() {
        return Err("Discord sign-in is not configured for this build.".into());
    }
    Ok(format!("{ORIGIN}/api/account{path}"))
}
pub async fn bounded_bytes(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, String> {
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err("The response was too large.".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read the response.")?
    {
        if bytes.len() + chunk.len() > limit {
            return Err("The response was too large.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
async fn json_response(response: reqwest::Response) -> Result<Value, String> {
    if !response.status().is_success() {
        return Err(FAILED.into());
    }
    serde_json::from_slice(&bounded_bytes(response, 64 * 1024).await?).map_err(|_| FAILED.into())
}
fn identity(value: Value) -> Value {
    let mut user = value.get("user").cloned().unwrap_or(Value::Null);
    if let Some(user) = user.as_object_mut() {
        user.retain(|key, _| {
            [
                "accountId",
                "playerId",
                "discordId",
                "displayName",
                "avatarUrl",
                "steamId",
                "isModerator",
            ]
            .contains(&key.as_str())
        });
    }
    json!({"user":user,"configured":true})
}

#[tauri::command]
pub async fn account_session(
    app: tauri::AppHandle,
    state: tauri::State<'_, AccountState>,
) -> Result<Value, String> {
    let _slot = state
        .auth_slots
        .try_acquire()
        .map_err(|_| "Too many account requests. Try again in a moment.")?;
    if ORIGIN.is_empty() {
        return Ok(json!({"user":null,"configured":false}));
    }
    let (token, revision, mut changed) = state.snapshot()?;
    let Some(token) = token else {
        return Ok(identity(json!({"user":null})));
    };
    let request = async {
        let response = state
            .client
            .get(endpoint("/session")?)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| "Could not check your sign-in. Try again.")?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            state.reject_session(revision)?;
            let _ = app.emit("account-changed", ());
            return Ok(identity(json!({"user":null})));
        }
        let value = json_response(response).await?;
        if !state.is_revision(revision) {
            return Err("Your sign-in changed. Try again.".into());
        }
        if value.get("user").is_none_or(Value::is_null) {
            state.reject_session(revision)?;
        }
        Ok(identity(value))
    };
    tokio::select! { biased; _ = changed.changed() => Err("Your sign-in changed. Try again.".into()), value = request => value }
}

#[tauri::command]
pub fn account_prepare(state: tauri::State<'_, AccountState>) -> Result<u64, String> {
    state.replace_transaction()
}
#[tauri::command]
pub async fn account_begin(
    app: tauri::AppHandle,
    state: tauri::State<'_, AccountState>,
    link_steam: bool,
    generation: u64,
) -> Result<(), String> {
    // Reserve synchronously before scheduling this future. Cancellation can
    // overtake its first poll as well as its subsequent network requests.
    if state.transactions.lock().map_err(|_| FAILED)?.generation != generation {
        return Ok(());
    }
    let _slot = state
        .auth_slots
        .try_acquire()
        .map_err(|_| "Too many account requests. Try again in a moment.")?;
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| FAILED)?;
    let verifier = URL_SAFE_NO_PAD.encode(bytes);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = tauri::Url::parse(&endpoint(if link_steam {
        "/link/steam"
    } else {
        "/discord"
    })?)
    .map_err(|_| FAILED)?;
    url.query_pairs_mut()
        .append_pair("redirectTo", CALLBACK)
        .append_pair("code_challenge", &challenge);
    let target = if link_steam {
        url.query_pairs_mut().append_pair("redirect", "false");
        let (token, revision, _) = state.snapshot()?;
        let token = token.ok_or("Sign in with Discord before linking Steam.")?;
        let value = json_response(
            state
                .client
                .get(url.clone())
                .bearer_auth(token)
                .send()
                .await
                .map_err(|_| FAILED)?,
        )
        .await?;
        if !state.is_revision(revision) {
            return Ok(());
        }
        let handoff = value
            .get("url")
            .and_then(Value::as_str)
            .and_then(|s| tauri::Url::parse(s).ok())
            .ok_or(FAILED)?;
        if handoff.origin() != url.origin()
            || handoff.path() != url.path()
            || !handoff.username().is_empty()
            || handoff.password().is_some()
            || handoff.fragment().is_some()
            || !handoff
                .query_pairs()
                .any(|(k, v)| k == "link_code" && !v.is_empty())
            || handoff
                .query_pairs()
                .any(|(k, _)| ["token", "access_token", "authorization"].contains(&k.as_ref()))
        {
            return Err(FAILED.into());
        }
        handoff
    } else {
        url.query_pairs_mut().append_pair("prompt", "consent");
        url
    };
    let pending = Pending {
        link_steam,
        verifier,
        expires_at: now() + 600,
    };
    if !state.save_pending(generation, &pending)? {
        return Ok(());
    }
    // Serialize the final opening with cancellation/replacement, just like the write.
    let guard = state.transactions.lock().map_err(|_| FAILED)?;
    if guard.generation != generation {
        return Ok(());
    }
    if app
        .opener()
        .open_url(target.as_str(), None::<&str>)
        .is_err()
    {
        state.store.remove("pending")?;
        return Err("Could not open your browser.".into());
    }
    Ok(())
}

pub fn is_callback(value: &str) -> bool {
    if value.len() > 16 * 1024 {
        return false;
    }
    tauri::Url::parse(value).is_ok_and(|url| {
        url.scheme() == "civup"
            && url.host_str() == Some("oauth")
            && url.path() == "/callback"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.fragment().is_none()
    })
}
pub fn callback_code(value: &str) -> Option<String> {
    if !is_callback(value) {
        return None;
    }
    let url = tauri::Url::parse(value).ok()?;
    let codes: Vec<_> = url
        .query_pairs()
        .filter(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
        .collect();
    if codes.len() != 1 || codes[0].is_empty() || codes[0].len() > 8192 {
        return None;
    }
    Some(codes[0].clone())
}
pub fn claim_callback(state: &AccountState, url: &str) -> Result<CallbackClaim, String> {
    if !is_callback(url) {
        return Err(FAILED.into());
    }
    // Claim at delivery time, before spawning: a queued old callback must never
    // consume a newer handoff's verifier when its future is first polled.
    let (generation, pending) = state.consume_pending()?;
    Ok(CallbackClaim {
        generation,
        pending,
        code: callback_code(url),
        steam_linked: url == format!("{CALLBACK}?linked=steam"),
    })
}
pub async fn accept_callback(app: tauri::AppHandle, claim: CallbackClaim) {
    let state = app.state::<AccountState>();
    let account = &*state;
    let generation = claim.generation;
    let result = account
        .exchange_callback(claim, |code, verifier| async move {
            let value = json_response(
                account
                    .client
                    .post(endpoint("/token")?)
                    .json(&json!({"code":code,"codeVerifier":verifier}))
                    .send()
                    .await
                    .map_err(|_| FAILED)?,
            )
            .await?;
            value
                .get("token")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| FAILED.into())
        })
        .await;
    if let Ok(guard) = state.transactions.lock() {
        if guard.generation == generation {
            let _ = app.emit(
                if result.is_ok() {
                    "account-changed"
                } else {
                    "account-error"
                },
                (),
            );
        }
    };
}
#[tauri::command]
pub fn account_sign_out(
    app: tauri::AppHandle,
    state: tauri::State<'_, AccountState>,
) -> Result<(), String> {
    let token = state.sign_out_local()?;
    crate::companion::companion_set_pace_match(app.clone(), None);
    let _ = app.emit("account-changed", ());
    // Revocation is best-effort and never delays/blocks offline local sign-out.
    if let Some(token) = token {
        let client = state.client.clone();
        tauri::async_runtime::spawn(async move {
            if let Ok(url) = endpoint("/signout") {
                let _ = client
                    .post(url)
                    .bearer_auth(token)
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await;
            }
        });
    }
    Ok(())
}
#[tauri::command]
pub async fn account_unlink_steam(
    state: tauri::State<'_, AccountState>,
    transport: tauri::State<'_, crate::transport::Transport>,
    id: String,
) -> Result<(), String> {
    unlink_steam(&state, &transport, &id).await
}
async fn unlink_steam(
    state: &AccountState,
    transport: &crate::transport::Transport,
    id: &str,
) -> Result<(), String> {
    let _slot = state
        .auth_slots
        .try_acquire()
        .map_err(|_| "Too many account requests. Try again in a moment.")?;
    transport
        .run_request(state, id, |token, revision| async move {
            let response = state
                .client
                .post(endpoint("/unlink/steam")?)
                .bearer_auth(token)
                .send()
                .await
                .map_err(|_| "Could not disconnect Steam.")?;
            if !response.status().is_success() || !state.is_revision(revision) {
                return Err("Could not disconnect Steam.".into());
            }
            Ok(())
        })
        .await
}
#[tauri::command]
pub fn account_cancel(state: tauri::State<'_, AccountState>) -> Result<(), String> {
    state.replace_transaction().map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::HashMap,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
    };
    #[derive(Default)]
    struct Memory(Mutex<HashMap<String, String>>, AtomicUsize);
    impl CredentialStore for Arc<Memory> {
        fn read(&self, k: &str) -> Result<Option<String>, String> {
            self.1.fetch_add(1, Ordering::SeqCst);
            Ok(self.0.lock().unwrap().get(k).cloned())
        }
        fn write(&self, k: &str, v: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(k.into(), v.into());
            Ok(())
        }
        fn remove(&self, k: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(k);
            Ok(())
        }
    }
    fn state() -> AccountState {
        AccountState::new(Box::new(Arc::new(Memory::default())))
    }
    #[test]
    fn successful_exchange_after_cancel_cannot_save() {
        let state = state();
        let generation = state.replace_transaction().unwrap();
        state
            .save_pending(
                generation,
                &Pending {
                    link_steam: false,
                    verifier: "proof".into(),
                    expires_at: now() + 600,
                },
            )
            .unwrap();
        let (generation, _) = state.consume_pending().unwrap();
        state.replace_transaction().unwrap();
        assert!(!state.save_session(generation, "late-success").unwrap());
        assert!(state.snapshot().unwrap().0.is_none());
    }
    #[test]
    fn replaced_steam_begin_cannot_restore_pending() {
        let state = state();
        let first = state.replace_transaction().unwrap();
        let second = state.replace_transaction().unwrap();
        let pending = Pending {
            link_steam: false,
            verifier: "new".into(),
            expires_at: now() + 600,
        };
        assert!(state.save_pending(second, &pending).unwrap());
        assert!(!state.save_pending(first, &pending).unwrap());
        assert_eq!(state.consume_pending().unwrap().0, second);
        assert!(state.consume_pending().is_err());
    }
    #[test]
    fn signout_clears_locally_and_invalidates_exchange_and_transport() {
        let state = state();
        let generation = state.replace_transaction().unwrap();
        state.save_session(generation, "old").unwrap();
        let (_, revision, _) = state.snapshot().unwrap();
        assert_eq!(state.sign_out_local().unwrap().as_deref(), Some("old"));
        assert!(!state.is_revision(revision));
        assert!(!state.save_session(generation, "late").unwrap());
        assert!(state.snapshot().unwrap().0.is_none());
    }
    #[test]
    fn old_rejection_cannot_remove_new_signin() {
        let state = state();
        state.save_session(0, "old").unwrap();
        let (_, revision, _) = state.snapshot().unwrap();
        state.save_session(0, "new").unwrap();
        state.reject_session(revision).unwrap();
        assert_eq!(state.snapshot().unwrap().0.as_deref(), Some("new"));
    }
    #[test]
    fn native_actions_cannot_start_under_replaced_credentials_or_write_an_old_optional_key() {
        let state = state();
        state.save_session(0, "account-a").unwrap();
        let (_, old, _) = state.snapshot().unwrap();
        state
            .optional_credential(old, "discord-sdk:synthetic", Some(Some("optional-only")))
            .unwrap();
        state.save_session(0, "account-b").unwrap();
        let mut called = false;
        assert!(state
            .at_revision(old, || {
                called = true;
            })
            .is_none());
        assert!(!called);
        assert!(state
            .optional_credential(old, "discord-sdk:synthetic", Some(Some("late")))
            .is_err());
        let (_, current, _) = state.snapshot().unwrap();
        assert!(state
            .optional_credential(current, "discord-sdk:synthetic", None)
            .unwrap()
            .is_none());
        assert_eq!(state.snapshot().unwrap().0.as_deref(), Some("account-b"));
    }
    #[test]
    fn discord_cleanup_survives_optional_disconnect_and_required_signout_without_old_bearer_access()
    {
        let state = state();
        state.save_session(0, "account-a").unwrap();
        let (_, revision, _) = state.snapshot().unwrap();
        let key = "discord-sdk:synthetic:cleanup";
        state
            .discord_cleanup(revision, key, |_| Ok((Some("original-pair".into()), ())))
            .unwrap();
        state
            .optional_credential(
                revision,
                "discord-sdk:synthetic",
                Some(Some("optional-token")),
            )
            .unwrap();
        state
            .optional_credential(revision, "discord-sdk:synthetic", Some(None))
            .unwrap();
        assert_eq!(
            state
                .discord_cleanup(revision, key, |value| Ok((None, value)))
                .unwrap()
                .as_deref(),
            Some("original-pair")
        );
        state.sign_out_local().unwrap(); // Required sign-out does not wait on optional DELETE.
        assert!(state
            .discord_cleanup(revision, key, |_| Ok((None, ())))
            .is_err());
        assert_eq!(
            state.store.read(key).unwrap().as_deref(),
            Some("original-pair")
        );
    }
    #[tokio::test]
    async fn prepared_http_capacity_is_bounded_and_released_after_success_and_failure() {
        let state = state();
        state.save_session(0, "synthetic-account").unwrap();
        let transport = crate::transport::Transport::default();
        for index in 0..10 {
            transport
                .prepare_request(&state, format!("request-{index}"))
                .unwrap();
        }
        assert!(transport
            .prepare_request(&state, "request-0".into())
            .is_err());
        for index in 10..16 {
            transport
                .prepare_request(&state, format!("request-{index}"))
                .unwrap();
        }
        assert_eq!(
            transport
                .prepare_request(&state, "overflow".into())
                .unwrap_err(),
            "Too many requests. Try again in a moment."
        );
        transport
            .run_request(&state, "request-0", |token, _| async move {
                assert_eq!(token, "synthetic-account");
                Ok(())
            })
            .await
            .unwrap();
        transport
            .prepare_request(&state, "replacement-0".into())
            .unwrap();
        assert_eq!(
            transport
                .run_request(&state, "request-1", |_, _| async {
                    Err::<(), String>("Synthetic request failure".into())
                })
                .await
                .unwrap_err(),
            "Synthetic request failure"
        );
        transport
            .prepare_request(&state, "replacement-1".into())
            .unwrap();
        assert!(transport
            .prepare_request(&state, "overflow".into())
            .is_err());
    }
    #[tokio::test]
    async fn prepared_http_rejects_account_changes_before_first_poll_without_token_read_or_send() {
        for replacement in [Some("account-b"), None] {
            let memory = Arc::new(Memory::default());
            let state = AccountState::new(Box::new(memory.clone()));
            state.save_session(0, "account-a").unwrap();
            let transport = crate::transport::Transport::default();
            transport
                .prepare_request(&state, "mutation".into())
                .unwrap();
            let sends = AtomicUsize::new(0);
            let pending = transport.run_request(&state, "mutation", |_, _| async {
                sends.fetch_add(1, Ordering::SeqCst);
                Ok(())
            });
            // The async IPC command exists but has not been polled yet.
            if let Some(token) = replacement {
                state.save_session(0, token).unwrap();
            } else {
                state.sign_out_local().unwrap();
            }
            let reads = memory.1.load(Ordering::SeqCst);
            assert_eq!(
                pending.await.unwrap_err(),
                "Your sign-in changed. Try again."
            );
            assert_eq!(sends.load(Ordering::SeqCst), 0);
            assert_eq!(memory.1.load(Ordering::SeqCst), reads);
            // A rejected stale reservation releases its bounded request slot.
            transport
                .prepare_request(&state, "mutation".into())
                .unwrap();
        }
    }
    #[tokio::test]
    async fn prepared_http_keeps_its_watch_receiver_across_the_first_poll() {
        let state = state();
        state.save_session(0, "account-a").unwrap();
        let transport = crate::transport::Transport::default();
        transport
            .prepare_request(&state, "mutation".into())
            .unwrap();
        let pending = transport.run_request(&state, "mutation", |token, _| {
            assert_eq!(token, "account-a");
            state.save_session(0, "account-b").unwrap();
            std::future::pending::<Result<(), String>>()
        });
        assert_eq!(
            pending.await.unwrap_err(),
            "Your sign-in changed. Try again."
        );
    }
    #[tokio::test]
    async fn unlink_steam_cannot_read_replacement_credentials_on_its_first_poll() {
        let memory = Arc::new(Memory::default());
        let state = AccountState::new(Box::new(memory.clone()));
        state.save_session(0, "account-a").unwrap();
        let transport = crate::transport::Transport::default();
        transport.prepare_request(&state, "unlink".into()).unwrap();
        let pending = unlink_steam(&state, &transport, "unlink");
        state.save_session(0, "account-b").unwrap();
        let reads = memory.1.load(Ordering::SeqCst);
        assert_eq!(
            pending.await.unwrap_err(),
            "Your sign-in changed. Try again."
        );
        assert_eq!(memory.1.load(Ordering::SeqCst), reads);
    }
    #[tokio::test]
    async fn delivered_callback_cannot_claim_a_replacement_handoff_when_first_polled() {
        let state = state();
        let first = state.replace_transaction().unwrap();
        state
            .save_pending(
                first,
                &Pending {
                    link_steam: false,
                    verifier: "first-proof".into(),
                    expires_at: now() + 600,
                },
            )
            .unwrap();
        let claim = claim_callback(&state, "civup://oauth/callback?code=first-code").unwrap();
        let exchanges = AtomicUsize::new(0);
        let pending = state.exchange_callback(claim, |_, _| async {
            exchanges.fetch_add(1, Ordering::SeqCst);
            Ok("late-token".into())
        });
        let second = state.replace_transaction().unwrap();
        state
            .save_pending(
                second,
                &Pending {
                    link_steam: false,
                    verifier: "second-proof".into(),
                    expires_at: now() + 600,
                },
            )
            .unwrap();
        assert!(!pending.await.unwrap());
        assert_eq!(exchanges.load(Ordering::SeqCst), 0);
        let (generation, pending) = state.consume_pending().unwrap();
        assert_eq!(generation, second);
        assert_eq!(pending.verifier, "second-proof");
        assert!(state.snapshot().unwrap().0.is_none());
    }
    #[tokio::test]
    async fn a_claimed_callback_exchanges_only_its_own_code_and_verifier_once() {
        let state = state();
        let generation = state.replace_transaction().unwrap();
        state
            .save_pending(
                generation,
                &Pending {
                    link_steam: false,
                    verifier: "reserved-proof".into(),
                    expires_at: now() + 600,
                },
            )
            .unwrap();
        let claim = claim_callback(&state, "civup://oauth/callback?code=reserved-code").unwrap();
        assert!(claim_callback(&state, "civup://oauth/callback?code=reserved-code").is_err());
        assert!(state
            .exchange_callback(claim, |code, verifier| async move {
                assert_eq!(code, "reserved-code");
                assert_eq!(verifier, "reserved-proof");
                Ok("account-a".into())
            })
            .await
            .unwrap());
        assert_eq!(state.snapshot().unwrap().0.as_deref(), Some("account-a"));
    }
    #[tokio::test]
    async fn steam_link_keeps_the_existing_session_without_a_token_exchange() {
        let state = state();
        state.save_session(0, "original").unwrap();
        let generation = state.replace_transaction().unwrap();
        state
            .save_pending(
                generation,
                &Pending {
                    link_steam: true,
                    verifier: "proof".into(),
                    expires_at: now() + 60,
                },
            )
            .unwrap();
        let claim = claim_callback(&state, "civup://oauth/callback?linked=steam").unwrap();
        assert!(state
            .exchange_callback(claim, |_, _| async {
                panic!("Steam cannot issue a session")
            })
            .await
            .unwrap());
        assert_eq!(state.snapshot().unwrap().0.as_deref(), Some("original"));
    }
    #[tokio::test]
    async fn steam_link_still_accepts_a_code_from_an_older_server() {
        let state = state();
        state.save_session(0, "original").unwrap();
        let generation = state.replace_transaction().unwrap();
        state
            .save_pending(
                generation,
                &Pending {
                    link_steam: true,
                    verifier: "proof".into(),
                    expires_at: now() + 60,
                },
            )
            .unwrap();
        let claim = claim_callback(&state, "civup://oauth/callback?code=handoff").unwrap();
        assert!(state
            .exchange_callback(claim, |code, verifier| async move {
                assert_eq!((code.as_str(), verifier.as_str()), ("handoff", "proof"));
                Ok("renewed".to_string())
            })
            .await
            .unwrap());
        assert_eq!(state.snapshot().unwrap().0.as_deref(), Some("renewed"));
    }

    #[test]
    fn callback_is_exact_and_single_code() {
        assert_eq!(
            callback_code("civup://oauth/callback?code=one"),
            Some("one".into())
        );
        for value in [
            "civup://match/callback?code=x",
            "civup://oauth/other?code=x",
            "https://oauth/callback?code=x",
            "civup://user@oauth/callback?code=x",
            "civup://oauth/callback?code=x&code=y",
            "civup://oauth/callback?code=x#fragment",
        ] {
            assert_eq!(callback_code(value), None);
        }
        assert!(is_callback("civup://oauth/callback?error=access_denied"));
    }
    #[tokio::test]
    async fn response_body_limits_cover_known_and_unannounced_sizes() {
        use tokio_tungstenite::tungstenite::http::Response;
        let response = reqwest::Response::from(
            Response::builder()
                .header("content-length", "100")
                .body(vec![0u8; 100])
                .unwrap(),
        );
        assert!(bounded_bytes(response, 16).await.is_err());
        let response = reqwest::Response::from(Response::new(vec![0u8; 17]));
        assert!(bounded_bytes(response, 16).await.is_err());
        let response = reqwest::Response::from(Response::new(vec![0u8; 16]));
        assert_eq!(bounded_bytes(response, 16).await.unwrap().len(), 16);
    }
}
