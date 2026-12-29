//! Typed native bearer HTTP only. These endpoints never enter client_request.
pub use super::admission::{AdmissionAttempt, AdmissionLease};
use super::admission::{AdmissionOrder, Ledger};
use super::types::*;
use crate::account::{self, AccountState, CredentialReservation};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::Manager;

pub enum Request {
    Config,
    Exchange {
        code: String,
        verifier: String,
        redirect: String,
    },
    Refresh {
        refresh: String,
    },
    Descriptor {
        session: String,
        attempt: Option<AdmissionAttempt>,
        lease: Option<AdmissionLease>,
    },
    Remove {
        attempt: AdmissionAttempt,
        key: String,
    },
    Social,
    Match {
        session: String,
    },
}
pub enum Response {
    Config(Config),
    Tokens(Tokens),
    Descriptor {
        descriptor: Descriptor,
        lease: AdmissionLease,
    },
    Removed(AdmissionAttempt),
    Social(Social),
    Match(Match),
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Control {
    pub player_id: String,
    pub blocked: bool,
    pub muted: bool,
}
pub struct Social {
    pub controls: Vec<Control>,
    pub visible: bool,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub session_id: String,
    pub version: u64,
    pub phase: String,
    pub mode: String,
    pub participant_count: usize,
    pub target_size: usize,
}
#[derive(Clone, Deserialize)]
pub struct Match {
    pub session: Summary,
}
async fn request<T: DeserializeOwned>(
    account: &AccountState,
    bearer: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<T, String> {
    if account::service_origin().is_empty() {
        return Err("voice_unavailable".into());
    }
    let mut request = account
        .client
        .request(method, format!("{}{path}", account::service_origin()))
        .bearer_auth(bearer)
        .header("Accept", "application/json");
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.map_err(|_| "voice_unavailable")?;
    let status = response.status();
    let bytes = account::bounded_bytes(response, 256 * 1024)
        .await
        .map_err(|_| "voice_unavailable")?;
    if !status.is_success() {
        // Optional provider errors must never reject the shared account session.
        if status.as_u16() == 401 {
            return Err("sign_in_required".into());
        }
        let value = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
        let code = value.get("code").and_then(Value::as_str).unwrap_or("");
        return Err(if valid_error(code) {
            code
        } else {
            "voice_unavailable"
        }
        .into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "voice_unavailable".into())
}
fn valid_error(code: &str) -> bool {
    matches!(
        code,
        "sign_in_required"
            | "voice_unavailable"
            | "invalid_voice_request"
            | "voice_forbidden"
            | "voice_removed"
            | "voice_closed"
            | "voice_changed"
            | "voice_pending"
            | "voice_rate_limited"
            | "sdk_account_mismatch"
            | "sdk_authorization_required"
    )
}
pub async fn run(
    app: tauri::AppHandle,
    reservation: CredentialReservation,
    work: Request,
) -> Result<Response, String> {
    static ADMISSION_ORDER: std::sync::OnceLock<AdmissionOrder> = std::sync::OnceLock::new();
    static READ_SLOTS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    static CLEANUP_SLOTS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    let slots = if matches!(work, Request::Remove { .. }) {
        CLEANUP_SLOTS.get_or_init(|| tokio::sync::Semaphore::new(2))
    } else {
        READ_SLOTS.get_or_init(|| tokio::sync::Semaphore::new(8))
    };
    let _slot = slots.try_acquire().map_err(|_| "voice_busy".to_string())?;
    let state = app.state::<AccountState>();
    let account = &*state;
    let revision = reservation.revision;
    account
        .with_reserved_credentials(reservation, |bearer, _| async move {
            use reqwest::Method;
            match work {
                Request::Config => request(
                    account,
                    &bearer,
                    Method::GET,
                    "/api/discord-sdk/config",
                    None,
                )
                .await
                .map(Response::Config),
                Request::Exchange {
                    code,
                    verifier,
                    redirect,
                } => request(
                    account,
                    &bearer,
                    Method::POST,
                    "/api/discord-sdk/token",
                    Some(json!({"code":code,"codeVerifier":verifier,"redirectUri":redirect})),
                )
                .await
                .map(Response::Tokens),
                Request::Refresh { refresh } => request(
                    account,
                    &bearer,
                    Method::POST,
                    "/api/discord-sdk/token/refresh",
                    Some(json!({"refreshToken":refresh})),
                )
                .await
                .map(Response::Tokens),
                Request::Descriptor {
                    session,
                    attempt,
                    lease,
                } => {
                    if attempt.is_some() && lease.is_none() {
                        return Err("voice_changed".into());
                    }
                    if !crate::transport::valid_id(&session) {
                        return Err("invalid_voice_request".into());
                    }
                    let lease = match lease {
                        Some(lease) => lease,
                        None => {
                            ADMISSION_ORDER
                                .get_or_init(Default::default)
                                .acquire()
                                .await
                        }
                    };
                    let descriptor = request(
                        account,
                        &bearer,
                        if attempt.is_some() {
                            Method::POST
                        } else {
                            Method::GET
                        },
                        &format!(
                            "/api/sessions/{session}/voice/{}",
                            if attempt.is_some() {
                                "admission"
                            } else {
                                "descriptor"
                            }
                        ),
                        attempt.as_ref().map(|a| a.body(true)),
                    )
                    .await?;
                    Ok(Response::Descriptor { descriptor, lease })
                }
                Request::Remove { attempt, key } => {
                    let session = &attempt.session;
                    if !crate::transport::valid_id(session) {
                        return Err("invalid_voice_request".into());
                    }
                    let _lease = ADMISSION_ORDER
                        .get_or_init(Default::default)
                        .acquire()
                        .await;
                    let _: Descriptor = request(
                        account,
                        &bearer,
                        Method::DELETE,
                        &format!("/api/sessions/{session}/voice/admission"),
                        Some(attempt.body(false)),
                    )
                    .await?;
                    journal(account, revision, &key, |ledger| {
                        ledger.acknowledge(&attempt);
                        Ok(())
                    })?;
                    Ok(Response::Removed(attempt))
                }
                Request::Social => {
                    let controls: Value =
                        request(account, &bearer, Method::GET, "/api/social/controls", None)
                            .await?;
                    let profile: Value =
                        request(account, &bearer, Method::GET, "/api/social/me", None).await?;
                    Ok(Response::Social(Social {
                        controls: serde_json::from_value(
                            controls.get("items").cloned().unwrap_or(Value::Null),
                        )
                        .map_err(|_| "voice_unavailable")?,
                        visible: profile.pointer("/privacy/presence").and_then(Value::as_str)
                            == Some("everyone"),
                    }))
                }
                Request::Match { session } => {
                    if !crate::transport::valid_id(&session) {
                        return Err("invalid_voice_request".into());
                    }
                    request(
                        account,
                        &bearer,
                        Method::GET,
                        &format!("/api/sessions/{session}"),
                        None,
                    )
                    .await
                    .map(Response::Match)
                }
            }
        })
        .await
        .map_err(|code| {
            if valid_error(&code) {
                code
            } else {
                "voice_changed".into()
            }
        })
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub tokens: Tokens,
    pub expires_at: u64,
    pub settings: Settings,
    // Read the original combined record only for migration. New token records
    // never contain cancellation debt; it lives in the independent journal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admission: Option<AdmissionAttempt>,
}
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
pub fn credential_key(config: &Config) -> String {
    // Origin is already part of AccountState's credential service namespace.
    let mut hash = Sha256::new();
    for value in [
        config.application_id.as_deref().unwrap_or(""),
        &config.identity.account_id,
        &config.identity.discord_id,
    ] {
        hash.update((value.len() as u64).to_le_bytes());
        hash.update(value.as_bytes());
    }
    use base64::Engine;
    format!(
        "discord-sdk:{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash.finalize())
    )
}
pub fn read(app: &tauri::AppHandle, revision: u64, config: &Config) -> Option<Saved> {
    let value = app
        .state::<AccountState>()
        .optional_credential(revision, &credential_key(config), None)
        .ok()
        .flatten()?;
    let saved: Saved = serde_json::from_str(&value).ok()?;
    (saved.tokens.matches(config) && saved.settings.valid()).then_some(saved)
}
pub fn save(
    app: &tauri::AppHandle,
    revision: u64,
    config: &Config,
    saved: &Saved,
) -> Result<(), String> {
    if !saved.tokens.matches(config) {
        return Err("sdk_account_mismatch".into());
    }
    let value = serde_json::to_string(saved).map_err(|_| "sdk_failed")?;
    app.state::<AccountState>()
        .optional_credential(revision, &credential_key(config), Some(Some(&value)))
        .map(|_| ())
        .map_err(|_| "sdk_failed".into())
}
pub fn remove(app: &tauri::AppHandle, revision: u64, config: &Config) -> Result<(), String> {
    app.state::<AccountState>()
        .optional_credential(revision, &credential_key(config), Some(None))
        .map(|_| ())
        .map_err(|_| "sdk_failed".into())
}

fn journal<T>(
    account: &AccountState,
    revision: u64,
    key: &str,
    update: impl FnOnce(&mut Ledger) -> Result<T, String>,
) -> Result<T, String> {
    account.discord_cleanup(revision, key, |value| {
        let mut ledger = Ledger::read(value.as_deref())?;
        let result = update(&mut ledger)?;
        Ok((Some(ledger.encode()?), result))
    })
}
fn cleanup_key(config: &Config) -> String {
    use base64::Engine;
    let player = Sha256::digest(config.identity.player_id.as_bytes());
    format!(
        "{}:{}:cleanup",
        credential_key(config),
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(player)
    )
}
pub fn journal_admission(
    app: &tauri::AppHandle,
    revision: u64,
    config: &Config,
    attempt: AdmissionAttempt,
) -> Result<(), String> {
    journal(
        &app.state::<AccountState>(),
        revision,
        &cleanup_key(config),
        |ledger| ledger.add(attempt),
    )
}
pub fn cleanup(
    app: &tauri::AppHandle,
    revision: u64,
    config: &Config,
    keep: Option<&AdmissionAttempt>,
) {
    let key = cleanup_key(config);
    let pending = app
        .state::<AccountState>()
        .discord_cleanup(revision, &key, |value| {
            let ledger = Ledger::read(value.as_deref())?;
            Ok((
                None,
                ledger
                    .pending()
                    .iter()
                    .filter(|a| Some(*a) != keep)
                    .cloned()
                    .collect::<Vec<_>>(),
            ))
        });
    let Ok(pending) = pending else {
        return;
    };
    // One bounded sequential sweep. Failures remain durable; later enable,
    // selection, admission or shutdown can retry without restoring SDK tokens.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for attempt in pending {
            let Ok(reservation) = app.state::<AccountState>().reserve_credentials() else {
                break;
            };
            if reservation.revision != revision {
                break;
            }
            let _ = run(
                app.clone(),
                reservation,
                Request::Remove {
                    attempt,
                    key: key.clone(),
                },
            )
            .await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn admission_and_cancel_retain_the_same_original_server_ticket() {
        let attempt = AdmissionAttempt {
            session: "session-a".into(),
            attempt_id: opaque_id(),
            expected_generation: "opaque-server-ticket".into(),
        };
        let grant = attempt.body(true);
        let cancel = attempt.body(false);
        assert_eq!(grant["attemptId"], cancel["attemptId"]);
        assert_eq!(grant["expectedGeneration"], cancel["expectedGeneration"]);
        assert!(cancel.get("requestId").is_none());
        assert!(grant.get("discordId").is_none());
        assert!(grant.get("lobbyId").is_none());
    }
    #[test]
    fn credential_names_separate_application_account_and_discord_identity() {
        let mut c = Config {
            enabled: true,
            application_id: Some("100".into()),
            identity: Identity {
                account_id: "account-a".into(),
                player_id: "player-a".into(),
                discord_id: "200".into(),
            },
            scopes: vec![],
            redirect_uri: String::new(),
        };
        let first = credential_key(&c);
        c.identity.discord_id = "201".into();
        assert_ne!(first, credential_key(&c));
        c.identity.discord_id = "200".into();
        c.application_id = Some("101".into());
        assert_ne!(first, credential_key(&c));
        c.application_id = Some("100".into());
        c.identity.account_id = "account-b".into();
        assert_ne!(first, credential_key(&c));
        assert!(!first.contains("account-a"));
        let cleanup = cleanup_key(&c);
        c.identity.player_id = "player-b".into();
        assert_ne!(cleanup, cleanup_key(&c));
        assert!(cleanup.ends_with(":cleanup"));
        assert!(!cleanup.contains("player-a"));
    }
}
