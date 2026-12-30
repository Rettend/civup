use super::*;

pub(super) fn context() -> CaptureContext {
    serde_json::from_value(json!({"schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a",
        "sessionId":"session-a","matchId":"match-a","attemptId":"attempt-a","revision":1,"sessionVersion":9,"settingsRevision":2,
        "expiresAt":now_ms()+120000,"phase":"active","publication":"public-after-match","slots":[
            {"slot":0,"playerId":"player-a","team":0},{"slot":1,"playerId":"player-b","team":1}],
        "settings":{"schemaVersion":1,"revision":2,"ruleset":"standard","values":{"speed":"online","startingEra":"ancient","cityStateCount":3,"barbarians":false,"hutFrequencyMultiplier":0,"mapSize":"duel"}}})).unwrap()
}
fn snapshot() -> Value {
    json!({"host":true,"editable":true,"in_session":true,"local_player":0,"host_player":0,"turn":100,"paused":false,
    "truncated":false,"settings":[{"parameter":"GameSpeeds","value":"GAMESPEED_ONLINE"},{"parameter":"SECRET_GAME_METRIC","value":999}],
    "slots":[{"slot":0,"network_id":"synthetic-network-a","team":0,"human":true},{"slot":1,"network_id":"synthetic-network-b","team":1,"human":true}],
    "definitions":[{"parameter":"GameSpeeds","available":true,"writable":true,"domain":"speed","values":["GAMESPEED_ONLINE"],"truncated":false},
        {"parameter":"CityStateCount","available":true,"writable":true,"minimum":0,"maximum":64,"values":[],"truncated":false},
        {"parameter":"NoBarbarians","available":true,"writable":true,"values":[true,false],"truncated":false}]})
}
pub(super) fn status() -> BridgeStatus {
    serde_json::from_value(json!({"protocol":1,"kind":"status","stream":"42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","pid":42,"nonce":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "dll_version":"synthetic-1","backend":"dx11","active":true,"worker":"active","observed_at_ms":now_ms(),"context":2,"phase":"lobby","revision":4,
    "last_command_seq":0,"snapshot_at_ms":now_ms(),"snapshot":snapshot(),"hooks":{"lobby_compiled":true,"game_compiled":true,"mph_compiled":true},"issued":0,"dropped":0,"rejected":0,"write_errors":0,
    "capabilities":{"snapshot":"supported","apply_parameters":["GameSpeeds","CityStateCount","NoBarbarians"],"slot_writes":"local","join_code":"unsupported","mph_concede":"supported","victory":"supported","transport":"files","runtime_validated":false}})).unwrap()
}
pub(super) fn outcome() -> PendingOutcome {
    let now = now_ms();
    let record=serde_json::from_value(json!({"protocol":1,"stream":"42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","seq":3,"observed_at_ms":now,"context":2,"phase":"game","revision":4,
        "association":{"client":"companion-synthetic","session":"session-a","attempt":"attempt-a","context":2},"kind":"observation",
        "observation":{"context":2,"event":"victory","snapshot":snapshot(),"team":0}})).unwrap();
    PendingOutcome {
        key: "event-a".into(),
        account_id: "account-a".into(),
        attempt_id: "attempt-a".into(),
        attempt_revision: 1,
        slots: context().slots,
        settings_revision: 2,
        received_at_ms: now,
        record,
    }
}
#[cfg(windows)]
#[test]
fn only_a_lobby_or_leaving_keeps_the_pace_window_closed() {
    use crate::companion::live_pace::Reported;
    let temp = tempfile::tempdir().unwrap();
    let mut game = super::fixture(temp.path());
    let out = |game: &Game| game.reported() == Some(Reported::Out);
    for phase in [Phase::Lobby, Phase::Left] {
        game.status.as_mut().unwrap().phase = phase;
        assert!(out(&game));
    }
    // A connection that has gone quiet says nothing about its last lobby.
    game.status.as_mut().unwrap().observed_at_ms = now_ms() - 20_000;
    assert!(game.reported().is_none());
    for phase in [Phase::Unknown, Phase::Unavailable] {
        game.status = Some(status());
        game.status.as_mut().unwrap().phase = phase;
        assert!(game.reported().is_none());
    }
    // A report with a phase name the app doesn't know can't be read, so there is none.
    let mut unfamiliar = serde_json::to_value(status()).unwrap();
    unfamiliar["phase"] = json!("main_menu");
    game.status = serde_json::from_value(unfamiliar).ok();
    assert!(game.reported().is_none());
    // No connection at all, as with a mod that has none.
    game.status = None;
    assert!(game.reported().is_none());
}
#[test]
fn complete_two_team_outcomes_never_invent_ffa_or_none_team_placements() {
    let mut pending = outcome();
    let canonical = context();
    assert_eq!(
        placements(&pending, &canonical).unwrap(),
        vec![("player-a".into(), 1), ("player-b".into(), 2)]
    );
    let mut ffa = canonical.clone();
    ffa.slots.push(super::super::model::CaptureSlot {
        slot: 2,
        player_id: "player-c".into(),
        team: Some(2),
        leader: None,
    });
    assert!(placements(&pending, &ffa).is_none());
    let mut none = canonical.clone();
    none.slots[0].team = Some(-1);
    none.slots[1].team = Some(-1);
    assert!(placements(&pending, &none).is_none());
    let BridgeEvent::Observation { observation } = &mut pending.record.event else {
        panic!()
    };
    observation.event = LifecycleEvent::MphConcede;
    observation.winning_team = Some(0);
    observation.losing_team = Some(1);
    assert!(placements(&pending, &canonical).is_some());
    let BridgeEvent::Observation { observation } = &mut pending.record.event else {
        panic!()
    };
    observation.winning_team = None;
    assert!(placements(&pending, &canonical).is_none());
}
#[test]
fn stale_changed_and_incomplete_outcomes_cannot_override_canonical_state() {
    let pending = outcome();
    let canonical = context();
    let mut changed = canonical.clone();
    changed.phase = Some("reported".into());
    assert!(placements(&pending, &changed).is_none());
    changed = canonical.clone();
    changed.attempt_id = Some("attempt-b".into());
    assert!(placements(&pending, &changed).is_none());
    changed = canonical.clone();
    changed.account_id = Some("account-b".into());
    assert!(placements(&pending, &changed).is_none());
    changed = canonical.clone();
    changed.slots[1].player_id = "player-c".into();
    assert!(placements(&pending, &changed).is_none());
    changed = canonical.clone();
    changed.slots[1].player_id = "player-a".into();
    assert!(placements(&pending, &changed).is_none());
    let mut stale = pending.clone();
    stale.received_at_ms = stale.record.observed_at_ms + 15001;
    assert!(placements(&stale, &canonical).is_none());
    let mut missing = pending;
    let BridgeEvent::Observation { observation } = &mut missing.record.event else {
        panic!()
    };
    observation.snapshot.as_mut().unwrap().slots.pop();
    assert!(placements(&missing, &canonical).is_none());
}
pub(super) fn lobby_status(host: bool) -> BridgeStatus {
    let mut status = status();
    status.capabilities.snapshot = "draft_v1".into();
    status.capabilities.own_slot = true;
    status.capabilities.slot_patch=Some(serde_json::from_value(json!({"team":"optional_minus_one_to_63","leader":"optional_engine_id","omitted":"unchanged"})).unwrap());
    let snapshot = status.snapshot.as_mut().unwrap();
    snapshot.host = host;
    snapshot.editable = host;
    snapshot.local_player = Some(2);
    snapshot.transport = Some(1);
    snapshot.slots=serde_json::from_value(json!([
        {"slot":0,"network_id":"76561190000000002","human":true,"connected":true,"status":3,"ready":false,"team":-1},
        {"slot":1,"network_id":null,"human":false,"connected":false,"status":1,"ready":false,"team":-1},
        {"slot":2,"network_id":"76561190000000001","human":true,"connected":true,"status":3,"ready":false,"team":-1},
        {"slot":3,"network_id":"76561190000000003","human":true,"connected":true,"status":3,"ready":false,"leader":"LEADER_SPECTATOR"},
        {"slot":4,"human":false,"status":2,"ready":false}
    ])).unwrap();
    status
}
pub(super) fn lobby_recipe() -> lobby::Recipe {
    serde_json::from_value(json!({"accountId":"account-a","sessionId":"session-a","playerId":"player-a","sessionVersion":1,"expiresAt":now_ms()+120000,"host":true,"ranked":false,"importId":"lobby-test","matchId":"match-a","settings":[],"seats":[
        {"playerId":"player-a","steamHash":hash(b"session-a:76561190000000001"),"leaderType":"LEADER_TRAJAN","lobbySlot":0,"draftSeat":0,"team":0},
        {"playerId":"player-b","steamHash":hash(b"session-a:76561190000000002"),"leaderType":"LEADER_GILGAMESH","lobbySlot":1,"draftSeat":2,"team":0},
        {"playerId":"player-c","leaderType":"LEADER_TRAJAN","lobbySlot":2,"draftSeat":1,"team":1}
    ]})).unwrap()
}
#[test]
fn lobby_host_matches_by_identity_and_only_patches_local_and_explicit_ai() {
    let mut status = lobby_status(true);
    let slots = &mut status.snapshot.as_mut().unwrap().slots;
    slots[0].leader = Some("LEADER_TRAJAN".into());
    let s = status.snapshot.as_ref().unwrap();
    let recipe = lobby_recipe();
    let initial = lobby::plan(
        &recipe,
        &status,
        s,
        &Default::default(),
        &Default::default(),
    );
    assert_eq!(initial.seats[0]["slot"], 2);
    assert_eq!(initial.seats[1]["slot"], 0);
    assert_eq!(initial.seats[1]["status"], "waiting");
    assert_eq!(initial.seats[1]["actual"], "LEADER_TRAJAN");
    assert_eq!(initial.seats[2]["slot"], 1);
    assert_eq!(initial.slots.len(), 2);
    assert!(!initial.seats[0].to_string().contains("7656119"));
    let BridgeRequest::Apply(a) = initial.request(&status).unwrap() else {
        panic!()
    };
    assert_eq!(a.slots.iter().map(|p| p.slot).collect::<Vec<_>>(), [2, 1]);
    assert_eq!(a.slots[0].team, Some(0));
    assert_eq!(a.slots[1].team, Some(1));
    assert_eq!(a.slots[0].network_id, s.slots[2].network_id);
    assert_eq!(a.slots[1].network_id, None);
}
#[test]
fn lobby_guest_only_sends_own_seat_and_does_not_guess_ambiguous_or_non_steam_ids() {
    let status = lobby_status(false);
    let mut s = status.snapshot.clone().unwrap();
    let recipe = lobby_recipe();
    let preview = lobby::plan(
        &recipe,
        &status,
        &s,
        &Default::default(),
        &Default::default(),
    );
    let BridgeRequest::OwnSlot(a) = preview.request(&status).unwrap() else {
        panic!()
    };
    assert!(a.settings.is_empty());
    assert_eq!(a.slots.len(), 1);
    assert_eq!(a.slots[0].slot, 2);
    assert_eq!(a.slots[0].leader.as_deref(), Some("LEADER_TRAJAN"));
    s.transport = Some(0);
    assert_eq!(
        lobby::plan(
            &recipe,
            &status,
            &s,
            &Default::default(),
            &Default::default()
        )
        .slots
        .len(),
        1
    );
    s.transport = Some(1);
    s.slots[0].network_id = s.slots[2].network_id.clone();
    assert!(lobby::plan(
        &recipe,
        &status,
        &s,
        &Default::default(),
        &Default::default()
    )
    .slots
    .is_empty());
}
#[cfg(windows)]
#[test]
fn webview_projection_omits_journal_payloads_network_ids_and_in_game_settings() {
    let temp = tempfile::tempdir().unwrap();
    let executable = temp.path().join("CivilizationVI.exe");
    std::fs::write(&executable, b"synthetic").unwrap();
    let mut game = Game::open(
        executable,
        "companion-synthetic",
        Some("account-a"),
        temp.path().join("state"),
    )
    .unwrap();
    let mut observed = status();
    observed.phase = Phase::Game;
    game.status = Some(observed);
    game.history.last_command = Some(
        json!({"code":"applied","differences":["speed","raw-secret-field"],"rawJournalPayload":"must-not-reach-webview"}),
    );
    let view = game.state(Some(&context()));
    let text = view.to_string();
    assert_eq!(view["observedSettings"], json!([]));
    for private in [
        "rawJournalPayload",
        "must-not-reach-webview",
        "synthetic-network-a",
        "SECRET_GAME_METRIC",
        "raw-secret-field",
    ] {
        assert!(!text.contains(private));
    }
}

