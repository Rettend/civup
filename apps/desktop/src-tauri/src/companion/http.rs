use super::model::{now_ms, valid_id, CaptureContext, Failure, Result};
use crate::account::{self, AccountState, CredentialReservation};
use serde_json::Value;
use tauri::Manager;

// Native-only lease: reserve the original generation before scheduling, never a replacement token.
#[derive(Clone)]
pub struct Lease {
    pub revision: u64,
    pub(super) background: bool,
    changed: tokio::sync::watch::Receiver<u64>,
    app: tauri::AppHandle,
}
pub(super) struct Response {
    pub status: u16,
    pub body: Value,
}
impl Lease {
    pub fn capture(app: &tauri::AppHandle) -> Result<Self> {
        let account = app.state::<AccountState>();
        let credentials = account
            .reserve_credentials()
            .map_err(|e| Failure::diagnostic("sign_in_required", e))?;
        Ok(Self {
            revision: credentials.revision,
            background: false,
            changed: credentials.changed,
            app: app.clone(),
        })
    }
    pub fn current(&self) -> Result<()> {
        if !self.app.state::<AccountState>().is_revision(self.revision)
            || self.changed.has_changed().unwrap_or(true)
        {
            Err(Failure::new("account_changed"))
        } else {
            Ok(())
        }
    }
    pub fn changed(&self) -> tokio::sync::watch::Receiver<u64> {
        self.changed.clone()
    }
    pub async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        stream: Option<(reqwest::Body, u64)>,
    ) -> Result<Value> {
        let details = path
            .split('?')
            .next()
            .is_some_and(|p| p.ends_with("/analysis"));
        let response = self.send_raw(method, path, body, stream).await?;
        if details && super::details::disabled(response.status, &response.body) {
            self.app.state::<super::Companion>().sharing.unavailable();
            return Err(Failure::new("details_disabled"));
        }
        if !(200..300).contains(&response.status) {
            return Err(Failure::diagnostic(
                if response.status == 413 {
                    "upload_limit"
                } else {
                    "request_failed"
                },
                response.status,
            ));
        }
        Ok(response.body)
    }
    pub(super) async fn send_raw(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        stream: Option<(reqwest::Body, u64)>,
    ) -> Result<Response> {
        self.current()?;
        if account::service_origin().is_empty() || !allowed(&method, path) {
            return Err(Failure::new("request_unavailable"));
        }
        let state = self.app.state::<AccountState>();
        let account = &*state;
        let credentials = CredentialReservation {
            revision: self.revision,
            changed: self.changed.clone(),
        };
        account
            .with_reserved_credentials(credentials, |token, _| async move {
                let result: Result<Response> = async {
                    let mut request = account
                        .client
                        .request(method, format!("{}{path}", account::service_origin()))
                        .bearer_auth(token)
                        .header("Accept", "application/json");
                    if stream.is_some() {
                        request = request.timeout(std::time::Duration::from_secs(900));
                    }
                    if let Some(body) = body {
                        request = request.json(&body);
                    }
                    if let Some((body, bytes)) = stream {
                        request = request
                            .header("Content-Type", "application/octet-stream")
                            .header("Content-Length", bytes)
                            .body(body);
                    }
                    let response = request
                        .send()
                        .await
                        .map_err(|e| Failure::diagnostic("upload_interrupted", e))?;
                    let status = response.status();
                    if status.as_u16() == 401 {
                        let _ = account.reject_session(self.revision);
                        return Err(Failure::new("sign_in_required"));
                    }
                    let bytes = account::bounded_bytes(response, 256 * 1024)
                        .await
                        .map_err(|e| Failure::diagnostic("request_failed", e))?;
                    self.current()?;
                    decode_response(status, &bytes)
                }
                .await;
                Ok(result)
            })
            .await
            .map_err(|error| {
                Failure::diagnostic(
                    if account.is_revision(self.revision) {
                        "sign_in_required"
                    } else {
                        "account_changed"
                    },
                    error,
                )
            })?
    }
    pub async fn context(&self, session: &str) -> Result<CaptureContext> {
        if !valid_id(session) {
            return Err(Failure::new("association_required"));
        }
        let identity = self
            .send(reqwest::Method::GET, "/api/account/session", None, None)
            .await?;
        let user = identity
            .get("user")
            .ok_or_else(|| Failure::new("sign_in_required"))?;
        let owner = user
            .get("accountId")
            .and_then(Value::as_str)
            .ok_or_else(|| Failure::new("sign_in_required"))?;
        let player = user
            .get("playerId")
            .and_then(Value::as_str)
            .ok_or_else(|| Failure::new("sign_in_required"))?;
        let value = self
            .send(
                reqwest::Method::GET,
                &format!("/api/games/{session}/capture-context"),
                None,
                None,
            )
            .await?;
        decode_context(value, session, owner, player, now_ms())
    }

    /// The match the server's answer says this account may record.
    pub fn recording_context(
        &self,
        value: Value,
        owner: &str,
        player: &str,
    ) -> Result<Option<CaptureContext>> {
        if value.is_null() || value["status"] == "unavailable" {
            return Ok(None);
        }
        let session = value["sessionId"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or_else(|| Failure::new("association_required"))?;
        if value["status"] == "awaiting-host" {
            if value["reason"] != "not-confirmed" || !value["currentAttemptId"].is_null() {
                return Ok(None);
            }
            let context: CaptureContext = serde_json::from_value(value)
                .map_err(|error| Failure::diagnostic("association_required", error))?;
            if context.schema_version == 1
                && context.account_id.as_deref() == Some(owner)
                && context.player_id == player
                && context.expires_at > now_ms()
            {
                return Ok(Some(context));
            }
            return Err(Failure::new("association_required"));
        }
        let session = session.to_owned();
        decode_context(value, &session, owner, player, now_ms()).map(Some)
    }
}
pub(super) fn decode_response(status: reqwest::StatusCode, bytes: &[u8]) -> Result<Response> {
    let body = match serde_json::from_slice(bytes) {
        Ok(body) => body,
        Err(_) if !status.is_success() => Value::Null,
        Err(error) => return Err(Failure::diagnostic("request_failed", error)),
    };
    Ok(Response {
        status: status.as_u16(),
        body,
    })
}
fn decode_context(
    value: Value,
    session: &str,
    owner: &str,
    player: &str,
    now: u64,
) -> Result<CaptureContext> {
    let awaiting = value["status"] == "awaiting-host"
        && matches!(
            value["reason"].as_str(),
            Some("not-confirmed" | "players-changed" | "settings-changed")
        );
    let context: CaptureContext = serde_json::from_value(value)
        .map_err(|e| Failure::diagnostic("association_required", e))?;
    if awaiting
        && context.schema_version == 1
        && context.account_id.as_deref() == Some(owner)
        && context.player_id == player
        && context.session_id == session
        && context.expires_at > now
        && context.expires_at <= now.saturating_add(125000)
    {
        return Err(Failure::new("recording_confirmation_required"));
    }
    context.validate(session, owner, player, now)?;
    Ok(context)
}

