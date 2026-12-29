use super::*;
use civup_native::bridge::{Observation, Slot, Snapshot};
use serde_json::{json, Value};

const NOW: u64 = 1_000_000;
const CLIENT: &str = "companion-synthetic.owner-a";

fn fixture() -> (PendingOutcome, CaptureContext) {
    let fresh: CaptureContext = serde_json::from_value(json!({
        "schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a",
        "sessionId":"session-a","matchId":"match-a","attemptId":"attempt-a","revision":7,
        "sessionVersion":41,"settingsRevision":3,"expiresAt":NOW+120_000,"phase":"active",
        "publication":"public-after-match","slots":[
            {"slot":0,"playerId":"player-a","team":9},
            {"slot":3,"playerId":"player-b","team":9},
            {"slot":8,"playerId":"player-c","team":4},
            {"slot":12,"playerId":"player-d","team":4}
        ]
    }))
    .unwrap();
    let record = serde_json::from_value(json!({
        "protocol":1,"stream":"42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","seq":33,
        "observed_at_ms":NOW-60_000,"context":2,"phase":"game","revision":6,
        "association":{"client":CLIENT,"session":"session-a","attempt":"attempt-a","context":2},
        "kind":"observation","observation":{
            "context":2,"event":"victory","team":27,"victory_type":"VICTORY_TECHNOLOGY",
            "snapshot":{"host":true,"editable":false,"in_session":true,"local_player":0,
                "host_player":0,"settings":[],"truncated":false,"slots":[
                    {"slot":12,"team":5,"human":true,"network_id":"untrusted-network-d"},
                    {"slot":3,"team":27,"human":true,"network_id":"untrusted-network-b"},
                    {"slot":0,"team":27,"human":true,"network_id":"untrusted-network-a"},
                    {"slot":8,"team":5,"human":true,"network_id":"untrusted-network-c"},
                    {"slot":63,"team":63,"human":false}
                ]}
        }
    }))
    .unwrap();
    let pending = PendingOutcome {
        key: "synthetic-evidence-key".into(),
        account_id: "account-a".into(),
        attempt_id: "attempt-a".into(),
        attempt_revision: 7,
        slots: fresh.slots.clone(),
        settings_revision: 3,
        received_at_ms: NOW - 55_000,
        record,
    };
    (pending, fresh)
}
fn observation(pending: &mut PendingOutcome) -> &mut Observation {
    let BridgeEvent::Observation { observation } = &mut pending.record.event else {
        panic!("fixture event");
    };
    observation
}
fn snapshot(pending: &mut PendingOutcome) -> &mut Snapshot {
    observation(pending).snapshot.as_mut().unwrap()
}
fn candidate(pending: &PendingOutcome, fresh: &CaptureContext) -> Option<AutomaticRequest> {
    build_at(pending, fresh, CLIENT, 11, "request-a".into(), NOW)
}
fn value(pending: &PendingOutcome, fresh: &CaptureContext) -> Value {
    serde_json::to_value(candidate(pending, fresh).unwrap()).unwrap()
}
fn native_slot(slot: u8, team: Option<i32>, human: Option<bool>) -> Slot {
    serde_json::from_value(json!({"slot":slot,"team":team,"human":human})).unwrap()
}
fn one_v_one() -> (PendingOutcome, CaptureContext) {
    let (mut pending, mut fresh) = fixture();
    fresh.slots = vec![
        CaptureSlot {
            slot: 0,
            player_id: "player-a".into(),
            team: None,
            leader: None,
        },
        CaptureSlot {
            slot: 8,
            player_id: "player-c".into(),
            team: Some(-1),
            leader: None,
        },
    ];
    pending.slots = fresh.slots.clone();
    snapshot(&mut pending).slots = vec![
        native_slot(8, None, Some(true)),
        native_slot(0, Some(-1), Some(true)),
    ];
    observation(&mut pending).player = Some(0);
    observation(&mut pending).team = Some(-1);
    (pending, fresh)
}
fn concession() -> (PendingOutcome, CaptureContext) {
    let (mut pending, fresh) = fixture();
    let observed = observation(&mut pending);
    observed.event = LifecycleEvent::MphConcede;
    observed.team = None;
    observed.victory_type = None;
    observed.losing_team = Some(5);
    observed.winning_team = Some(27);
    (pending, fresh)
}