// Seed only the transport's durable fixtures. All recovery/ACK/forget calls below
// go through the real public native API; no game or producer process is started.
fn database(game: &Game) -> rusqlite::Connection {
    rusqlite::Connection::open(game.history_file.parent().unwrap().join("bridge.sqlite3")).unwrap()
}
#[test]
fn fresh_selected_lobby_hints_need_no_association_and_exclude_private_slot_identity() {
    let temp = tempfile::tempdir().unwrap();
    let mut game = fixture(temp.path());
    let state = game.state(None);
    assert_eq!(state["observedSlots"].as_array().unwrap().len(), 2);
    assert!(!state.to_string().contains("synthetic-network"));
    assert!(!state["bound"].as_bool().unwrap());
    game.status.as_mut().unwrap().observed_at_ms = now_ms() - 15_001;
    assert_eq!(game.state(None)["observedSlots"], json!([]));
    game.status = Some(status());
    game.status.as_mut().unwrap().snapshot_at_ms = now_ms() - 15_001;
    assert_eq!(game.state(None)["observedSlots"], json!([]));
}
pub(super) fn seed_stream(game: &Game, stream: &str, pid: u32) {
    database(game)
        .execute(
            "INSERT OR IGNORE INTO streams(stream,process) VALUES(?,?)",
            rusqlite::params![
                stream,
                json!({"pid":pid,"created_100ns":1,"executable":"synthetic.exe"}).to_string()
            ],
        )
        .unwrap();
}
fn seed_observation(game: &Game, mut pending: PendingOutcome, seq: u64) {
    pending.record.seq = seq;
    pending.record.association.as_mut().unwrap().client = game.client_id.clone();
    database(game)
        .execute(
            "INSERT INTO inbox(stream,seq,sha256,json) VALUES(?,?,?,?)",
            rusqlite::params![
                pending.record.stream,
                i64::try_from(seq).unwrap(),
                "synthetic-receipt",
                serde_json::to_string(&pending.record).unwrap()
            ],
        )
        .unwrap();
}
#[test]
fn recovers_more_than_64_outcomes_and_unassociated_evidence_without_a_selected_game() {
    let temp = tempfile::tempdir().unwrap();
    let mut game = fixture(temp.path());
    let canonical = context();
    let stream = outcome().record.stream;
    seed_stream(&game, &stream, u32::MAX);
    for seq in 1..=65 {
        seed_observation(&game, outcome(), seq);
    }
    // Missing association is archived as read-only evidence, not rebound later.
    let mut raw = outcome().record;
    raw.seq = 66;
    raw.association = None;
    database(&game)
        .execute(
            "INSERT INTO inbox(stream,seq,sha256,json) VALUES(?,?,?,?)",
            rusqlite::params![
                raw.stream,
                i64::try_from(raw.seq).unwrap(),
                "unmatched",
                serde_json::to_string(&raw).unwrap()
            ],
        )
        .unwrap();
    assert!(game.tick(Some(&canonical)));
    game.tick(Some(&canonical));
    game.tick(Some(&canonical));
    assert!(game
        .client
        .observations(64)
        .unwrap()
        .observations
        .is_empty());
    let items = game.evidence.list().unwrap();
    assert_eq!(items.iter().map(|m| m.typed_outcomes).sum::<usize>(), 65);
    assert_eq!(game.outcomes.len(), 64);
    assert_eq!(game.evidence.list().unwrap()[0].observations, 66);
    assert_eq!(game.evidence.list().unwrap()[0].typed_outcomes, 65);
    assert!(game
        .client
        .observations(64)
        .unwrap()
        .observations
        .is_empty());
}
#[test]
fn failed_preservation_keeps_native_inbox_and_full_completed_command_for_retry() {
    let temp = tempfile::tempdir().unwrap();
    let mut game = fixture(temp.path());
    let stream = outcome().record.stream;
    seed_stream(&game, &stream, u32::MAX);
    seed_observation(&game, outcome(), 1);
    database(&game).execute("INSERT INTO commands(stream,seq,scope,bytes,sha256,context,expires,outcome) VALUES(?,1,'synthetic',x'00',?,2,1,?)",rusqlite::params![stream,"a".repeat(64),serde_json::to_string(&CommandOutcome::ProcessEndedUnconfirmed).unwrap()]).unwrap();
    let directory = game.history_file.parent().unwrap().join("evidence");
    let saved = directory.with_file_name("held-evidence");
    std::fs::rename(&directory, &saved).unwrap();
    std::fs::write(&directory, b"blocked").unwrap();
    assert!(game.drain_evidence(Some(&context())).is_err());
    assert_eq!(game.client.observations(64).unwrap().observations.len(), 1);
    assert_eq!(game.client.completed_commands(64).unwrap().len(), 1);
    std::fs::remove_file(&directory).unwrap();
    std::fs::rename(saved, directory).unwrap();
    game.drain_evidence(Some(&context())).unwrap();
    assert!(game
        .client
        .observations(64)
        .unwrap()
        .observations
        .is_empty());
    assert!(game.client.completed_commands(64).unwrap().is_empty());
    assert_eq!(game.evidence.list().unwrap()[0].commands, 1);
}
#[test]
fn bounded_cleanup_frees_ended_drained_streams_but_not_live_or_pending_history() {
    let temp = tempfile::tempdir().unwrap();
    let mut game = fixture(temp.path());
    for i in 1..=64 {
        seed_stream(&game, &format!("{}-{:032x}", u32::MAX, i), u32::MAX);
    }
    for _ in 0..65 {
        game.cleanup_stream().unwrap();
    }
    assert!(game.client.retained_streams("", 64).unwrap().is_empty());
    assert_eq!(
        game.evidence
            .list()
            .unwrap()
            .iter()
            .filter(|m| m.state == super::super::evidence::EvidenceState::Ended)
            .count(),
        64
    );
    let stream = format!("{}-{:032x}", std::process::id(), 65);
    seed_stream(&game, &stream, std::process::id());
    let row = game.client.retained_streams("", 64).unwrap().remove(0);
    game.evidence
        .preserve_stream(&row, &game.client.quality(&stream).unwrap())
        .unwrap();
    for _ in 0..2 {
        game.cleanup_stream().unwrap();
    }
    assert_eq!(game.client.retained_streams("", 64).unwrap().len(), 1);
    let id = game
        .evidence
        .list()
        .unwrap()
        .into_iter()
        .find(|m| m.state != super::super::evidence::EvidenceState::Ended)
        .unwrap()
        .id;
    assert_eq!(game.remove_history(&id).unwrap_err().code, "evidence_busy");
    // Archive state never serves as permission to forget an inbox-bearing stream.
    let ended = format!("{}-{:032x}", u32::MAX, 66);
    seed_stream(&game, &ended, u32::MAX);
    let mut raw = outcome();
    raw.record.stream = ended.clone();
    seed_observation(&game, raw, 1);
    for _ in 0..3 {
        game.cleanup_stream().unwrap();
    }
    assert_eq!(game.client.retained_streams("", 64).unwrap().len(), 2);
}

