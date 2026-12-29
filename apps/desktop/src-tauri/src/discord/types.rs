use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// Native-only server DTOs. Intentionally not Serialize: credentials and room
// identifiers cannot accidentally become a WebView event.
#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub account_id: String,
    pub player_id: String,
    pub discord_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub enabled: bool,
    pub application_id: Option<String>,
    pub identity: Identity,
    pub scopes: Vec<String>,
    pub redirect_uri: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    #[serde(flatten)]
    pub identity: StoredIdentity,
    pub application_id: String,
    pub access_token: String,
    pub refresh_token: String,
    pub token_type: String,
    pub expires_in: u64,
    pub scopes: Vec<String>,
}
// Separate type allows private keyring serialization without allowing the
// authoritative descriptor/identity type into the IPC serializer.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredIdentity {
    pub account_id: String,
    pub player_id: String,
    pub discord_id: String,
}
impl Tokens {
    pub fn matches(&self, config: &Config) -> bool {
        self.identity.account_id == config.identity.account_id
            && self.identity.player_id == config.identity.player_id
            && self.identity.discord_id == config.identity.discord_id
            && Some(&self.application_id) == config.application_id.as_ref()
            && self.token_type == "Bearer"
            && (1..=31_536_000).contains(&self.expires_in)
            && ["sdk.social_layer", "identify"]
                .iter()
                .all(|s| self.scopes.iter().any(|v| v == s))
            && !self.access_token.is_empty()
            && self.access_token.len() <= 16_384
            && !self.refresh_token.is_empty()
            && self.refresh_token.len() <= 16_384
    }
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    pub epoch: String,
    pub rooms_by_player_id: HashMap<String, String>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub session_id: String,
    pub revision: u64,
    pub phase: String,
    pub venue: Venue,
    pub room_keys: Vec<String>,
    pub can_join: bool,
    pub removed: bool,
    pub placement: Option<Placement>,
}
#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Venue {
    Native,
    External,
    Disabled,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Descriptor {
    #[serde(flatten)]
    pub view: View,
    pub identity: Identity,
    pub admission: String,
    pub admission_generation: String,
    pub admission_attempt_id: Option<String>,
    pub rooms: Vec<Room>,
    pub members: Vec<AdmittedMember>,
}
impl Descriptor {
    pub fn offers_room(&self, key: &str) -> bool {
        room_key(key) && self.view.room_keys.iter().any(|room| room == key)
    }
    pub fn has_room(&self, key: &str) -> bool {
        self.offers_room(key) && self.rooms.iter().any(|room| room.key == key)
    }
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub key: String,
    pub lobby_id: String,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmittedMember {
    pub player_id: String,
    pub discord_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub role: String,
}
pub fn room_key(key: &str) -> bool {
    matches!(key, "all" | "team:0" | "team:1")
}
pub fn snowflake(id: &str) -> Option<u64> {
    (!id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit()))
        .then(|| id.parse::<u64>().ok())
        .flatten()
        .filter(|v| *v != 0)
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub input_device_id: Option<String>,
    pub output_device_id: Option<String>,
    pub input_volume: f32,
    pub output_volume: f32,
    pub noise_suppression: bool,
    pub echo_cancellation: bool,
    pub automatic_gain_control: bool,
    pub audio_mode: String,
    pub ptt_key: u32,
    pub ptt_release_delay: u32,
    pub vad_automatic: bool,
    pub vad_threshold: f32,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            input_device_id: None,
            output_device_id: None,
            input_volume: 100.,
            output_volume: 100.,
            noise_suppression: true,
            echo_cancellation: true,
            automatic_gain_control: true,
            audio_mode: "vad".into(),
            ptt_key: 0x56,
            ptt_release_delay: 0,
            vad_automatic: true,
            vad_threshold: -60.,
        }
    }
}
impl Settings {
    pub fn valid(&self) -> bool {
        self.input_volume.is_finite()
            && (0. ..=100.).contains(&self.input_volume)
            && self.output_volume.is_finite()
            && (0. ..=200.).contains(&self.output_volume)
            && self.vad_threshold.is_finite()
            && (-100. ..=0.).contains(&self.vad_threshold)
            && matches!(self.audio_mode.as_str(), "vad" | "ptt")
            && (1..=254).contains(&self.ptt_key)
            && self.ptt_release_delay <= 2000
            && [&self.input_device_id, &self.output_device_id]
                .iter()
                .all(|v| v.as_ref().is_none_or(|s| !s.is_empty() && s.len() <= 512))
    }
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Enable {},
    Disconnect {},
    SelectSession {
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
    },
    Join {
        #[serde(default, rename = "roomKey")]
        room_key: Option<String>,
    },
    Leave {},
    Move {
        #[serde(rename = "roomKey")]
        room_key: String,
    },
    SelfMute {
        muted: bool,
    },
    SelfDeafen {
        deafened: bool,
    },
    Peer {
        #[serde(rename = "memberId")]
        member_id: String,
        muted: bool,
        volume: f32,
    },
    Settings {
        settings: Settings,
    },
    Relationship {
        #[serde(rename = "relationshipId")]
        relationship_id: String,
        operation: String,
    },
    FriendRequest {
        username: String,
    },
    Invite {
        #[serde(rename = "inviteId")]
        invite_id: String,
        operation: String,
    },
    Privacy {
        visible: bool,
    },
}
impl Action {
    pub fn bounded(&self) -> bool {
        let locator = |s: &str| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        };
        match self {
            Self::SelectSession { session_id } => session_id.as_deref().is_none_or(locator),
            Self::Join { room_key: key } => key.as_deref().is_none_or(room_key),
            Self::Move { room_key: key } => room_key(key),
            Self::Peer {
                member_id, volume, ..
            } => locator(member_id) && volume.is_finite() && (0. ..=200.).contains(volume),
            Self::Settings { settings } => settings.valid(),
            Self::Relationship {
                relationship_id,
                operation,
            } => {
                locator(relationship_id)
                    && [
                        "accept",
                        "reject",
                        "cancel",
                        "block",
                        "unblock",
                        "remove",
                        "invite",
                        "joinRequest",
                    ]
                    .contains(&operation.as_str())
            }
            Self::FriendRequest { username } => {
                !username.trim().is_empty()
                    && username.len() <= 64
                    && !username.chars().any(char::is_control)
            }
            Self::Invite {
                invite_id,
                operation,
            } => locator(invite_id) && operation == "accept",
            _ => true,
        }
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterMember {
    pub player_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub role: String,
}
impl From<&AdmittedMember> for RosterMember {
    fn from(v: &AdmittedMember) -> Self {
        Self {
            player_id: v.player_id.clone(),
            display_name: v.display_name.clone(),
            avatar_url: v.avatar_url.clone(),
            role: v.role.clone(),
        }
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    #[serde(flatten)]
    pub roster: RosterMember,
    pub member_id: String,
    pub self_muted: Option<bool>,
    pub self_deafened: Option<bool>,
    pub speaking: Option<bool>,
    pub locally_muted: bool,
    pub volume: f32,
}
#[derive(Clone, Serialize)]
pub struct RoomState {
    pub key: String,
    pub observed: bool,
    pub members: Vec<Member>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relationship {
    pub relationship_id: String,
    pub display_name: String,
    pub username: String,
    pub avatar_url: Option<String>,
    pub kind: String,
    pub online: bool,
    pub playing: bool,
    pub operations: Vec<String>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub invite_id: String,
    pub display_name: String,
    pub kind: String,
    pub operations: Vec<String>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub voice: bool,
    pub devices: bool,
    pub ptt: bool,
    pub friends: bool,
    pub presence: bool,
    pub invites: bool,
    pub microphone_test: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionStage {
    AuthorizeResult,
    AuthorizeCode,
    AuthorizeRedirectEmpty,
    AuthorizeRedirect,
    TokenExchange,
    TokenRefresh,
    TokenInstall,
    InputDevice,
    OutputDevice,
}
// Only numeric SDK metadata is permitted in diagnostic IPC, never Error(),
// ResponseBody(), callback codes, redirects, tokens, or account data.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdkError {
    pub error_type: i32,
    pub error_code: i32,
    pub status: i32,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(skip)]
    pub(super) account_revision: u64,
    pub owner_id: String,
    pub voice_intent_ticket: String,
    pub revision: u64,
    pub available: bool,
    pub unavailable_reason: Option<String>,
    pub capabilities: Capabilities,
    pub status: String,
    pub account_id: Option<String>,
    pub player_id: Option<String>,
    pub session_id: Option<String>,
    pub call_status: String,
    pub room_key: Option<String>,
    pub self_muted: bool,
    pub self_deafened: bool,
    pub ptt_active: bool,
    pub input_detected: Option<bool>,
    pub rooms: Vec<RoomState>,
    pub disconnected: Vec<RosterMember>,
    pub input_devices: Vec<Device>,
    pub output_devices: Vec<Device>,
    pub settings: Settings,
    pub friends: Vec<Relationship>,
    pub invites: Vec<Invite>,
    pub error_code: Option<String>,
    pub error_stage: Option<ConnectionStage>,
    pub sdk_error: Option<SdkError>,
}
impl Snapshot {
    pub fn begin_action(&mut self, action: &Action) {
        // Session selection is also sent by passive UI synchronization. It is
        // not a retry of a failed Enable/Join and must not dismiss that error.
        if !matches!(action, Action::SelectSession { .. }) {
            self.error_code = None;
            self.error_stage = None;
            self.sdk_error = None;
        }
    }
}
impl Default for Snapshot {
    fn default() -> Self {
        let built = cfg!(all(
            feature = "discord-social",
            windows,
            target_arch = "x86_64"
        )) && std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.join("discord_partner_sdk.dll")))
            .is_some_and(|p| p.is_file());
        Self {
            account_revision: 0,
            owner_id: opaque_id(),
            voice_intent_ticket: opaque_id(),
            revision: 0,
            available: built,
            unavailable_reason: (!built).then(|| "sdk_missing".into()),
            capabilities: Capabilities {
                voice: built,
                devices: built,
                ptt: built,
                friends: built,
                presence: built,
                invites: built,
                microphone_test: false,
            },
            status: "disabled".into(),
            account_id: None,
            player_id: None,
            session_id: None,
            call_status: "disconnected".into(),
            room_key: None,
            self_muted: false,
            self_deafened: false,
            ptt_active: false,
            input_detected: None,
            rooms: vec![],
            disconnected: vec![],
            input_devices: vec![],
            output_devices: vec![],
            settings: Settings::default(),
            friends: vec![],
            invites: vec![],
            error_code: None,
            error_stage: None,
            sdk_error: None,
        }
    }
}
pub fn opaque_id() -> String {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).expect("Native action identity requires secure randomness");
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}
#[derive(Clone, Serialize)]
pub struct Error {
    pub code: String,
}
impl From<&str> for Error {
    fn from(code: &str) -> Self {
        Self { code: code.into() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ids_and_settings_are_bounded() {
        assert_eq!(snowflake("18446744073709551615"), Some(u64::MAX));
        assert!(snowflake("0").is_none());
        assert!(snowflake("+1").is_none());
        let mut s = Settings::default();
        assert!(s.valid());
        s.output_volume = f32::NAN;
        assert!(!s.valid());
        assert_ne!(opaque_id(), opaque_id());
    }
    #[test]
    fn passive_session_selection_keeps_enable_failure_until_a_deliberate_action() {
        for code in [
            "voice_unavailable",
            "sdk_missing",
            "sdk_authorization_required",
        ] {
            let mut snapshot = Snapshot::default();
            snapshot.error_code = Some(code.into());
            snapshot.error_stage = Some(ConnectionStage::AuthorizeResult);
            snapshot.sdk_error = Some(SdkError {
                error_type: 2,
                error_code: 50001,
                status: 403,
            });
            snapshot.begin_action(&Action::SelectSession {
                session_id: Some("synthetic-match".into()),
            });
            assert_eq!(snapshot.error_code.as_deref(), Some(code));
            assert_eq!(snapshot.error_stage, Some(ConnectionStage::AuthorizeResult));
            assert!(snapshot.sdk_error.is_some());
            snapshot.begin_action(&Action::SelectSession { session_id: None });
            assert_eq!(snapshot.error_code.as_deref(), Some(code));
            snapshot.begin_action(&Action::Enable {});
            assert!(snapshot.error_code.is_none());
            assert!(snapshot.error_stage.is_none());
            assert!(snapshot.sdk_error.is_none());
        }
    }
    #[test]
    fn ipc_has_no_raw_bridge_or_credentials() {
        for json in [
            r#"{"type":"join"}"#,
            r#"{"type":"join","roomKey":"team:1"}"#,
        ] {
            assert!(serde_json::from_str::<Action>(json).unwrap().bounded());
        }
        assert!(
            !serde_json::from_str::<Action>(r#"{"type":"join","roomKey":"other"}"#)
                .unwrap()
                .bounded()
        );
        assert!(serde_json::from_str::<Action>(r#"{"type":"join","lobbyId":"123"}"#).is_err());
        assert!(
            serde_json::from_str::<Action>(r#"{"type":"UpdateToken","accessToken":"secret"}"#)
                .is_err()
        );
        let mut state = Snapshot::default();
        state.error_stage = Some(ConnectionStage::AuthorizeResult);
        state.sdk_error = Some(SdkError {
            error_type: 2,
            error_code: 50001,
            status: 403,
        });
        let snapshot = serde_json::to_value(state).unwrap();
        assert_eq!(snapshot["errorStage"], "authorizeResult");
        assert_eq!(
            snapshot["sdkError"],
            serde_json::json!({"errorType":2,"errorCode":50001,"status":403})
        );
        assert!(snapshot.get("accessToken").is_none());
        assert!(snapshot.get("discordId").is_none());
        assert!(snapshot.get("accountRevision").is_none());
        let too_long = Action::FriendRequest {
            username: "x".repeat(65),
        };
        assert!(!too_long.bounded());
    }
    #[test]
    fn chosen_room_requires_both_public_room_and_private_sdk_binding() {
        let mut descriptor: Descriptor = serde_json::from_value(serde_json::json!({
            "sessionId": "match", "revision": 1, "phase": "open", "venue": {"kind": "native"},
            "roomKeys": ["all", "team:0"], "canJoin": true, "removed": false, "placement": null,
            "identity": {"accountId": "account", "playerId": "player", "discordId": "123"},
            "admission": "admitted", "admissionGeneration": "generation", "admissionAttemptId": "attempt",
            "rooms": [{"key": "all", "lobbyId": "123"}, {"key": "team:1", "lobbyId": "456"}], "members": []
        })).unwrap();
        assert!(descriptor.has_room("all"));
        assert!(descriptor.offers_room("team:0"));
        assert!(!descriptor.has_room("team:0"));
        assert!(!descriptor.offers_room("team:1"));
        assert!(!descriptor.has_room("team:1"));
        descriptor.view.room_keys.push("team:1".into());
        assert!(descriptor.has_room("team:1"));
    }
}