#[test]
fn exact_dto_uses_current_session_version_but_original_attempt_revision_and_native_teams() {
    let (pending, mut fresh) = fixture();
    fresh.session_version = 85;
    fresh.slots.reverse();
    let pending_before = pending.clone();
    let fresh_before = serde_json::to_value(&fresh).unwrap();
    assert_eq!(
        value(&pending, &fresh),
        json!({
            "requestId":"request-a","expectedVersion":85,"expectedRevision":11,"attemptRevision":7,
            "slots":[
                {"slot":0,"playerId":"player-a","gameTeam":27},
                {"slot":3,"playerId":"player-b","gameTeam":27},
                {"slot":8,"playerId":"player-c","gameTeam":5},
                {"slot":12,"playerId":"player-d","gameTeam":5}
            ],
            "evidence":{"source":"native-host","stream":"42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "sequence":33,"observedAt":NOW-60_000,
                "outcome":{"type":"victory","victoryType":"science","winner":{"team":27}}}
        })
    );
    assert_eq!(pending, pending_before);
    assert_eq!(serde_json::to_value(&fresh).unwrap(), fresh_before);
    let text = value(&pending, &fresh).to_string();
    for excluded in [
        "network",
        "accountId",
        "sessionId",
        "settingsRevision",
        "placements",
        "loser",
        "synthetic-evidence-key",
    ] {
        assert!(!text.contains(excluded), "unexpected field: {excluded}");
    }
}

#[test]
fn original_request_roundtrips_without_refreshing_any_fences_ids_or_first_receipt() {
    let (pending, mut fresh) = fixture();
    let original = candidate(&pending, &fresh).unwrap();
    let bytes = serde_json::to_vec(&original).unwrap();
    fresh.session_version += 10;
    fresh.revision = Some(999);
    fresh.phase = Some("reported".into());
    assert!(candidate(&pending, &fresh).is_none());
    let restored: AutomaticRequest = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(restored, original);
    assert_eq!(serde_json::to_vec(&restored).unwrap(), bytes);
    assert_eq!(restored.attempt_revision, 7);
    assert_eq!(restored.expected_version, 41);
}

#[test]
fn singleton_unteamed_players_remain_distinct_and_need_a_mapped_winning_slot() {
    let (mut pending, fresh) = one_v_one();
    let result = value(&pending, &fresh);
    assert_eq!(
        result["slots"],
        json!([
            {"slot":0,"playerId":"player-a","gameTeam":-1},
            {"slot":8,"playerId":"player-c","gameTeam":null}
        ])
    );
    assert_eq!(result["evidence"]["outcome"]["winner"], json!({"slot":0}));
    observation(&mut pending).player = None;
    assert!(candidate(&pending, &fresh).is_none());
    observation(&mut pending).player = Some(8);
    observation(&mut pending).team = None;
    assert_eq!(
        value(&pending, &fresh)["evidence"]["outcome"]["winner"],
        json!({"slot":8})
    );
}

#[test]
fn victory_slot_and_nonnegative_team_hints_must_name_the_same_canonical_side() {
    let (mut pending, fresh) = fixture();
    observation(&mut pending).player = Some(3);
    assert_eq!(
        value(&pending, &fresh)["evidence"]["outcome"]["winner"],
        json!({"slot":3})
    );
    observation(&mut pending).player = Some(8);
    assert!(candidate(&pending, &fresh).is_none());
    observation(&mut pending).team = Some(5);
    assert_eq!(
        value(&pending, &fresh)["evidence"]["outcome"]["winner"],
        json!({"slot":8})
    );
    for slot in [-1, 1, 61, 62, 63, i32::MAX] {
        observation(&mut pending).player = Some(slot);
        assert!(candidate(&pending, &fresh).is_none(), "slot: {slot}");
    }
    for team in [None, Some(-1), Some(-2), Some(9), Some(64)] {
        let (mut pending, fresh) = fixture();
        observation(&mut pending).team = team;
        assert!(
            candidate(&pending, &fresh).is_none(),
            "unmapped team: {team:?}"
        );
    }
}