#[test]
fn repeated_live_and_legacy_absent_cleanup_uses_no_archive_payload_after_validation() {
    for absent in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let mut game = fixture(temp.path());
        let stream = format!("{}-{:032x}", std::process::id(), 100);
        seed_stream(&game, &stream, std::process::id());
        for seq in 1..=4 {
            let mut raw = outcome().record;
            raw.stream = stream.clone();
            raw.seq = seq;
            if let BridgeEvent::Observation { observation } = &mut raw.event {
                observation.victory_type = Some("synthetic".repeat(4096));
            }
            game.evidence
                .preserve_observation(&raw, &None, now_ms())
                .unwrap();
        }
        let row = game.client.retained_streams("", 64).unwrap().remove(0);
        let quality = game.client.quality(&stream).unwrap();
        let id = game.evidence.preserve_stream(&row, &quality).unwrap();
        if absent {
            game.evidence.mark_forget_pending(&id).unwrap();
            database(&game)
                .execute("DELETE FROM streams WHERE stream=?", [&stream])
                .unwrap();
        }
        let path = game
            .history_file
            .parent()
            .unwrap()
            .join("evidence")
            .join(format!("{id}.json"));
        let original = std::fs::read(&path).unwrap();
        assert!(original.len() > 64 * 1024);
        let held = temp.path().join("held-payload.json");
        std::fs::rename(&path, &held).unwrap();
        // Any source open/read/hash or archive replacement now fails. Exercise
        // actual Game steps and the unchanged-metadata/cache lookup paths.
        for _ in 0..16 {
            game.step(None).unwrap();
            assert_eq!(game.evidence.stream(&id).unwrap(), stream);
            if !absent {
                assert_eq!(game.evidence.preserve_stream(&row, &quality).unwrap(), id);
            }
        }
        assert!(!path.exists());
        std::fs::rename(held, &path).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), original);
        let state = game.evidence.list().unwrap()[0].state;
        assert_eq!(
            state,
            if absent {
                super::super::evidence::EvidenceState::ForgetPending
            } else {
                super::super::evidence::EvidenceState::Retained
            }
        );
    }
}

