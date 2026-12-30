//! Guarded first-result request for the authenticated automatic-result endpoint.
//! No publication, journal mutation, network IDs, or inferred player identities.
//! The caller must retain this entire request before sending and replay it unchanged.
use super::game::PendingOutcome;
use super::model::{now_ms, CaptureContext, CaptureSlot};
use civup_native::bridge::{BridgeEvent, LifecycleEvent, Phase};
use serde::{de::Error, Deserialize, Deserializer, Serialize};
use std::collections::BTreeSet;

const JS_LIMIT: u64 = 1 << 53;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AutomaticRequest {
    #[serde(deserialize_with = "id80")]
    pub request_id: String,
    #[serde(deserialize_with = "safe_integer")]
    pub expected_version: u64,
    #[serde(deserialize_with = "safe_integer")]
    pub expected_revision: u64,
    #[serde(deserialize_with = "safe_integer")]
    pub attempt_revision: u64,
    #[serde(deserialize_with = "approved_slots")]
    pub slots: Vec<AutomaticSlot>,
    pub evidence: AutomaticEvidence,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AutomaticSlot {
    #[serde(deserialize_with = "slot_number")]
    pub slot: u8,
    #[serde(deserialize_with = "id128")]
    pub player_id: String,
    #[serde(deserialize_with = "game_team")]
    pub game_team: Option<i32>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AutomaticEvidence {
    pub source: EvidenceSource,
    #[serde(deserialize_with = "id80")]
    pub stream: String,
    #[serde(deserialize_with = "positive_integer")]
    pub sequence: u64,
    #[serde(deserialize_with = "safe_integer")]
    pub observed_at: u64,
    #[serde(deserialize_with = "checked_outcome")]
    pub outcome: AutomaticOutcome,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) enum EvidenceSource {
    #[serde(rename = "native-host")]
    NativeHost,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum AutomaticOutcome {
    Victory {
        victory_type: VictoryType,
        winner: Winner,
    },
    Concession {
        #[serde(deserialize_with = "team_number")]
        losing_team: u8,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional_team"
        )]
        winning_team: Option<u8>,
    },
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum VictoryType {
    Science,
    Culture,
    Domination,
    Religious,
    Diplomatic,
    Score,
}
impl VictoryType {
    pub(super) fn from_engine(value: &str) -> Option<Self> {
        Some(match value {
            "VICTORY_TECHNOLOGY" => Self::Science,
            "VICTORY_CULTURE" => Self::Culture,
            "VICTORY_CONQUEST" => Self::Domination,
            "VICTORY_RELIGIOUS" => Self::Religious,
            "VICTORY_DIPLOMATIC" => Self::Diplomatic,
            "VICTORY_SCORE" => Self::Score,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Winner {
    Slot {
        #[serde(deserialize_with = "slot_number")]
        slot: u8,
    },
    Team {
        #[serde(deserialize_with = "team_number")]
        team: u8,
    },
}

fn identifier(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
fn native_client(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 96
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}
fn safe(value: u64) -> bool {
    value < JS_LIMIT
}
fn valid_team(value: Option<i32>) -> bool {
    value.is_none_or(|team| (-1..=63).contains(&team))
}

fn safe_integer<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = u64::deserialize(d)?;
    if safe(value) {
        Ok(value)
    } else {
        Err(D::Error::custom("integer exceeds the JSON safe range"))
    }
}
fn positive_integer<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = safe_integer(d)?;
    if value > 0 {
        Ok(value)
    } else {
        Err(D::Error::custom("sequence must be positive"))
    }
}
fn bounded_id<'de, D: Deserializer<'de>>(d: D, maximum: usize) -> Result<String, D::Error> {
    let value = String::deserialize(d)?;
    if identifier(&value, maximum) {
        Ok(value)
    } else {
        Err(D::Error::custom("invalid identifier"))
    }
}
fn id80<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    bounded_id(d, 80)
}
fn id128<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    bounded_id(d, 128)
}
fn slot_number<'de, D: Deserializer<'de>>(d: D) -> Result<u8, D::Error> {
    let value = u8::deserialize(d)?;
    if value <= 61 {
        Ok(value)
    } else {
        Err(D::Error::custom("invalid player slot"))
    }
}
fn team_number<'de, D: Deserializer<'de>>(d: D) -> Result<u8, D::Error> {
    let value = u8::deserialize(d)?;
    if value <= 63 {
        Ok(value)
    } else {
        Err(D::Error::custom("invalid game team"))
    }
}
fn optional_team<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u8>, D::Error> {
    // Missing is allowed; explicit null is not part of the backend outcome DTO.
    team_number(d).map(Some)
}
fn game_team<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i32>, D::Error> {
    let value = Option::<i32>::deserialize(d)?;
    if valid_team(value) {
        Ok(value)
    } else {
        Err(D::Error::custom("invalid game team"))
    }
}
fn approved_slots<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<AutomaticSlot>, D::Error> {
    let value = Vec::<AutomaticSlot>::deserialize(d)?;
    if !(2..=12).contains(&value.len())
        || value.iter().map(|p| p.slot).collect::<BTreeSet<_>>().len() != value.len()
        || value
            .iter()
            .map(|p| &p.player_id)
            .collect::<BTreeSet<_>>()
            .len()
            != value.len()
    {
        return Err(D::Error::custom("incomplete or duplicate player slots"));
    }
    Ok(value)
}

fn checked_outcome<'de, D: Deserializer<'de>>(d: D) -> Result<AutomaticOutcome, D::Error> {
    let outcome = AutomaticOutcome::deserialize(d)?;
    if matches!(&outcome, AutomaticOutcome::Concession { losing_team, winning_team: Some(winner) } if losing_team == winner)
    {
        return Err(D::Error::custom("concession teams must differ"));
    }
    Ok(outcome)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Team(i32),
    Player(u8),
}
fn side(slot: &CaptureSlot) -> Side {
    match slot.team {
        Some(team) if team >= 0 => Side::Team(team),
        _ => Side::Player(slot.slot),
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum NativeSide {
    Team(i32),
    Slot(u8),
}
fn native_side(slot: u8, team: Option<i32>) -> NativeSide {
    match team {
        Some(team) if team >= 0 => NativeSide::Team(team),
        _ => NativeSide::Slot(slot),
    }
}
fn complete_roster(slots: &[CaptureSlot]) -> bool {
    (2..=12).contains(&slots.len())
        && slots
            .iter()
            .all(|p| p.slot <= 61 && identifier(&p.player_id, 128) && valid_team(p.team))
        && slots.iter().map(|p| p.slot).collect::<BTreeSet<_>>().len() == slots.len()
        && slots
            .iter()
            .map(|p| &p.player_id)
            .collect::<BTreeSet<_>>()
            .len()
            == slots.len()
}

/// Builds a new first-report candidate only. Retries must use the already retained
/// DTO, not call this again with refreshed fences or a newly generated request ID.
pub(super) fn build(
    pending: &PendingOutcome,
    fresh: &CaptureContext,
    client_id: &str,
    expected_revision: u64,
    request_id: String,
) -> Option<AutomaticRequest> {
    build_at(
        pending,
        fresh,
        client_id,
        expected_revision,
        request_id,
        now_ms(),
    )
}

// Deterministic validation core; the public entry point supplies only the current
// time needed to reject expired context grants and future first-receipt timestamps.
fn build_at(
    pending: &PendingOutcome,
    fresh: &CaptureContext,
    client_id: &str,
    expected_revision: u64,
    request_id: String,
    now: u64,
) -> Option<AutomaticRequest> {
    let record = &pending.record;
    if !identifier(&request_id, 80)
        || !native_client(client_id)
        || !identifier(&pending.account_id, 128)
        || !identifier(&pending.attempt_id, 128)
        || !identifier(&fresh.player_id, 128)
        || !identifier(&fresh.session_id, 128)
        || !fresh
            .match_id
            .as_deref()
            .is_some_and(|id| identifier(id, 128))
        || fresh.schema_version != 1
        || fresh.status != "associated"
        || fresh.phase.as_deref() != Some("active")
        || fresh.publication.as_deref() != Some("public-after-match")
        || fresh.expires_at <= now
        || fresh.expires_at > now.saturating_add(125_000)
        || fresh.account_id.as_deref() != Some(pending.account_id.as_str())
        || fresh.attempt_id.as_deref() != Some(pending.attempt_id.as_str())
        || fresh.revision != Some(pending.attempt_revision)
        || fresh.settings_revision != Some(pending.settings_revision)
        || ![
            expected_revision,
            fresh.session_version,
            pending.attempt_revision,
            pending.settings_revision,
            fresh.expires_at,
            record.seq,
            record.observed_at_ms,
            pending.received_at_ms,
        ]
        .into_iter()
        .all(safe)
        || record.protocol != 1
        || record.context == 0
        || record.phase != Phase::Game
        || !identifier(&record.stream, 80)
        || record.seq == 0
        || pending.received_at_ms > now
        || pending.received_at_ms.checked_sub(record.observed_at_ms)? > 15_000
        || !complete_roster(&pending.slots)
        || !complete_roster(&fresh.slots)
        || pending.slots.len() != fresh.slots.len()
        || pending.slots.iter().any(|p| !fresh.slots.contains(p))
    {
        return None;
    }
    let pairing = record.association.as_ref()?;
    if pairing.client != client_id
        || pairing.session != fresh.session_id
        || pairing.attempt != pending.attempt_id
        || pairing.context != record.context
    {
        return None;
    }
    let BridgeEvent::Observation { observation } = &record.event else {
        return None;
    };
    if observation.context != record.context
        || observation.connection.is_some()
        || observation.command_seq.is_some()
        || observation.result.is_some()
    {
        return None;
    }
    let snapshot = observation.snapshot.as_ref()?;
    let host_slot = snapshot.local_player?;
    if !snapshot.host
        || !snapshot.in_session
        || snapshot.truncated
        || snapshot.host_player != Some(host_slot)
        || !(0..=61).contains(&host_slot)
        || snapshot.slots.len() > 64
        || snapshot
            .slots
            .iter()
            .any(|p| p.slot > 63 || !valid_team(p.team))
        || snapshot
            .slots
            .iter()
            .map(|p| p.slot)
            .collect::<BTreeSet<_>>()
            .len()
            != snapshot.slots.len()
        || !pending
            .slots
            .iter()
            .any(|p| i32::from(p.slot) == host_slot && p.player_id == fresh.player_id)
        || snapshot.slots.iter().any(|p| {
            // An unknown human flag is not proof that an extra seat is only AI.
            p.human != Some(false) && !pending.slots.iter().any(|approved| approved.slot == p.slot)
        })
    {
        return None;
    }

    let mut mapping: Vec<(Side, NativeSide)> = Vec::new();
    let mut slots = Vec::with_capacity(pending.slots.len());
    for approved in &pending.slots {
        let observed = snapshot.slots.iter().find(|p| p.slot == approved.slot)?;
        if observed.human != Some(true) {
            return None;
        }
        let canonical = side(approved);
        let native = native_side(approved.slot, observed.team);
        if mapping.iter().any(|(old, value)| {
            (*old == canonical && *value != native) || (*value == native && *old != canonical)
        }) {
            return None;
        }
        if !mapping.iter().any(|(old, _)| *old == canonical) {
            mapping.push((canonical, native));
        }
        slots.push(AutomaticSlot {
            slot: approved.slot,
            player_id: approved.player_id.clone(),
            game_team: observed.team,
        });
    }
    if mapping.len() != 2 {
        return None;
    }
    let mapped_team = |team: i32| -> Option<Side> {
        if !(0..=63).contains(&team) {
            return None;
        }
        mapping.iter().find_map(|(canonical, native)| {
            (*native == NativeSide::Team(team)).then_some(*canonical)
        })
    };
    let outcome = match observation.event {
        LifecycleEvent::Victory => {
            if observation.losing_team.is_some()
                || observation.winning_team.is_some()
                || !valid_team(observation.team)
            {
                return None;
            }
            let victory_type = VictoryType::from_engine(observation.victory_type.as_deref()?)?;
            let winner = if let Some(slot) = observation.player {
                let slot = u8::try_from(slot).ok().filter(|slot| *slot <= 61)?;
                let canonical = side(pending.slots.iter().find(|p| p.slot == slot)?);
                if let Some(team) = observation.team.filter(|team| *team >= 0) {
                    if mapped_team(team)? != canonical {
                        return None;
                    }
                }
                Winner::Slot { slot }
            } else {
                let team = observation.team?;
                mapped_team(team)?;
                Winner::Team {
                    team: u8::try_from(team).ok()?,
                }
            };
            AutomaticOutcome::Victory {
                victory_type,
                winner,
            }
        }
        LifecycleEvent::MphConcede => {
            // Only the reviewed concession team fields establish this outcome.
            // Do not reinterpret victory/player hints with guessed concede semantics.
            if observation.player.is_some()
                || observation.team.is_some()
                || observation.victory.is_some()
                || observation.victory_type.is_some()
            {
                return None;
            }
            let losing_team = observation.losing_team?;
            let loser = mapped_team(losing_team)?;
            if let Some(winning_team) = observation.winning_team {
                if mapped_team(winning_team)? == loser {
                    return None;
                }
            }
            AutomaticOutcome::Concession {
                losing_team: u8::try_from(losing_team).ok()?,
                winning_team: observation
                    .winning_team
                    .map(u8::try_from)
                    .transpose()
                    .ok()?,
            }
        }
        _ => return None,
    };
    slots.sort_by_key(|p| p.slot);
    Some(AutomaticRequest {
        request_id,
        expected_version: fresh.session_version,
        expected_revision,
        attempt_revision: pending.attempt_revision,
        slots,
        evidence: AutomaticEvidence {
            source: EvidenceSource::NativeHost,
            stream: record.stream.clone(),
            sequence: record.seq,
            observed_at: record.observed_at_ms,
            outcome,
        },
    })
}

#[cfg(test)]
#[path = "automatic_request_tests.rs"]
mod tests;
