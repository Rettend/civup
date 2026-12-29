//! Source-based bridge protocol 1, independent of combat journal protocol 1.
use super::{BridgeError, BridgeResult};
use serde::{Deserialize, Serialize};

pub(super) const SETTINGS: &[&str] = &[
    "Ruleset",
    "Map",
    "MapSize",
    "MPH_PRESET",
    "CPL_SMARTTIMER",
    "TurnTimerType",
    "BBCC_SETTING_YIELD",
    "SettlersConfig",
    "BBS_RIDGES",
    "BBMWraparound",
    "BBM_Team_Spawn",
    "SailorGC_Frequency",
    "Realism",
    "SeaLevel",
    "GameSpeeds",
    "GameStartEra",
    "CityStateCount",
    "GameRandomSeed",
    "MapRandomSeed",
    "NoBarbarians",
    "NoGoodyHuts",
    "VICTORY_SCORE",
    "VICTORY_TECHNOLOGY",
    "VICTORY_CULTURE",
    "VICTORY_CONQUEST",
    "VICTORY_RELIGIOUS",
    "VICTORY_DIPLOMATIC",
    "SailorGC_BUILDER",
    "SailorGC_CIVIC",
    "SailorGC_FAVOR",
    "SailorGC_ENVOY",
    "SailorGC_EUREKA",
    "SailorGC_EXPERIENCE",
    "SailorGC_FAITH",
    "SailorGC_GOLD",
    "SailorGC_GOVERNOR",
    "SailorGC_HEAL",
    "SailorGC_INSPIRATIONS",
    "SailorGC_POPULATION",
    "SailorGC_RELIC",
    "SailorGC_SCOUT",
    "SailorGC_SETTLER",
    "SailorGC_STRATEGIC",
    "SailorGC_TECH",
    "SailorGC_TRADER",
    "Alliance_Military",
    "Alliance_Cultural",
    "Alliance_Religious",
    "Alliance_Economic",
    "Alliance_Research",
];
const MAX_SETTINGS: usize = 128;
const MAX_DIFFERENCES: usize = 81;
/// Civ publishes the lobby about every 2 seconds. The game checks its own copy before it changes anything.
pub const EDITABLE_MS: u64 = 10_000;
pub fn setting_names() -> &'static [&'static str] {
    SETTINGS
}
pub fn known_setting(parameter: &str) -> bool {
    SETTINGS.contains(&parameter)
}
/// Changing one of these can change which other settings and seats exist.
pub fn reshapes_lobby(parameter: &str) -> bool {
    matches!(parameter, "MPH_PRESET" | "Ruleset" | "Map" | "MapSize")
}
pub(super) fn token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}
fn text(s: &str) -> bool {
    s.len() <= 128 && !s.chars().any(char::is_control)
}
fn unique<T>(items: &[T], equal: impl Fn(&T, &T) -> bool) -> bool {
    items
        .iter()
        .enumerate()
        .all(|(i, v)| !items[..i].iter().any(|p| equal(p, v)))
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum Scalar {
    Bool(bool),
    Int(i32),
    Text(String),
}
impl Scalar {
    pub(super) fn valid(&self) -> bool {
        !matches!(self, Self::Text(s) if !token(s))
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Setting {
    pub parameter: String,
    pub value: Scalar,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SlotPatch {
    pub slot: u8,
    pub network_id: Option<String>,
    /// None leaves the team unchanged; Some(-1) selects the game's None team.
    pub team: Option<i8>,
    pub leader: Option<String>,
}
#[derive(Clone, Debug)]
pub struct ApplyRequest {
    pub expected_context: u32,
    /// Engine application revision, not the server attempt revision.
    pub expected_revision: u32,
    pub revision: u32,
    pub settings: Vec<Setting>,
    pub slots: Vec<SlotPatch>,
}
/// Asks the game to move the local player. Only a later snapshot shows whether the seat changed.
#[derive(Clone, Debug)]
pub struct MoveRequest {
    pub expected_context: u32,
    pub expected_revision: u32,
    pub revision: u32,
    pub slot: u8,
    pub network_id: String,
    pub to: u8,
}
/// Native requests have no deserializer and accept no session/attempt/path/Lua fields.
#[derive(Clone, Debug)]
pub enum BridgeRequest {
    Pair,
    Unpair,
    BindAttempt,
    Snapshot,
    Apply(ApplyRequest),
    OwnSlot(ApplyRequest),
    MoveSeat(MoveRequest),
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Operation {
    Pair {
        session: String,
        attempt: String,
    },
    Unpair {},
    BindAttempt {
        session: String,
        attempt: String,
    },
    Snapshot {},
    OwnSlot {
        expected_revision: u32,
        revision: u32,
        slots: Vec<SlotPatch>,
    },
    MoveSeat {
        expected_revision: u32,
        revision: u32,
        slot: u8,
        network_id: String,
        to: u8,
    },
    Apply {
        expected_revision: u32,
        revision: u32,
        settings: Vec<Setting>,
        slots: Vec<SlotPatch>,
    },
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Command {
    pub protocol: u8,
    pub nonce: String,
    pub client: String,
    pub seq: u32,
    pub expires_at_ms: u64,
    pub context: u32,
    pub operation: Operation,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Unknown,
    Lobby,
    Game,
    Loading,
    Left,
    Unavailable,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkerState {
    Starting,
    Active,
    Stopped,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Pairing {
    pub client: String,
    pub session: String,
    pub attempt: String,
    pub context: u32,
}
impl Pairing {
    fn valid(&self) -> bool {
        [&self.client, &self.session, &self.attempt]
            .iter()
            .all(|s| token(s))
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ObservedSetting {
    pub parameter: String,
    pub value: Option<Scalar>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    pub slot: u8,
    pub network_id: Option<String>,
    pub team: Option<i32>,
    pub leader: Option<String>,
    pub civilization: Option<String>,
    pub human: Option<bool>,
    pub status: Option<i32>,
    pub connected: Option<bool>,
    pub ready: Option<bool>,
    #[serde(default)]
    pub moving_to: Option<u8>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub parameter: String,
    pub available: bool,
    pub writable: bool,
    pub domain: Option<String>,
    pub minimum: Option<i32>,
    pub maximum: Option<i32>,
    pub values: Vec<Scalar>,
    pub truncated: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub host: bool,
    pub editable: bool,
    pub in_session: bool,
    pub game_state: Option<i32>,
    pub local_player: Option<i32>,
    pub host_player: Option<i32>,
    pub transport: Option<i32>,
    pub join_code: Option<String>,
    pub turn: Option<i32>,
    pub paused: Option<bool>,
    pub settings: Vec<ObservedSetting>,
    pub slots: Vec<Slot>,
    pub truncated: bool,
    #[serde(default)]
    pub definitions: Vec<Definition>,
}
impl Snapshot {
    pub(super) fn valid(&self) -> bool {
        self.settings.len() <= MAX_SETTINGS
            && self.slots.len() <= 64
            && self.definitions.len() <= MAX_SETTINGS
            && self.join_code.as_ref().is_none_or(|s| token(s))
            && unique(&self.settings, |a, b| a.parameter == b.parameter)
            && unique(&self.slots, |a, b| a.slot == b.slot)
            && unique(&self.definitions, |a, b| a.parameter == b.parameter)
            && self
                .settings
                .iter()
                .all(|s| token(&s.parameter) && s.value.as_ref().is_none_or(Scalar::valid))
            && self.slots.iter().all(|s| {
                s.slot <= 63
                    && s.moving_to.is_none_or(|to| to <= 63)
                    && s.team.is_none_or(|t| (-1..=63).contains(&t))
                    && [&s.network_id, &s.leader, &s.civilization]
                        .iter()
                        .all(|v| v.as_ref().is_none_or(|s| token(s)))
            })
            && self.definitions.iter().all(|d| {
                token(&d.parameter)
                    && d.domain.as_ref().is_none_or(|s| token(s))
                    && d.values.len() <= 16
                    && d.values.iter().all(Scalar::valid)
                    && !matches!((d.minimum,d.maximum), (Some(a),Some(b)) if a > b)
            })
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Hooks {
    pub lobby_compiled: bool,
    pub game_compiled: bool,
    pub mph_compiled: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SlotPatchCapability {
    pub team: String,
    pub leader: String,
    pub omitted: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Capabilities {
    pub snapshot: String,
    pub apply_parameters: Vec<String>,
    pub slot_writes: String,
    #[serde(default)]
    pub own_slot: bool,
    #[serde(default)]
    pub move_seat: bool,
    /// One command sets the preset, map, every other setting and the seats.
    #[serde(default)]
    pub whole_lobby: bool,
    pub steam_lobby: Option<String>,
    pub join_code: String,
    pub slot_patch: Option<SlotPatchCapability>,
    pub mods: Option<String>,
    pub restart_cause: Option<String>,
    pub mph_concede: String,
    pub victory: String,
    pub transport: String,
    pub runtime_validated: bool,
}
impl Capabilities {
    pub fn max_settings(&self) -> usize {
        if self.whole_lobby {
            64
        } else {
            32
        }
    }
    pub fn supports_slot_patches(&self) -> bool {
        self.slot_patch.as_ref().is_some_and(|c| {
            c.team == "optional_minus_one_to_63"
                && c.leader == "optional_engine_id"
                && c.omitted == "unchanged"
        })
    }
    fn valid(&self) -> bool {
        self.apply_parameters.len() <= MAX_SETTINGS
            && self.apply_parameters.iter().all(|s| token(s))
            && [
                &self.snapshot,
                &self.slot_writes,
                &self.join_code,
                &self.mph_concede,
                &self.victory,
                &self.transport,
            ]
            .iter()
            .all(|s| text(s))
            && [&self.steam_lobby, &self.mods, &self.restart_cause]
                .iter()
                .all(|s| s.as_ref().is_none_or(|s| text(s)))
            && self
                .slot_patch
                .as_ref()
                .is_none_or(|c| [&c.team, &c.leader, &c.omitted].iter().all(|s| text(s)))
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ResponseCode {
    Paired,
    Unpaired,
    Snapshot,
    Executed,
    Expired,
    StaleContext,
    NotPaired,
    AlreadyPaired,
    AttemptUnbound,
    StaleRevision,
    NotEditable,
    ContextUnavailable,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApplyCode {
    Applied,
    Partial,
    Rejected,
    Error,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Difference {
    pub field: String,
    pub code: String,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AppliedResult {
    pub code: ApplyCode,
    pub differences: Vec<Difference>,
    pub snapshot: Option<Snapshot>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SnapshotResult {
    pub snapshot: Option<Snapshot>,
    pub snapshot_at_ms: u64,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum ResponseResult {
    Applied(AppliedResult),
    Snapshot(SnapshotResult),
}
impl ResponseResult {
    fn valid(&self) -> bool {
        match self {
            Self::Applied(r) => {
                r.differences.len() <= MAX_DIFFERENCES
                    && r.differences
                        .iter()
                        .all(|d| token(&d.field) && token(&d.code))
                    && r.snapshot.as_ref().is_none_or(Snapshot::valid)
            }
            Self::Snapshot(r) => r.snapshot.as_ref().is_none_or(Snapshot::valid),
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BridgeResponse {
    pub kind: String,
    pub command_seq: u32,
    pub code: ResponseCode,
    pub result: Option<ResponseResult>,
    pub context: u32,
    pub phase: Phase,
    pub revision: u32,
    pub association: Option<Pairing>,
}
impl BridgeResponse {
    pub(super) fn valid(&self) -> bool {
        self.kind == "response"
            && self.command_seq > 0
            && self
                .association
                .as_ref()
                .is_none_or(|p| p.valid() && p.context == self.context)
            && match (&self.code, &self.result) {
                (ResponseCode::Executed, Some(r @ ResponseResult::Applied(_)))
                | (ResponseCode::Snapshot, Some(r @ ResponseResult::Snapshot(_))) => r.valid(),
                (ResponseCode::Executed | ResponseCode::Snapshot, _) => false,
                (_, None) => true,
                _ => false,
            }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BridgeStatus {
    pub protocol: u8,
    pub kind: String,
    pub stream: String,
    pub pid: u32,
    pub nonce: String,
    pub dll_version: String,
    pub release: Option<String>,
    pub source_revision: Option<String>,
    pub executable: Option<String>,
    pub backend: String,
    pub game_build: Option<String>,
    pub active: bool,
    pub worker: WorkerState,
    pub observed_at_ms: u64,
    pub context: u32,
    pub phase: Phase,
    pub revision: u32,
    pub pairing: Option<Pairing>,
    pub last_command_seq: u32,
    pub last_response: Option<BridgeResponse>,
    pub snapshot_at_ms: u64,
    pub snapshot: Option<Snapshot>,
    pub pending_command_seq: Option<u32>,
    pub hooks: Hooks,
    pub issued: u64,
    pub dropped: u64,
    pub rejected: u64,
    pub write_errors: u64,
    #[serde(default)]
    pub oversize_records: u64,
    pub capabilities: Capabilities,
}
impl BridgeStatus {
    pub(super) fn parse(bytes: &[u8], stream: &str, now: u64) -> BridgeResult<Self> {
        let status = Self::parse_any_age(bytes, stream, now)?;
        if now - status.observed_at_ms > 15_000 {
            return Err(BridgeError::InvalidData);
        }
        Ok(status)
    }
    pub(super) fn parse_any_age(bytes: &[u8], stream: &str, now: u64) -> BridgeResult<Self> {
        let s: Self = serde_json::from_slice(bytes).map_err(|_| BridgeError::InvalidData)?;
        if s.protocol != 1
            || s.kind != "status"
            || s.stream != stream
            || s.pid == 0
            || s.nonce.len() != 32
            || !s.nonce.bytes().all(|b| b.is_ascii_hexdigit())
            || s.stream != format!("{}-{}", s.pid, s.nonce)
            || ![&s.dll_version, &s.backend].iter().all(|s| text(s))
            || [&s.release, &s.source_revision, &s.executable, &s.game_build]
                .iter()
                .any(|s| s.as_ref().is_some_and(|s| !text(s)))
            || !s.capabilities.valid()
            || s.snapshot.as_ref().is_some_and(|v| !v.valid())
            || s.pairing.as_ref().is_some_and(|p| !p.valid())
            || s.last_response.as_ref().is_some_and(|r| !r.valid())
            || s.pending_command_seq
                .is_some_and(|n| n == 0 || n != s.last_command_seq)
            || s.last_response
                .as_ref()
                .is_some_and(|r| r.command_seq != s.last_command_seq)
            || s.observed_at_ms > now
            || s.snapshot_at_ms > s.observed_at_ms
        {
            return Err(BridgeError::InvalidData);
        }
        Ok(s)
    }
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleEvent {
    Snapshot,
    Loading,
    Started,
    Turn,
    SaveComplete,
    Leave,
    Connection,
    Pause,
    Victory,
    MphConcede,
    Unavailable,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    Connected,
    Disconnecting,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ObservationResult {
    pub code: ApplyCode,
    pub differences: Vec<Difference>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub context: u32,
    pub event: LifecycleEvent,
    pub snapshot: Option<Snapshot>,
    pub player: Option<i32>,
    pub team: Option<i32>,
    pub victory: Option<i32>,
    pub losing_team: Option<i32>,
    pub winning_team: Option<i32>,
    pub engine_event_id: Option<i32>,
    pub victory_type: Option<String>,
    pub connection: Option<ConnectionState>,
    pub command_seq: Option<u32>,
    pub result: Option<ObservationResult>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BridgeEvent {
    Context,
    Observation {
        observation: Observation,
    },
    Response {
        command_seq: u32,
        code: ResponseCode,
        result: Option<ResponseResult>,
    },
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BridgeRecord {
    pub protocol: u8,
    pub stream: String,
    pub seq: u64,
    pub observed_at_ms: u64,
    pub context: u32,
    pub phase: Phase,
    pub revision: u32,
    pub association: Option<Pairing>,
    #[serde(flatten)]
    pub event: BridgeEvent,
}
impl BridgeRecord {
    pub(super) fn parse(bytes: &[u8], stream: &str, now: u64) -> BridgeResult<Self> {
        let r: Self = serde_json::from_slice(bytes).map_err(|_| BridgeError::InvalidData)?;
        let valid = r.protocol == 1
            && r.stream == stream
            && r.seq > 0
            && r.seq <= i64::MAX as u64
            && r.observed_at_ms <= now
            && r.association
                .as_ref()
                .is_none_or(|p| p.valid() && p.context == r.context)
            && match &r.event {
                BridgeEvent::Context => true,
                BridgeEvent::Response { .. } => r.response().is_some_and(|r| r.valid()),
                BridgeEvent::Observation { observation: o } => {
                    o.context == r.context
                        && o.snapshot.as_ref().is_none_or(Snapshot::valid)
                        && [&o.team, &o.losing_team, &o.winning_team]
                            .iter()
                            .all(|t| t.is_none_or(|t| (-1..=63).contains(&t)))
                        && o.victory_type.as_ref().is_none_or(|s| token(s))
                        && o.command_seq.is_some() == o.result.is_some()
                        && (o.event != LifecycleEvent::MphConcede
                            || (r.phase == Phase::Game
                                && o.losing_team.is_some_and(|t| (0..=63).contains(&t))
                                && o.winning_team.is_none_or(|t| {
                                    (0..=63).contains(&t) && Some(t) != o.losing_team
                                })
                                && o.snapshot.as_ref().is_some_and(|s| {
                                    s.host
                                        && s.local_player.is_some()
                                        && s.local_player == s.host_player
                                })))
                        && o.result.as_ref().is_none_or(|r| {
                            r.differences.len() <= MAX_DIFFERENCES
                                && r.differences
                                    .iter()
                                    .all(|d| token(&d.field) && token(&d.code))
                        })
                }
            };
        if !valid {
            return Err(BridgeError::InvalidData);
        }
        Ok(r)
    }
    pub fn response(&self) -> Option<BridgeResponse> {
        match &self.event {
            BridgeEvent::Response {
                command_seq,
                code,
                result,
            } => Some(BridgeResponse {
                kind: "response".into(),
                command_seq: *command_seq,
                code: code.clone(),
                result: result.clone(),
                context: self.context,
                phase: self.phase,
                revision: self.revision,
                association: self.association.clone(),
            }),
            _ => None,
        }
    }
}