#[test]
fn full_archive_recovers_by_explicit_local_discard_without_acknowledging_or_forgetting_pending_native_data(
) {
    let temp = tempfile::tempdir().unwrap();
    let mut game = fixture(temp.path());
    let stream = outcome().record.stream;
    let other = format!("{}-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", u32::MAX);
    seed_stream(&game, &stream, u32::MAX);
    seed_stream(&game, &other, u32::MAX);
    let row = game
        .client
        .retained_streams("", 64)
        .unwrap()
        .into_iter()
        .find(|r| r.stream == other)
        .unwrap();
    game.evidence
        .preserve_stream(&row, &game.client.quality(&other).unwrap())
        .unwrap();
    game.evidence.set_test_quota(6);
    for seq in 1..=5 {
        seed_observation(&game, outcome(), seq);
    }
    for _ in 0..2 {
        assert_eq!(
            game.step(Some(&context())).unwrap_err().code,
            "storage_full"
        );
    }
    let pending = game.client.observations(64).unwrap();
    assert_eq!(pending.observations.len(), 1);
    assert_eq!(pending.observations[0].record().seq, 5);
    assert!(game
        .client
        .retained_streams("", 64)
        .unwrap()
        .iter()
        .all(|r| r.stream != other));
    assert!(game
        .evidence
        .list()
        .unwrap()
        .iter()
        .any(|m| m.state == super::super::evidence::EvidenceState::Ended));
    let id = game
        .evidence
        .list()
        .unwrap()
        .into_iter()
        .find(|m| m.observations == 4)
        .unwrap()
        .id;
    let destination = temp.path().join("before-discard.json");
    game.export_history(&id)
        .unwrap()
        .copy_to(&destination, || false)
        .unwrap();
    assert!(std::fs::metadata(destination).unwrap().len() > 0);
    assert_eq!(game.outcomes.len(), 4);
    assert_eq!(game.remove_history(&id).unwrap_err().code, "evidence_busy");
    game.discard_history(&id).unwrap();
    assert!(game.outcomes.is_empty());
    assert!(game
        .report_plan("player-a", Some(&context()))
        .unwrap()
        .is_none());
    let marker = game
        .evidence
        .list()
        .unwrap()
        .into_iter()
        .find(|m| m.id == id)
        .unwrap();
    assert_eq!(
        marker.state,
        super::super::evidence::EvidenceState::Retained
    );
    assert_eq!((marker.observations, marker.commands), (0, 0));
    assert_eq!(game.client.observations(64).unwrap().observations.len(), 1);
    assert!(matches!(
        game.client.forget_ended_stream(&stream),
        Err(bridge::BridgeError::RecordsPending)
    ));
    game.step(Some(&context())).unwrap();
    assert!(game
        .client
        .observations(64)
        .unwrap()
        .observations
        .is_empty());
    let saved = game.evidence.outcomes(&id).unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].record.seq, 5);
}

#[test]
fn explicit_retained_archive_discard_cannot_remove_global_pending_reports_or_unknown_orphan_pins() {
    let temp = tempfile::tempdir().unwrap();
    let mut game = fixture(temp.path());
    let context = context();
    let mut pending = outcome();
    pending.record.association.as_mut().unwrap().client = game.client_id.clone();
    if let BridgeEvent::Observation { observation } = &mut pending.record.event {
        observation.victory_type = Some("VICTORY_TECHNOLOGY".into());
    }
    game.evidence
        .preserve_observation(
            &pending.record,
            &Some(pending.clone()),
            pending.received_at_ms,
        )
        .unwrap();
    let receipt = prepare_automatic(&mut game, &context);
    game.evidence
        .set_report_pin(&receipt.evidence_id, false)
        .unwrap();
    assert!(game.discard_history(&receipt.evidence_id).is_err());
    assert_eq!(
        game.evidence.outcomes(&receipt.evidence_id).unwrap().len(),
        1
    );
    let orphan_temp = tempfile::tempdir().unwrap();
    let mut orphan = fixture(orphan_temp.path());
    orphan
        .evidence
        .preserve_observation(
            &pending.record,
            &Some(pending.clone()),
            pending.received_at_ms,
        )
        .unwrap();
    let id = orphan.evidence.list().unwrap()[0].id.clone();
    orphan.evidence.set_report_pin(&id, true).unwrap();
    assert!(orphan.discard_history(&id).is_err());
    assert_eq!(orphan.evidence.outcomes(&id).unwrap().len(), 1);
}

#[cfg(windows)]
#[test]
fn fresh_commands_use_the_original_selection_at_the_actual_native_submit_boundary() {
    use std::os::windows::process::CommandExt;
    // A process-isolated Rust test harness, not the desktop application or game.
    // The native verifier checks this real test process and a private bridge root.
    let temp = tempfile::Builder::new()
        .prefix("command-context-")
        .tempdir()
        .unwrap();
    let executable = temp.path().join("CivilizationVI.exe");
    std::fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
    let output = std::process::Command::new(executable)
        .args([
            "--ignored",
            "--exact",
            "companion::game::tests::selected_command_context_child",
            "--nocapture",
        ])
        .env("CIVUP_COMMAND_CONTEXT_TEST", temp.path())
        .env("LOCALAPPDATA", temp.path().join("local-data"))
        .creation_flags(0x0800_0000)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        std::fs::read(temp.path().join("verified-cases")).unwrap(),
        b"3"
    );
}

#[cfg(windows)]
#[test]
#[ignore = "invoked only by the process-isolated native submit boundary test"]
fn selected_command_context_child() {
    let root = std::path::PathBuf::from(
        std::env::var_os("CIVUP_COMMAND_CONTEXT_TEST").expect("private test root"),
    );
    assert!(root.is_dir());
    for (index, action) in [Action::Pair, Action::BindAttempt, Action::Unpair]
        .into_iter()
        .enumerate()
    {
        let nonce = format!("{:032x}", index + 1);
        let stream = format!("{}-{nonce}", std::process::id());
        let source = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap())
            .join("Civ6RolloverProxy/bridge/v1")
            .join(&stream);
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("events.jsonl"), b"").unwrap();
        let mut value = serde_json::to_value(status()).unwrap();
        value["stream"] = json!(stream);
        value["pid"] = json!(std::process::id());
        value["nonce"] = json!(nonce);
        value["executable"] = json!("CivilizationVI.exe");
        value["context"] = json!(1);
        value["observed_at_ms"] = json!(now_ms());
        value["snapshot_at_ms"] = json!(now_ms());
        let write_status = |value: &Value| {
            std::fs::write(
                source.join("status.json"),
                serde_json::to_vec(value).unwrap(),
            )
            .unwrap()
        };
        write_status(&value);
        let mut game = Game::open(
            std::env::current_exe().unwrap(),
            "companion-synthetic",
            Some("account-a"),
            root.join(format!("state-{index}")).join("game-bridge"),
        )
        .unwrap();
        let context = context();
        game.seek();
        game.step(None).unwrap();
        let candidate = game
            .candidates
            .iter()
            .position(|c| c.stream() == stream)
            .expect("verified test process");
        // Earlier cases left their connections running, so the last ones need a choice.
        assert_eq!(game.selection().is_some(), game.candidates.len() == 1);
        game.action(
            Action::Select {
                index: candidate,
                generation: game.generation,
            },
            None,
            None,
        )
        .unwrap();
        let clicked = game.selection().unwrap();
        if !matches!(action, Action::Pair) {
            game.action(Action::Pair, Some(&context), Some(&clicked))
                .unwrap();
            let ticket = game.client.pending_command().unwrap().unwrap().ticket;
            let pairing = json!({"client":game.client_id,"session":"session-a","attempt":"attempt-a","context":1});
            value["pairing"] = pairing.clone();
            value["last_command_seq"] = json!(ticket.sequence());
            value["last_response"] = json!({"kind":"response","command_seq":ticket.sequence(),"code":"paired","result":null,"context":1,"phase":"lobby","revision":4,"association":pairing});
            write_status(&value);
            std::fs::remove_file(source.join("command.json")).unwrap();
            game.step(Some(&context)).unwrap();
            assert!(game.client.pending_command().unwrap().is_none());
        }
        let history = std::fs::read(&game.history_file).ok();
        let before = database(&game)
            .prepare("SELECT key,value FROM meta ORDER BY key")
            .unwrap()
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .unwrap()
            .collect::<std::result::Result<Vec<_>, _>>()
            .unwrap();
        // Producer context changes after the clicked/HTTP scope was captured;
        // its old pairing remains, exactly as on an actual context transition.
        value["context"] = json!(2);
        value["observed_at_ms"] = json!(now_ms());
        value["snapshot_at_ms"] = json!(now_ms());
        write_status(&value);
        let error = game
            .action(action, Some(&context), Some(&clicked))
            .unwrap_err();
        assert_eq!(error.code, "association_changed");
        assert!(game.client.pending_command().unwrap().is_none());
        assert!(!source.join("command.json").exists());
        assert_eq!(std::fs::read(&game.history_file).ok(), history);
        let after = database(&game)
            .prepare("SELECT key,value FROM meta ORDER BY key")
            .unwrap()
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .unwrap()
            .collect::<std::result::Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(before, after);
        let fresh = super::super::intent::BridgeSelection {
            context: 2,
            ..clicked
        };
        game.validate_selection(&fresh).unwrap();
        let action = match index {
            0 => Action::Pair,
            1 => Action::BindAttempt,
            _ => Action::Unpair,
        };
        game.action(action, Some(&context), Some(&fresh)).unwrap();
        let original = std::fs::read(source.join("command.json")).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&original).unwrap()["context"],
            2
        );
        assert!(game.client.pending_command().unwrap().is_some());
        std::fs::remove_file(source.join("command.json")).unwrap();
        value["context"] = json!(3);
        value["observed_at_ms"] = json!(now_ms());
        value["snapshot_at_ms"] = json!(now_ms());
        write_status(&value);
        game.action(Action::Retry, Some(&context), None).unwrap();
        assert_eq!(
            std::fs::read(source.join("command.json")).unwrap(),
            original
        );
    }
    std::fs::write(root.join("verified-cases"), b"3").unwrap();
}