#[test]
fn only_the_six_exact_engine_victory_constants_map_to_typed_outcomes() {
    let (mut pending, fresh) = fixture();
    for (engine, expected) in [
        ("VICTORY_TECHNOLOGY", "science"),
        ("VICTORY_CULTURE", "culture"),
        ("VICTORY_CONQUEST", "domination"),
        ("VICTORY_RELIGIOUS", "religious"),
        ("VICTORY_DIPLOMATIC", "diplomatic"),
        ("VICTORY_SCORE", "score"),
    ] {
        observation(&mut pending).victory_type = Some(engine.into());
        assert_eq!(
            value(&pending, &fresh)["evidence"]["outcome"]["victoryType"],
            json!(expected)
        );
    }
    for engine in [
        None,
        Some("science"),
        Some("0"),
        Some("VICTORY_SCIENCE"),
        Some("VICTORY_CUSTOM"),
        Some("VICTORY_DEFAULT"),
        Some("VICTORY_TIME"),
        Some("VICTORY_TIE"),
        Some("victory_score"),
    ] {
        observation(&mut pending).victory_type = engine.map(str::to_owned);
        observation(&mut pending).victory = Some(0); // Numeric enum IDs are never a fallback.
        assert!(candidate(&pending, &fresh).is_none(), "victory: {engine:?}");
    }
}

#[test]
fn concession_preserves_only_reviewed_team_fields_and_optional_winner() {
    let (mut pending, fresh) = concession();
    assert_eq!(
        value(&pending, &fresh)["evidence"]["outcome"],
        json!({
            "type":"concession","losingTeam":5,"winningTeam":27
        })
    );
    observation(&mut pending).winning_team = None;
    let result = candidate(&pending, &fresh).unwrap();
    let encoded = serde_json::to_value(&result).unwrap();
    assert_eq!(
        encoded["evidence"]["outcome"],
        json!({"type":"concession","losingTeam":5})
    );
    assert_eq!(
        serde_json::from_value::<AutomaticRequest>(encoded).unwrap(),
        result
    );
    for case in 0..8 {
        let (mut pending, fresh) = concession();
        let observed = observation(&mut pending);
        match case {
            0 => observed.losing_team = None,
            1 => observed.losing_team = Some(-1),
            2 => observed.losing_team = Some(9), // canonical number is not the observed team
            3 => observed.winning_team = Some(5),
            4 => observed.winning_team = Some(9),
            5 => observed.winning_team = Some(-1),
            6 => observed.player = Some(0),
            _ => observed.victory_type = Some("VICTORY_SCORE".into()),
        }
        assert!(
            candidate(&pending, &fresh).is_none(),
            "concession case: {case}"
        );
    }
}

#[test]
fn owner_association_revision_roster_freshness_and_host_fences_fail_closed() {
    for case in 0..47 {
        let (mut pending, mut fresh) = fixture();
        match case {
            0 => pending.account_id = "account-b".into(),
            1 => fresh.account_id = None,
            2 => pending.attempt_id = "attempt-b".into(),
            3 => fresh.attempt_id = None,
            4 => fresh.revision = Some(8),
            5 => fresh.revision = None,
            6 => fresh.settings_revision = Some(4),
            7 => fresh.settings_revision = None,
            8 => fresh.status = "unassociated".into(),
            9 => fresh.schema_version = 2,
            10 => fresh.phase = Some("reported".into()),
            11 => fresh.expires_at = NOW,
            12 => fresh.publication = None,
            13 => pending.record.association = None,
            14 => pending.record.association.as_mut().unwrap().client = "other-client".into(),
            15 => pending.record.association.as_mut().unwrap().session = "session-b".into(),
            16 => pending.record.association.as_mut().unwrap().attempt = "attempt-b".into(),
            17 => pending.record.association.as_mut().unwrap().context += 1,
            18 => pending.record.phase = Phase::Lobby,
            19 => observation(&mut pending).context += 1,
            20 => pending.received_at_ms = pending.record.observed_at_ms - 1,
            21 => pending.received_at_ms = pending.record.observed_at_ms + 15_001,
            22 => pending.received_at_ms = NOW + 1,
            23 => snapshot(&mut pending).host = false,
            24 => snapshot(&mut pending).host_player = Some(3),
            25 => snapshot(&mut pending).local_player = None,
            26 => snapshot(&mut pending).truncated = true,
            27 => snapshot(&mut pending).in_session = false,
            28 => fresh.slots[0].player_id = "replacement-player".into(),
            29 => fresh.slots[0].team = Some(10),
            30 => {
                fresh.slots.pop();
            }
            31 => fresh.slots[1] = fresh.slots[0].clone(),
            32 => {
                pending.slots[1].player_id = pending.slots[0].player_id.clone();
                fresh.slots = pending.slots.clone();
            }
            33 => {
                pending.slots[1].slot = pending.slots[0].slot;
                fresh.slots = pending.slots.clone();
            }
            34 => snapshot(&mut pending).slots.retain(|p| p.slot != 3),
            35 => {
                snapshot(&mut pending)
                    .slots
                    .iter_mut()
                    .find(|p| p.slot == 3)
                    .unwrap()
                    .human = Some(false)
            }
            36 => {
                snapshot(&mut pending)
                    .slots
                    .iter_mut()
                    .find(|p| p.slot == 3)
                    .unwrap()
                    .human = None
            }
            37 => {
                let duplicate = snapshot(&mut pending).slots[0].clone();
                snapshot(&mut pending).slots.push(duplicate);
            }
            38 => {
                snapshot(&mut pending)
                    .slots
                    .iter_mut()
                    .find(|p| p.slot == 63)
                    .unwrap()
                    .human = Some(true)
            }
            39 => {
                let s = snapshot(&mut pending);
                s.local_player = Some(62);
                s.host_player = Some(62);
            }
            40 => fresh.player_id = "player-c".into(),
            41 => observation(&mut pending).event = LifecycleEvent::Turn,
            42 => observation(&mut pending).snapshot = None,
            43 => pending.record.protocol = 2,
            44 => pending.record.context = 0,
            45 => fresh.match_id = None,
            _ => {
                snapshot(&mut pending)
                    .slots
                    .iter_mut()
                    .find(|p| p.slot == 63)
                    .unwrap()
                    .human = None
            }
        }
        assert!(candidate(&pending, &fresh).is_none(), "fence case: {case}");
    }
    let (mut pending, fresh) = fixture();
    pending.received_at_ms = pending.record.observed_at_ms + 15_000;
    assert!(candidate(&pending, &fresh).is_some());
    // Historic observations do not become stale merely because a journal restarts:
    // only their immutable FIRST-receipt gap is used, not time since this build.
    assert!(NOW - pending.record.observed_at_ms > 15_000);
}