impl super::upload::Transport for Lease {
    async fn before_details(&self, tickets: &[civup_native::Upload]) -> Result<()> {
        let hashes: Vec<_> = tickets
            .iter()
            .filter(|t| t.kind == "save")
            .map(|t| t.sha256.clone())
            .collect();
        let state = self.app.state::<super::Companion>();
        if !state
            .actor
            .call(move |r| Ok(r.store()?.multiplayer_saves(&hashes)?))
            .await?
        {
            return Err(Failure::new("bundle_incomplete"));
        }
        if self.background && !super::details::idle(&self.app).await {
            return Err(Failure::new("details_deferred"));
        }
        self.current()
    }
    fn queued_credentials(&self) -> impl FnOnce() -> Result<()> + Send + 'static {
        let reserved = self.clone();
        move || reserved.current()
    }
    fn current(&self) -> Result<()> {
        Lease::current(self)
    }
    async fn context(&self, session: &str) -> Result<CaptureContext> {
        Lease::context(self, session).await
    }
    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        stream: Option<(reqwest::Body, u64)>,
    ) -> Result<Value> {
        Lease::send(self, method, path, body, stream).await
    }
}
fn allowed(method: &reqwest::Method, path: &str) -> bool {
    let path = match path.split_once("/analysis?ending=") {
        Some((route, ending)) if valid_id(ending) => format!("{route}/analysis"),
        _ => path.to_owned(),
    };
    let p: Vec<_> = path.split('/').collect();
    if p.iter().skip(1).any(|v| !valid_id(v)) {
        return false;
    }
    match (method.as_str(), p.as_slice()) {
        ("GET", ["", "api", "account", "session"]) => true,
        ("GET", ["", "api", "games", "current-capture-context" | "save-requests"]) => true,
        ("POST", ["", "api", "games", "save-requests", _]) => true,
        ("POST", ["", "api", "games", _, "attempts", _, "analysis"]) => true,
        ("GET", ["", "api", "games", _, "capture-context" | "lobby-context"]) => true,
        ("GET", ["", "api", "match", _, "changes"] | ["", "api", "match", "user", _]) => true,
        ("POST", ["", "api", "games", _, "attempts", _, "uploads"]) => true,
        ("POST", ["", "api", "games", _, "automatic-attempt" | "civ-lobby"]) => true,
        ("POST", ["", "api", "games", _, "attempts", _, "report"]) => true,
        ("POST", ["", "api", "uploads", "autosaves", "init"]) => true,
        ("POST", ["", "api", "external-games"] | ["", "api", "external-games", _, "uploads"]) => {
            true
        }
        ("POST", ["", "api", "uploads", "autosaves", _, "complete" | "abort"]) => true,
        ("PUT", ["", "api", "uploads", "autosaves", _, "parts", n]) => {
            n.parse::<u8>().is_ok_and(|n| (1..=7).contains(&n))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn guarded_routes_are_exact_and_an_accepted_503_body_is_not_discarded() {
        assert!(allowed(
            &reqwest::Method::POST,
            "/api/games/session-a/attempts/attempt-a/report"
        ));
        assert!(allowed(&reqwest::Method::GET, "/api/match/match-a/changes"));
        assert!(allowed(
            &reqwest::Method::POST,
            "/api/games/session-a/attempts/attempt-a/analysis?ending=science-0-2"
        ));
        for path in [
            "/api/match/match-a/report",
            "/api/games/session-a/attempts/attempt-a/report/extra",
            "/api/games/session-a/attempts/attempt-a/report?owner=other",
            "/api/games/session-a/attempts/attempt-a/analysis?owner=other",
            "/api/games/session-a/attempts/attempt-a/analysis?ending=science&owner=other",
        ] {
            assert!(!allowed(&reqwest::Method::POST, path));
        }
        let response=decode_response(reqwest::StatusCode::SERVICE_UNAVAILABLE,br#"{"accepted":true,"requestId":"synthetic-request","acceptedAt":1000,"error":"synthetic pending"}"#).unwrap();
        assert_eq!(response.status, 503);
        assert_eq!(response.body["accepted"], true);
        assert_eq!(response.body["requestId"], "synthetic-request");
        assert!(decode_response(reqwest::StatusCode::OK, b"not JSON").is_err());
    }
    #[test]
    fn missing_or_replaced_confirmation_offers_the_real_host_step_only_for_the_authenticated_match()
    {
        for reason in ["not-confirmed", "players-changed", "settings-changed"] {
            let value = serde_json::json!({"schemaVersion":1,"status":"awaiting-host","reason":reason,"accountId":"account-a","playerId":"player-a","sessionId":"session-a","sessionVersion":3,"expiresAt":2000,"currentAttemptId":null});
            assert_eq!(
                decode_context(value.clone(), "session-a", "account-a", "player-a", 1000)
                    .unwrap_err()
                    .code,
                "recording_confirmation_required"
            );
            assert_eq!(
                decode_context(value.clone(), "session-b", "account-a", "player-a", 1000)
                    .unwrap_err()
                    .code,
                "association_required"
            );
            assert_eq!(
                decode_context(value, "session-a", "account-b", "player-b", 1000)
                    .unwrap_err()
                    .code,
                "association_required"
            );
        }
    }
}