#[cfg(windows)]
#[test]
fn the_running_game_connects_and_links_its_lobby_without_a_click() {
    use std::os::windows::process::CommandExt;
    let temp = tempfile::tempdir().unwrap();
    let executable = temp.path().join("CivilizationVI.exe");
    std::fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
    let output = std::process::Command::new(executable)
        .args([
            "--ignored",
            "--exact",
            "companion::game::tests::automatic_connection_child",
            "--nocapture",
        ])
        .env("CIVUP_AUTOMATIC_TEST", temp.path())
        .env("LOCALAPPDATA", temp.path().join("local-data"))
        .creation_flags(0x0800_0000)
        .output()
        .unwrap();
    assert!(
        output.status.success() && temp.path().join("finished").exists(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
#[cfg(windows)]
#[test]
#[ignore = "stands in for another running game"]
fn second_game_child() {
    if std::env::var_os("CIVUP_AUTOMATIC_TEST").is_some() {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
}
#[cfg(windows)]
#[test]
#[ignore = "invoked only by the process-isolated automatic connection test"]
fn automatic_connection_child() {
    use std::os::windows::process::CommandExt;
    let root = std::path::PathBuf::from(
        std::env::var_os("CIVUP_AUTOMATIC_TEST").expect("private test root"),
    );
    let bridge = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap())
        .join("Civ6RolloverProxy/bridge/v1");
    let mut game = Game::open(
        std::env::current_exe().unwrap(),
        "companion-synthetic",
        Some("account-a"),
        root.join("state").join("game-bridge"),
    )
    .unwrap();
    let seek = |game: &mut Game| {
        game.seek();
        while game.search.is_some() {
            game.step(None).unwrap();
        }
        game.step(None).unwrap();
    };
    let publish = |pid: u32, nonce: u32, change: &dyn Fn(&mut Value)| {
        let nonce = format!("{nonce:032x}");
        let stream = format!("{pid}-{nonce}");
        let source = bridge.join(&stream);
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("events.jsonl"), b"").unwrap();
        let mut value = serde_json::to_value(lobby_status(true)).unwrap();
        value["stream"] = json!(stream);
        value["pid"] = json!(pid);
        value["nonce"] = json!(nonce);
        value["executable"] = json!("CivilizationVI.exe");
        value["context"] = json!(1);
        value["observed_at_ms"] = json!(now_ms());
        value["snapshot_at_ms"] = json!(now_ms());
        change(&mut value);
        std::fs::write(
            source.join("status.json"),
            serde_json::to_vec(&value).unwrap(),
        )
        .unwrap();
        source
    };

    // Nothing has run yet, which is no error.
    seek(&mut game);
    assert!(game.selection().is_none() && game.error.is_none() && !game.lost);

    // Another game is found, then closes, and the next one takes over.
    let start = || {
        std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "companion::game::tests::second_game_child",
            ])
            .stdout(std::process::Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap()
    };
    let mut first = start();
    std::thread::sleep(std::time::Duration::from_millis(50));
    let source = publish(first.id(), 1, &|_| {});
    seek(&mut game);
    assert!(game
        .selection()
        .is_some_and(|s| source.ends_with(&s.stream)));
    first.kill().unwrap();
    first.wait().unwrap();
    game.step(None).unwrap();
    assert!(game.selection().is_none());

    let own = std::process::id();
    publish(own, 2, &|s| s["worker"] = json!("stopped"));
    seek(&mut game);
    assert!(game.selection().is_none() && game.lost);
    publish(own, 2, &|s| {
        s["observed_at_ms"] = json!(now_ms() - 20_000);
        s["snapshot_at_ms"] = json!(now_ms() - 20_000);
    });
    seek(&mut game);
    assert!(game.selection().is_none() && !game.lost);
    publish(own, 2, &|s| s["active"] = json!(false));
    seek(&mut game);
    assert!(game.selection().is_none());

    // Two running games need a choice.
    let mut second = start();
    std::thread::sleep(std::time::Duration::from_millis(50));
    publish(own, 2, &|_| {});
    publish(second.id(), 3, &|_| {});
    seek(&mut game);
    assert!(game.selection().is_none());
    assert_eq!(game.candidates.len(), 2);
    let generation = game.generation;
    publish(own, 2, &|_| {});
    publish(second.id(), 3, &|_| {});
    seek(&mut game);
    assert_eq!(game.generation, generation);
    second.kill().unwrap();
    second.wait().unwrap();

    let source = publish(own, 2, &|_| {});
    seek(&mut game);
    let selected = game.selection().unwrap();
    assert!(source.ends_with(&selected.stream));

    let link = |game: &Game| {
        let status = game.status.as_ref().unwrap();
        let view = game
            .lobby_view(status, status.snapshot.as_ref().unwrap(), None)
            .unwrap();
        (
            view["link"] == json!(true),
            view["key"].as_str().unwrap().to_owned(),
        )
    };
    let run = |game: &mut Game, command| {
        game.lobby_command(game.selection().unwrap(), lobby_recipe(), command, None)
            .unwrap();
    };
    let other = |s: &mut Value| {
        s["pairing"] =
            json!({"client":"other-client","session":"session-a","attempt":"other","context":1})
    };
    let command = source.join("command.json");

    // Another program's link is left alone.
    publish(own, 2, &other);
    game.step(None).unwrap();
    run(&mut game, lobby::Command::Preview);
    let (offered, key) = link(&game);
    assert!(!offered);
    run(
        &mut game,
        lobby::Command::Pair {
            key,
            automatic: true,
        },
    );
    assert!(!command.exists());

    publish(own, 2, &|_| {});
    game.step(None).unwrap();
    let (offered, key) = link(&game);
    assert!(offered);
    run(
        &mut game,
        lobby::Command::Pair {
            key,
            automatic: true,
        },
    );
    let sent: Value = serde_json::from_slice(&std::fs::read(&command).unwrap()).unwrap();
    assert_eq!(sent["operation"]["kind"], "pair", "{sent}");
    assert!(!link(&game).0);
    let pairing =
        json!({"client":game.client_id,"session":"session-a","attempt":"lobby-test","context":1});
    let answer = |code: &'static str, pairing: Value, after: Value| {
        std::fs::remove_file(&command).unwrap();
        move |s: &mut Value| {
            s["last_command_seq"] = after["sequence"].clone();
            s["pairing"] = pairing.clone();
            s["last_response"] = json!({"kind":"response","command_seq":s["last_command_seq"],"code":code,"result":null,"context":1,
                "phase":"lobby","revision":4,"association":after["association"]});
        }
    };
    let sequence = game.client.pending_command().unwrap().unwrap().ticket;
    let after = json!({"sequence":sequence.sequence(),"association":pairing});
    publish(own, 2, &answer("paired", pairing.clone(), after));
    game.step(None).unwrap();
    assert!(game.client.pending_command().unwrap().is_none());
    assert!(!link(&game).0);

    // After an unlink only the player links it again.
    let key = link(&game).1;
    run(&mut game, lobby::Command::Unpair { key });
    let sequence = game.client.pending_command().unwrap().unwrap().ticket;
    let after = json!({"sequence":sequence.sequence(),"association":null});
    publish(own, 2, &answer("unpaired", Value::Null, after));
    game.step(None).unwrap();
    assert!(game.client.pending_command().unwrap().is_none());
    let (offered, key) = link(&game);
    assert!(!offered);
    run(
        &mut game,
        lobby::Command::Pair {
            key: key.clone(),
            automatic: true,
        },
    );
    assert!(!command.exists());
    run(
        &mut game,
        lobby::Command::Pair {
            key,
            automatic: false,
        },
    );
    assert!(command.exists());
    let sequence = game.client.pending_command().unwrap().unwrap().ticket;
    let after = json!({"sequence":sequence.sequence(),"association":pairing});
    let paired = answer("paired", pairing.clone(), after);
    publish(own, 2, &|s| {
        paired(s);
        s["capabilities"]["move_seat"] = json!(true);
        for slot in s["snapshot"]["slots"].as_array_mut().unwrap() {
            slot["ready"] = json!(false);
        }
    });
    game.step(None).unwrap();

    // Apply saves that the host is done, and only then does the app move its player.
    let lobby = Some(game.lobby_id(game.status.as_ref().unwrap()));
    let recipe = |applied: bool| {
        let mut recipe = lobby_recipe();
        recipe.civ = Some(lobby::Order {
            version: 1,
            applied,
            lobby: lobby.clone(),
            host_id: "player-a".into(),
        });
        recipe.seats.iter_mut().for_each(|p| p.app = true);
        recipe
    };
    let send = |game: &mut Game, applied, command| {
        game.lobby_command(game.selection().unwrap(), recipe(applied), command, None)
            .unwrap()
    };
    let named = send(&mut game, false, lobby::Command::Preview);
    assert_eq!(named.save.unwrap()["change"], "person");
    send(&mut game, false, lobby::Command::Follow);
    assert!(!command.exists());
    let revision = game.status.as_ref().unwrap().revision;
    let apply = lobby::Command::Apply {
        revision,
        key: link(&game).1,
        progress: None,
    };
    let done = send(&mut game, false, apply);
    assert_eq!(done.save, Some(json!({"change":"apply","lobby":lobby})));
    assert!(done.next.is_none() && !command.exists());
    // An Apply for an earlier lobby of this match is taken back instead of followed.
    let mut earlier = recipe(true);
    earlier.civ.as_mut().unwrap().lobby = Some("earlier".into());
    for (command, save) in [
        (
            lobby::Command::Preview,
            Some(json!({"change":"release","lobby":"earlier"})),
        ),
        (lobby::Command::Follow, None),
    ] {
        let outcome = game
            .lobby_command(game.selection().unwrap(), earlier.clone(), command, None)
            .unwrap();
        assert_eq!(outcome.save, save);
    }
    assert!(!command.exists());
    send(&mut game, true, lobby::Command::Follow);
    let sent: Value = serde_json::from_slice(&std::fs::read(&command).unwrap()).unwrap();
    assert_eq!(sent["operation"]["kind"], "move_seat", "{sent}");
    assert_eq!(
        (&sent["operation"]["slot"], &sent["operation"]["to"]),
        (&json!(2), &json!(0))
    );

    // The host clicks Apply while that move is still on its way, with the page a revision behind.
    let apply = lobby::Command::Apply {
        revision: revision - 1,
        key: link(&game).1,
        progress: None,
    };
    let waiting = send(&mut game, true, apply);
    assert!(waiting.save.is_none());
    let sequence = game.client.pending_command().unwrap().unwrap().ticket;
    std::fs::remove_file(&command).unwrap();
    publish(own, 2, &|s| {
        paired(s);
        s["last_command_seq"] = json!(sequence.sequence());
        s["last_response"] = json!({"kind":"response","command_seq":sequence.sequence(),"code":"executed","context":1,"association":pairing,
            "phase":"lobby","revision":revision + 1,"result":{"code":"applied","differences":[]}});
        s["revision"] = json!(revision + 1);
    });
    game.step(None).unwrap();
    let done = send(&mut game, true, waiting.next.unwrap());
    assert_eq!(done.save, Some(json!({"change":"apply","lobby":lobby})));
    assert!(game.hurries(), "the players are still changing seats");

    // With everyone in their seat, one command sets the map, what depends on it, and every leader and team.
    let whole = |s: &mut Value, values: Value, seats: bool| {
        paired(s);
        s["revision"] = json!(revision + 1);
        s["last_command_seq"] = json!(sequence.sequence());
        s["last_response"] = json!({"kind":"response","command_seq":sequence.sequence(),"code":"executed","context":1,"association":pairing,
            "phase":"lobby","revision":revision + 1,"result":{"code":"applied","differences":[]}});
        s["capabilities"]["whole_lobby"] = json!(true);
        s["capabilities"]["apply_parameters"] = json!(["MapSize", "CityStateCount", "BBS_RIDGES"]);
        s["snapshot"]["settings"] = values;
        s["snapshot"]["definitions"] = json!([
            {"parameter":"MapSize","available":true,"writable":true,"values":["MAPSIZE_DUEL","MAPSIZE_SMALL"],"truncated":false},
            {"parameter":"CityStateCount","available":true,"writable":true,"values":[],"truncated":false},
            {"parameter":"BBS_RIDGES","available":false,"writable":false,"values":[],"truncated":false}]);
        for (slot, team, leader) in [(2, 0, "LEADER_TRAJAN"), (1, 1, "LEADER_TRAJAN")] {
            if seats {
                s["snapshot"]["slots"][slot]["team"] = json!(team);
                s["snapshot"]["slots"][slot]["leader"] = json!(leader);
            }
        }
    };
    let agreed = json!([{"parameter":"MapSize","value":"MAPSIZE_DUEL"},{"parameter":"CityStateCount","value":3},{"parameter":"BBS_RIDGES","value":2}]);
    let recipe = || -> lobby::Recipe {
        let settings = agreed.as_array().unwrap().iter();
        let settings = settings.map(|p| json!({"field":"speed","parameter":p["parameter"],"value":p["value"],"display":1})).collect::<Vec<_>>();
        serde_json::from_value(json!({"accountId":"account-a","sessionId":"session-a","playerId":"player-a","sessionVersion":1,
            "expiresAt":now_ms()+120000,"host":true,"importId":"lobby-test","matchId":"match-a","settings":settings,
            "civLobby":{"version":2,"applied":false,"hostId":"player-a"},"seats":[
            {"playerId":"player-a","steamHash":hash(b"session-a:76561190000000001"),"leaderType":"LEADER_TRAJAN","lobbySlot":0,"draftSeat":0,"team":0},
            {"playerId":"player-b","steamHash":hash(b"session-a:76561190000000002"),"leaderType":"LEADER_GILGAMESH","lobbySlot":1,"draftSeat":2,"team":0},
            {"playerId":"player-c","leaderType":"LEADER_TRAJAN","lobbySlot":2,"draftSeat":1,"team":1}]}))
        .unwrap()
    };
    let before = json!([{"parameter":"MapSize","value":"MAPSIZE_SMALL"},{"parameter":"CityStateCount","value":9}]);
    publish(own, 2, &|s| whole(s, before.clone(), false));
    game.step(None).unwrap();
    let apply = lobby::Command::Apply {
        revision,
        key: link(&game).1,
        progress: None,
    };
    let sent = game
        .lobby_command(game.selection().unwrap(), recipe(), apply, None)
        .unwrap();
    assert!(sent.save.is_none() && game.hurries());
    let request: Value = serde_json::from_slice(&std::fs::read(&command).unwrap()).unwrap();
    assert_eq!(request["operation"]["settings"], agreed);
    let slots = request["operation"]["slots"].as_array().unwrap().iter();
    assert_eq!(
        slots
            .map(|p| p["slot"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [2, 1]
    );
    // A reading without the answer changes nothing.
    publish(own, 2, &|s| whole(s, before.clone(), false));
    game.step(None).unwrap();
    let sent = game
        .lobby_command(
            game.selection().unwrap(),
            recipe(),
            sent.next.unwrap(),
            None,
        )
        .unwrap();
    assert!(sent.save.is_none() && game.hurries());
    std::fs::remove_file(&command).unwrap();
    publish(own, 2, &|s| {
        whole(s, agreed.clone(), true);
        s["revision"] = json!(revision + 2);
        s["last_command_seq"] = request["seq"].clone();
        s["last_response"] = json!({"kind":"response","command_seq":request["seq"],"code":"executed","context":1,"association":pairing,
            "phase":"lobby","revision":revision + 2,"result":{"code":"applied","differences":[]}});
    });
    game.step(None).unwrap();
    let done = game
        .lobby_command(
            game.selection().unwrap(),
            recipe(),
            sent.next.unwrap(),
            None,
        )
        .unwrap();
    assert_eq!(done.save, Some(json!({"change":"apply","lobby":lobby})));
    assert!(!command.exists() && !game.hurries());
    std::fs::write(root.join("finished"), b"").unwrap();
}
#[test]
fn corrupt_legacy_history_is_preserved_and_valid_outcomes_migrate_once() {
    let temp = tempfile::tempdir().unwrap();
    let mut game = fixture(temp.path());
    let file = game.history_file.clone();
    let mut pending = outcome();
    pending.record.association.as_mut().unwrap().client = game.client_id.clone();
    std::fs::write(
        &file,
        serde_json::to_vec(&json!({"outcomes":[pending],"quality":null,"lastCommand":null}))
            .unwrap(),
    )
    .unwrap();
    drop(game);
    game = fixture(temp.path());
    assert_eq!(game.evidence.list().unwrap()[0].typed_outcomes, 1);
    drop(game);
    game = fixture(temp.path());
    assert_eq!(game.evidence.list().unwrap()[0].typed_outcomes, 1);
    drop(game);
    std::fs::write(&file, b"corrupt original").unwrap();
    let executable = temp.path().join("CivilizationVI.exe");
    assert!(
        matches!(Game::open(executable,"companion-synthetic",Some("account-a"),temp.path().join("bridge")),Err(e) if e.code=="evidence_invalid")
    );
    assert_eq!(std::fs::read(file).unwrap(), b"corrupt original");
}
#[test]
fn conflicting_legacy_outcome_pins_are_not_erased_by_an_existing_unassociated_archive_record() {
    let temp = tempfile::tempdir().unwrap();
    let mut game = fixture(temp.path());
    let mut pending = outcome();
    pending.record.association.as_mut().unwrap().client = game.client_id.clone();
    game.evidence
        .preserve_observation(&pending.record, &None, pending.received_at_ms)
        .unwrap();
    let file = game.history_file.clone();
    let legacy =
        serde_json::to_vec(&json!({"outcomes":[pending],"quality":null,"lastCommand":null}))
            .unwrap();
    std::fs::write(&file, &legacy).unwrap();
    drop(game);
    assert!(
        matches!(Game::open(temp.path().join("CivilizationVI.exe"),"companion-synthetic",Some("account-a"),temp.path().join("bridge")),Err(e) if e.code=="evidence_conflict")
    );
    assert_eq!(std::fs::read(file).unwrap(), legacy);
}

#[test]
fn a_report_pin_without_its_receipt_is_not_rebound_or_released_by_a_fresh_candidate() {
    let temp = tempfile::tempdir().unwrap();
    let (mut game, context) = super::automatic_fixture(temp.path());
    let id = game.evidence.list().unwrap()[0].id.clone();
    game.evidence.set_report_pin(&id, true).unwrap();
    archive_automatic_result(&mut game, "dddddddddddddddddddddddddddddddd");
    assert!(game
        .report_plan("player-a", Some(&context))
        .unwrap()
        .is_none());
    assert_eq!(game.remove_history(&id).unwrap_err().code, "evidence_busy");
    drop(game);
    let mut game = super::fixture(temp.path());
    assert!(game
        .report_plan("player-a", Some(&context))
        .unwrap()
        .is_none());
    assert!(game
        .evidence
        .list()
        .unwrap()
        .iter()
        .any(|m| m.id == id && m.report_pinned));
}

#[test]
fn a_match_without_a_victory_screen_was_conceded_only_when_followed_to_its_last_turn() {
    let ending = |event, victory_type: Option<&str>, last_turn, lost| {
        let temp = tempfile::tempdir().unwrap();
        let mut game = super::fixture(temp.path());
        let mut record = outcome().record;
        if let BridgeEvent::Observation { observation } = &mut record.event {
            observation.event = event;
            observation.victory_type = victory_type.map(str::to_owned);
        }
        seed_stream(&game, &record.stream, 42);
        let quality = bridge::BridgeQuality {
            sequence_gaps: lost,
            ..Default::default()
        };
        database(&game)
            .execute(
                "UPDATE streams SET quality=? WHERE stream=?",
                rusqlite::params![json!(quality).to_string(), record.stream],
            )
            .unwrap();
        game.evidence
            .preserve_observation(&record, &None, now_ms())
            .unwrap();
        assert!(game.match_ending("session-a", "attempt-b", 1).is_none());
        assert!(game.match_recording(&["session-b".into()]).is_none());
        let seen = game.match_recording(&["session-a".into()]).unwrap();
        assert_eq!(seen["turn"], 100);
        assert_eq!(
            seen["complete"],
            lost == 0 && event != LifecycleEvent::Unavailable
        );
        assert_eq!(seen["ending"].is_object(), event == LifecycleEvent::Victory);
        game.match_ending("session-a", "attempt-a", last_turn)
    };
    let science = Some("VICTORY_TECHNOLOGY");
    assert_eq!(
        ending(LifecycleEvent::Victory, science, 100, 1).as_deref(),
        Some("science-0")
    );
    assert!(ending(LifecycleEvent::Victory, Some("VICTORY_DEFAULT"), 100, 0).is_none());
    assert_eq!(
        ending(LifecycleEvent::Turn, None, 100, 0).as_deref(),
        Some("concession")
    );
    assert!(ending(LifecycleEvent::Turn, None, 101, 0).is_none());
    assert!(ending(LifecycleEvent::Turn, None, 100, 1).is_none());
    assert!(ending(LifecycleEvent::Unavailable, None, 100, 0).is_none());
}

fn archive_automatic_result(game: &mut Game, nonce: &str) -> String {
    let mut pending = outcome();
    pending.record.stream = format!("{}-{nonce}", u32::MAX);
    pending.record.association.as_mut().unwrap().client = game.client_id.clone();
    if let BridgeEvent::Observation { observation } = &mut pending.record.event {
        observation.victory_type = Some("VICTORY_TECHNOLOGY".into());
    }
    seed_stream(game, &pending.record.stream, u32::MAX);
    game.evidence
        .preserve_observation(
            &pending.record,
            &Some(pending.clone()),
            pending.received_at_ms,
        )
        .unwrap();
    game.cleanup_cursor.clear();
    game.cleanup_stream().unwrap();
    game.evidence
        .list()
        .unwrap()
        .into_iter()
        .find(|m| game.evidence.stream(&m.id).unwrap() == pending.record.stream)
        .unwrap()
        .id
}
#[test]
fn an_orphan_pin_in_another_executable_durably_blocks_the_same_attempt_without_a_replacement() {
    let temp = tempfile::tempdir().unwrap();
    let (mut first, context) = super::automatic_fixture(temp.path());
    let id = first.evidence.list().unwrap()[0].id.clone();
    first.evidence.set_report_pin(&id, true).unwrap();
    // Do not run the original executable's report planner before switching.
    let first_archive = temp.path().join("bridge").join(&first.key).join("evidence");
    drop(first);
    let executable = temp.path().join("CivilizationVI_DX12.exe");
    std::fs::write(&executable, b"synthetic").unwrap();
    let mut second = Game::open(
        executable.clone(),
        "companion-synthetic",
        Some("account-a"),
        temp.path().join("bridge"),
    )
    .unwrap();
    archive_automatic_result(&mut second, "cccccccccccccccccccccccccccccccc");
    assert!(second
        .report_plan("player-a", Some(&context))
        .unwrap()
        .is_none());
    assert!(second.reports.next("player-a").unwrap().is_none());
    assert_eq!(
        second.state(Some(&context))["automaticResult"]["state"],
        "manual"
    );
    drop(second);
    // Once discovered, absence of the original archive is not resolution.
    std::fs::rename(&first_archive, temp.path().join("retained-orphan-evidence")).unwrap();
    let mut second = Game::open(
        executable,
        "companion-synthetic",
        Some("account-a"),
        temp.path().join("bridge"),
    )
    .unwrap();
    assert!(second
        .report_plan("player-a", Some(&context))
        .unwrap()
        .is_none());
    assert!(second.reports.next("player-a").unwrap().is_none());
}
#[test]
fn a_known_receipt_for_one_attempt_cannot_hide_or_release_another_attempts_orphan_pin_in_the_same_stream(
) {
    let temp = tempfile::tempdir().unwrap();
    let mut game = super::fixture(temp.path());
    let mut context = context();
    let mut initial = outcome();
    initial.record.association.as_mut().unwrap().client = game.client_id.clone();
    if let BridgeEvent::Observation { observation } = &mut initial.record.event {
        observation.victory_type = Some("VICTORY_TECHNOLOGY".into());
    }
    // Keep this synthetic process stream retained so a later attempt may add
    // evidence; the ordinary automatic fixture deliberately seals its stream.
    game.evidence
        .preserve_observation(
            &initial.record,
            &Some(initial.clone()),
            initial.received_at_ms,
        )
        .unwrap();
    let receipt = prepare_automatic(&mut game, &context);
    game.report_response(&receipt, 200, &json!({"ok":true,"requestId":receipt.request.request_id,"acceptedAt":1200,"appliedAt":1400,"revision":0})).unwrap();
    let mut pending = game.evidence.outcomes(&receipt.evidence_id).unwrap()[0].clone();
    pending.key = "event-b".into();
    pending.attempt_id = "attempt-b".into();
    pending.record.association.as_mut().unwrap().attempt = pending.attempt_id.clone();
    pending.record.seq += 1;
    game.evidence
        .preserve_observation(
            &pending.record,
            &Some(pending.clone()),
            pending.received_at_ms,
        )
        .unwrap();
    game.evidence
        .set_report_pin(&receipt.evidence_id, true)
        .unwrap();
    drop(game);
    let mut game = super::fixture(temp.path());
    context.attempt_id = Some("attempt-b".into());
    pending.record.stream = format!("{}-cccccccccccccccccccccccccccccccc", u32::MAX);
    seed_stream(&game, &pending.record.stream, u32::MAX);
    game.evidence
        .preserve_observation(
            &pending.record,
            &Some(pending.clone()),
            pending.received_at_ms,
        )
        .unwrap();
    assert!(game
        .report_plan("player-a", Some(&context))
        .unwrap()
        .is_none());
    assert!(game
        .evidence
        .list()
        .unwrap()
        .iter()
        .any(|m| m.id == receipt.evidence_id && m.report_pinned));
    assert!(game.reports.next("player-a").unwrap().is_none());
}
fn prepare_automatic(
    game: &mut Game,
    context: &CaptureContext,
) -> super::super::automatic_report::Receipt {
    use super::super::automatic_report::{Preparation, Work};
    let plan = game
        .report_plan("player-a", Some(context))
        .unwrap()
        .unwrap();
    let Work::New {
        evidence_id,
        pending,
    } = plan.work
    else {
        panic!("new synthetic request");
    };
    game.prepare_report(
        "account-a",
        "player-a",
        Preparation {
            evidence_id,
            pending: *pending,
            fresh: context.clone(),
            revision: 3,
        },
    )
    .unwrap()
    .unwrap()
}
#[test]
fn rejected_attempt_stays_manual_after_one_stream_is_removed_while_another_stream_retains_the_same_attempt(
) {
    let temp = tempfile::tempdir().unwrap();
    let (mut game, context) = super::automatic_fixture(temp.path());
    archive_automatic_result(&mut game, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    let receipt = prepare_automatic(&mut game, &context);
    game.report_response(
        &receipt,
        422,
        &json!({"error":"synthetic manual result required"}),
    )
    .unwrap();
    game.remove_history(&receipt.evidence_id).unwrap();
    assert_eq!(game.evidence.list().unwrap().len(), 1);
    assert!(game
        .report_plan("player-a", Some(&context))
        .unwrap()
        .is_none());
    drop(game);
    let mut game = super::fixture(temp.path());
    assert!(game
        .report_plan("player-a", Some(&context))
        .unwrap()
        .is_none());
    assert_eq!(
        game.state(Some(&context))["automaticResult"]["state"],
        "manual"
    );
}
#[test]
fn executable_switch_retries_the_account_wide_original_request_and_keeps_its_attempt_guard_after_cleanup(
) {
    use super::super::automatic_report::Work;
    for accepted in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let (mut first, mut context) = super::automatic_fixture(temp.path());
        let receipt = prepare_automatic(&mut first, &context);
        let original = serde_json::to_vec(&receipt.request).unwrap();
        if accepted {
            first.report_response(&receipt,503,&json!({"accepted":true,"requestId":receipt.request.request_id,"acceptedAt":1200,"error":"synthetic pending"})).unwrap();
        }
        drop(first);
        let executable = temp.path().join("CivilizationVI_DX12.exe");
        std::fs::write(&executable, b"synthetic").unwrap();
        let mut second = Game::open(
            executable.clone(),
            "companion-synthetic",
            Some("account-a"),
            temp.path().join("bridge"),
        )
        .unwrap();
        archive_automatic_result(&mut second, "cccccccccccccccccccccccccccccccc");
        context.session_version = 99;
        let plan = second
            .report_plan("player-a", Some(&context))
            .unwrap()
            .unwrap();
        let Work::Retry(saved) = plan.work else {
            panic!("original request must win over a second executable's evidence");
        };
        assert_eq!(serde_json::to_vec(&saved.request).unwrap(), original);
        second.report_response(&saved,200,&json!({"ok":true,"requestId":saved.request.request_id,"acceptedAt":1200,"appliedAt":1400,"revision":0})).unwrap();
        assert!(second
            .report_plan("player-a", Some(&context))
            .unwrap()
            .is_none());
        drop(second);
        let mut first = super::fixture(temp.path());
        assert!(!first.evidence.list().unwrap()[0].report_pinned);
        first.remove_history(&receipt.evidence_id).unwrap();
        drop(first);
        let mut second = Game::open(
            executable,
            "companion-synthetic",
            Some("account-a"),
            temp.path().join("bridge"),
        )
        .unwrap();
        assert!(second
            .report_plan("player-a", Some(&context))
            .unwrap()
            .is_none());
    }
}