#[test]
fn native_side_alias_splits_no_team_multiplayer_and_ffa_are_never_ranked() {
    for case in 0..9 {
        let (mut pending, mut fresh) = fixture();
        match case {
            0 => {
                for slot in &mut snapshot(&mut pending).slots {
                    if slot.team == Some(5) {
                        slot.team = Some(27);
                    }
                }
            }
            1 => {
                snapshot(&mut pending)
                    .slots
                    .iter_mut()
                    .find(|p| p.slot == 3)
                    .unwrap()
                    .team = Some(5)
            }
            2 => {
                snapshot(&mut pending)
                    .slots
                    .iter_mut()
                    .find(|p| p.slot == 3)
                    .unwrap()
                    .team = None
            }
            3 => {
                for slot in &mut snapshot(&mut pending).slots {
                    if slot.team == Some(27) {
                        slot.team = Some(-1);
                    }
                }
            }
            4 => {
                pending.slots[1].team = None;
                fresh.slots = pending.slots.clone();
            }
            5 => {
                for slot in &mut pending.slots {
                    slot.team = Some(-1);
                }
                fresh.slots = pending.slots.clone();
            }
            6 => {
                pending.slots[1].team = Some(2);
                fresh.slots = pending.slots.clone();
            }
            7 => {
                pending.slots[0].team = Some(64);
                fresh.slots = pending.slots.clone();
            }
            _ => {
                snapshot(&mut pending)
                    .slots
                    .iter_mut()
                    .find(|p| p.slot == 3)
                    .unwrap()
                    .team = Some(-2)
            }
        }
        assert!(candidate(&pending, &fresh).is_none(), "side case: {case}");
    }
    let (mut pending, fresh) = one_v_one();
    for slot in &mut snapshot(&mut pending).slots {
        slot.team = Some(1);
    }
    observation(&mut pending).team = Some(1);
    assert!(candidate(&pending, &fresh).is_none());
}

#[test]
fn request_and_evidence_ids_and_all_json_integer_bounds_are_checked() {
    let (pending, fresh) = fixture();
    for request_id in [
        "".into(),
        "x".repeat(81),
        "contains.dot".into(),
        "with space".into(),
        "árvíz".into(),
    ] {
        assert!(build_at(&pending, &fresh, CLIENT, 11, request_id, NOW).is_none());
    }
    assert!(build_at(&pending, &fresh, CLIENT, JS_LIMIT - 1, "x".repeat(80), NOW).is_some());
    assert!(build_at(&pending, &fresh, CLIENT, JS_LIMIT, "request-a".into(), NOW).is_none());
    for case in 0..11 {
        let (mut pending, mut fresh) = fixture();
        match case {
            0 => fresh.session_version = JS_LIMIT,
            1 => {
                pending.attempt_revision = JS_LIMIT;
                fresh.revision = Some(JS_LIMIT);
            }
            2 => {
                pending.settings_revision = JS_LIMIT;
                fresh.settings_revision = Some(JS_LIMIT);
            }
            3 => pending.record.seq = JS_LIMIT,
            4 => pending.record.seq = 0,
            5 => {
                pending.record.observed_at_ms = JS_LIMIT;
                pending.received_at_ms = JS_LIMIT;
            }
            6 => pending.record.stream = "x".repeat(81),
            7 => pending.record.stream = "unsafe.stream".into(),
            8 => {
                pending.slots[0].player_id = "x".repeat(129);
                fresh.slots = pending.slots.clone();
            }
            9 => {
                pending.slots[0].slot = 62;
                fresh.slots = pending.slots.clone();
            }
            _ => {
                pending.slots[0].player_id = "unsafe.player".into();
                fresh.slots = pending.slots.clone();
            }
        }
        assert!(
            candidate(&pending, &fresh).is_none(),
            "JSON bounds case: {case}"
        );
    }
}

#[test]
fn only_complete_two_to_twelve_player_rosters_are_eligible() {
    for count in [1, 2, 12, 13] {
        let (mut pending, mut fresh) = fixture();
        fresh.slots = (0..count)
            .map(|slot| CaptureSlot {
                slot,
                player_id: if slot == 0 {
                    "player-a".into()
                } else {
                    format!("player-{slot}")
                },
                team: Some(if slot % 2 == 0 { 9 } else { 4 }),
                leader: None,
            })
            .collect();
        pending.slots = fresh.slots.clone();
        snapshot(&mut pending).slots = fresh
            .slots
            .iter()
            .map(|p| {
                native_slot(
                    p.slot,
                    Some(if p.team == Some(9) { 27 } else { 5 }),
                    Some(true),
                )
            })
            .collect();
        assert_eq!(
            candidate(&pending, &fresh).is_some(),
            (2..=12).contains(&count),
            "count: {count}"
        );
    }
}

#[test]
fn identity_hints_and_native_vector_order_never_replace_the_approved_slot_map() {
    let (mut pending, fresh) = fixture();
    let original = candidate(&pending, &fresh).unwrap();
    snapshot(&mut pending).slots.reverse();
    for slot in &mut snapshot(&mut pending).slots {
        slot.network_id = Some("same-untrusted-network".into());
        slot.leader = Some("LEADER_SYNTHETIC".into());
        slot.civilization = Some("CIVILIZATION_SYNTHETIC".into());
    }
    assert_eq!(candidate(&pending, &fresh).unwrap(), original);
    // A network hint naming an approved identity cannot rescue the wrong engine seat.
    observation(&mut pending).player = Some(1);
    snapshot(&mut pending)
        .slots
        .push(native_slot(1, Some(27), Some(false)));
    snapshot(&mut pending).slots.last_mut().unwrap().network_id = Some("player-a".into());
    assert!(candidate(&pending, &fresh).is_none());
}

#[test]
fn deserialization_refuses_unknown_fields_wrong_sources_unsafe_numbers_and_invalid_slots() {
    let (pending, fresh) = fixture();
    for case in 0..14 {
        let mut encoded = value(&pending, &fresh);
        match case {
            0 => encoded["placements"] = json!({"player-a":1}),
            1 => encoded["evidence"]["source"] = json!("legacy"),
            2 => encoded["evidence"]["winner"] = json!({"team":27}),
            3 => encoded["evidence"]["outcome"]["winner"]["slot"] = json!(0),
            4 => encoded["evidence"]["outcome"]["victoryType"] = json!("custom"),
            5 => encoded["expectedVersion"] = json!(JS_LIMIT),
            6 => encoded["evidence"]["sequence"] = json!(0),
            7 => encoded["evidence"]["observedAt"] = json!(JS_LIMIT),
            8 => encoded["slots"][0]["slot"] = json!(62),
            9 => encoded["slots"][0]["gameTeam"] = json!(-2),
            10 => encoded["requestId"] = json!("x".repeat(81)),
            11 => encoded["slots"][1] = encoded["slots"][0].clone(),
            12 => {
                encoded["evidence"]["outcome"] =
                    json!({"type":"concession","losingTeam":5,"winningTeam":null})
            }
            _ => {
                encoded["evidence"]["outcome"] =
                    json!({"type":"concession","losingTeam":5,"winningTeam":5})
            }
        }
        assert!(
            serde_json::from_value::<AutomaticRequest>(encoded).is_err(),
            "DTO case: {case}"
        );
    }
}
