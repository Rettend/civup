use super::*;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Mutex;
use tempfile::TempDir;

const NOW: u64 = 1_000_000;
const STREAM: &str = "321-0123456789abcdef0123456789abcdef";
struct FakeProcess {
    process: Arc<Mutex<Option<ProcessIdentity>>>,
    foreground: Arc<Mutex<Option<u32>>>,
    verified: Mutex<Option<ProcessIdentity>>,
}
impl FakeProcess {
    fn new(
        process: Arc<Mutex<Option<ProcessIdentity>>>,
        foreground: Arc<Mutex<Option<u32>>>,
    ) -> Self {
        Self {
            process,
            foreground,
            verified: Mutex::new(None),
        }
    }
}
impl ProcessVerifier for FakeProcess {
    fn inspect(&self, pid: u32, trusted: &Path) -> BridgeResult<ProcessIdentity> {
        let p = self
            .process
            .lock()
            .unwrap()
            .clone()
            .ok_or(BridgeError::ProcessGone)?;
        if p.pid != pid || p.executable != trusted {
            return Err(BridgeError::UntrustedProcess);
        }
        *self.verified.lock().unwrap() = Some(p.clone());
        Ok(p)
    }
    fn foreground(&self, expected: &ProcessIdentity) -> Option<bool> {
        if self.verified.lock().unwrap().as_ref() != Some(expected)
            || self.process.lock().unwrap().as_ref() != Some(expected)
        {
            return None;
        }
        let pid = (*self.foreground.lock().unwrap())?;
        if pid == 0 {
            None
        } else {
            Some(pid == expected.pid)
        }
    }
}
struct Fixture {
    temp: TempDir,
    root: PathBuf,
    exe: PathBuf,
    process: Arc<Mutex<Option<ProcessIdentity>>>,
    foreground: Arc<Mutex<Option<u32>>>,
}
impl Fixture {
    fn new() -> Self {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("synthetic-transport");
        fs::create_dir_all(root.join(STREAM)).unwrap();
        let exe = temp.path().join("CivilizationVI.exe");
        fs::write(&exe, []).unwrap();
        let exe = fs::canonicalize(exe).unwrap();
        let process = Arc::new(Mutex::new(Some(ProcessIdentity {
            pid: 321,
            created_100ns: 116_444_736_000_000_000 + (NOW - 1000) * 10_000,
            executable: exe.clone(),
        })));
        let f = Self {
            temp,
            root,
            exe,
            process,
            foreground: Arc::new(Mutex::new(None)),
        };
        f.status(status());
        f
    }
    fn dir(&self) -> PathBuf {
        self.root.join(STREAM)
    }
    fn status(&self, s: Value) {
        fs::write(
            self.dir().join("status.json"),
            serde_json::to_vec(&s).unwrap(),
        )
        .unwrap();
    }
    fn client(&self) -> BridgeClient {
        BridgeClient::open_internal(
            BridgeConfig {
                root: self.root.clone(),
                executable: self.exe.clone(),
                client: "synthetic-client".into(),
            },
            self.temp.path().join("state"),
            Box::new(FakeProcess::new(
                self.process.clone(),
                self.foreground.clone(),
            )),
        )
        .unwrap()
    }
    fn selected(&self) -> BridgeClient {
        let mut c = self.client();
        let r = c.discover_step(NOW, DiscoveryBudget::default()).unwrap();
        assert_eq!(r.candidates.len(), 1);
        c.select(&r.candidates[0], NOW).unwrap();
        c
    }
    fn acknowledge_pair(&self, ticket: &CommandTicket) {
        let mut s = status();
        s["pairing"] = pairing(1);
        s["last_command_seq"] = json!(ticket.sequence());
        s["last_response"] = json!({"kind":"response","command_seq":ticket.sequence(),"code":"paired","result":null,"context":1,"phase":"lobby","revision":0,"association":pairing(1)});
        self.status(s);
        let path = self.dir().join("command.json");
        if path.exists() {
            fs::remove_file(path).unwrap();
        }
    }
}
fn auth() -> ServerAssociation {
    ServerAssociation::from_authenticated_server(
        "synthetic-account".into(),
        "synthetic-session".into(),
        "synthetic-attempt".into(),
        7,
        NOW + 120_000,
    )
    .unwrap()
}
fn pairing(context: u32) -> Value {
    json!({"client":"synthetic-client","session":"synthetic-session","attempt":"synthetic-attempt","context":context})
}
fn snapshot() -> Value {
    json!({
        "host":true,"editable":true,"in_session":true,"game_state":0,"local_player":0,"host_player":0,"transport":0,"join_code":null,"turn":null,"paused":null,
        "settings":[{"parameter":"GameSpeeds","value":"GAMESPEED_ONLINE"}],
        "slots":[
            {"slot":0,"network_id":"network-local","team":-1,"leader":"LEADER_CLEOPATRA","civilization":"CIVILIZATION_EGYPT","human":true,"status":1,"connected":true,"ready":false},
            {"slot":1,"network_id":"network-remote","team":-1,"leader":"LEADER_GILGAMESH","civilization":"CIVILIZATION_SUMERIA","human":true,"status":1,"connected":true,"ready":false},
            {"slot":2,"network_id":null,"team":-1,"leader":"LEADER_TRAJAN","civilization":"CIVILIZATION_ROME","human":false,"status":1,"connected":true,"ready":false}],
        "truncated":false,"definitions":[{"parameter":"GameSpeeds","available":true,"writable":true,"domain":"GameSpeeds","minimum":null,"maximum":null,"values":["GAMESPEED_ONLINE","GAMESPEED_QUICK"],"truncated":false}]
    })
}
fn status() -> Value {
    json!({
        "protocol":1,"kind":"status","stream":STREAM,"pid":321,"nonce":"0123456789abcdef0123456789abcdef",
        "dll_version":"0.2.0","release":null,"source_revision":null,"executable":"CivilizationVI.exe","backend":"dx11","game_build":null,
        "active":true,"worker":"active","observed_at_ms":NOW,"context":1,"phase":"lobby","revision":0,"pairing":null,
        "last_command_seq":0,"last_response":null,"snapshot_at_ms":NOW,"snapshot":snapshot(),"pending_command_seq":null,
        "hooks":{"lobby_compiled":true,"game_compiled":true,"mph_compiled":false},"issued":0,"dropped":0,"rejected":0,"write_errors":0,
        "capabilities":{"snapshot":"source_grounded_unverified","apply_parameters":SETTINGS,"slot_writes":"local_or_ai_only","steam_lobby":null,"join_code":"conditional_eos_pbc",
            "slot_patch":{"team":"optional_minus_one_to_63","leader":"optional_engine_id","omitted":"unchanged"},"mods":null,"restart_cause":null,
            "mph_concede":"recognized_source_only_unverified","victory":"team_victory_event_unverified","transport":"local_files","runtime_validated":false}
    })
}
fn observation(seq: u64, event: &str) -> Value {
    json!({"protocol":1,"stream":STREAM,"seq":seq,"observed_at_ms":NOW,"context":1,"phase":"game","revision":0,"association":pairing(1),"kind":"observation","observation":{"context":1,"event":event}})
}
fn events(f: &Fixture, records: &[Value]) {
    let data = records
        .iter()
        .map(|v| v.to_string() + "\n")
        .collect::<String>();
    fs::write(f.dir().join("events.jsonl"), data).unwrap();
}
fn apply(slots: Vec<SlotPatch>) -> BridgeRequest {
    BridgeRequest::Apply(ApplyRequest {
        expected_context: 1,
        expected_revision: 0,
        revision: 1,
        settings: vec![],
        slots,
    })
}

#[test]
fn opening_is_opt_in_and_never_writes_a_command_or_spawns_a_process() {
    fn assert_send<T: Send>() {}
    assert_send::<BridgeClient>();
    let f = Fixture::new();
    let _c = f.client();
    assert!(!f.dir().join("command.json").exists());
}
#[test]
fn typed_status_checks_worker_partial_slots_unknowns_and_freshness() {
    let f = Fixture::new();
    let mut c = f.selected();
    let s = c.read_status(NOW).unwrap();
    assert_eq!(s.worker, WorkerState::Active);
    assert!(s.capabilities.supports_slot_patches());
    assert_eq!(s.snapshot.unwrap().slots[0].team, Some(-1));
    assert!(c.read_status(NOW + 15_001).is_err());
    assert!(c.read_status(NOW - 1).is_err());
    let mut s = status();
    s["backend"] = json!("dx12");
    f.status(s);
    assert!(matches!(
        c.read_status(NOW),
        Err(BridgeError::UntrustedProcess)
    ));
}
#[test]
fn a_connection_is_lost_only_while_its_game_still_runs() {
    let f = Fixture::new();
    let mut client = f.client();
    let mut lost = |at: u64, worker: &str, now: u64| {
        let mut s = status();
        s["observed_at_ms"] = json!(at);
        s["snapshot_at_ms"] = json!(at);
        s["worker"] = json!(worker);
        f.status(s);
        client
            .discover_step(now, DiscoveryBudget::default())
            .unwrap()
            .lost
    };
    assert!(!lost(NOW, "active", NOW));
    assert!(lost(NOW, "stopped", NOW));
    assert!(lost(NOW, "stopped", NOW + 60_000));
    assert!(!lost(NOW, "active", NOW + 60_000));
    assert!(lost(NOW, "active", NOW + 6 * 60_000));
    *f.process.lock().unwrap() = None;
    assert!(!lost(NOW, "stopped", NOW));
}
#[test]
fn exact_outbox_replay_survives_restart_and_does_not_refresh_expiry() {
    let f = Fixture::new();
    let mut c = f.selected();
    let ticket = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    let bytes = fs::read(f.dir().join("command.json")).unwrap();
    let wire: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        wire["operation"],
        json!({"kind":"pair","session":"synthetic-session","attempt":"synthetic-attempt"})
    );
    assert_eq!(wire["expires_at_ms"], NOW + 30_000);
    assert!(matches!(
        c.submit(&auth(), BridgeRequest::Pair, NOW),
        Err(BridgeError::PendingCommand)
    ));
    assert_eq!(
        c.retry_pending(&auth(), NOW).unwrap(),
        Delivery::AlreadyPresent
    );
    drop(c);
    fs::remove_file(f.dir().join("command.json")).unwrap();
    let mut s = status();
    s["observed_at_ms"] = json!(NOW + 40_000);
    s["snapshot_at_ms"] = json!(NOW + 40_000);
    f.status(s);
    let mut c = f.client();
    assert_eq!(
        c.pending_command().unwrap().unwrap().ticket.id(),
        ticket.id()
    );
    assert_eq!(
        c.retry_pending(&auth(), NOW + 40_000).unwrap(),
        Delivery::Published
    );
    assert_eq!(fs::read(f.dir().join("command.json")).unwrap(), bytes);
}
#[test]
fn acknowledgements_are_durable_and_sequences_survive_outcome_deletion() {
    let f = Fixture::new();
    let mut c = f.selected();
    let ticket = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    f.acknowledge_pair(&ticket);
    let step = c.poll_step(NOW, BridgeBudget::default()).unwrap();
    assert_eq!(step.observations_added, 0);
    assert!(matches!(
        c.outcome(&ticket).unwrap(),
        Some(CommandOutcome::Acknowledged(_))
    ));
    assert!(c.pending_command().unwrap().is_none());
    drop(c);
    let mut c = f.client();
    assert!(c.outcome(&ticket).unwrap().is_some());
    let completed = c.completed_commands(64).unwrap();
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].ticket.id(), ticket.id());
    c.ack_outcome(&ticket).unwrap();
    let next = c.submit(&auth(), BridgeRequest::Snapshot, NOW).unwrap();
    assert!(next.sequence() > ticket.sequence());
    assert!(next.id() > ticket.id());
}
#[test]
fn source_process_creation_nonce_path_and_dead_process_are_checked_on_every_write() {
    let f = Fixture::new();
    let mut c = f.selected();
    f.process.lock().unwrap().as_mut().unwrap().created_100ns += 1;
    assert!(matches!(
        c.submit(&auth(), BridgeRequest::Pair, NOW),
        Err(BridgeError::UntrustedProcess)
    ));
    assert!(!f.dir().join("command.json").exists());
    *f.process.lock().unwrap() = None;
    assert!(matches!(c.read_status(NOW), Err(BridgeError::ProcessGone)));
}
#[test]
fn partial_slot_patches_preserve_none_and_refuse_remote_human_or_empty_changes() {
    let f = Fixture::new();
    let mut c = f.selected();
    let pair = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    f.acknowledge_pair(&pair);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    for patch in [
        SlotPatch {
            slot: 0,
            network_id: Some("network-local".into()),
            team: None,
            leader: None,
        },
        SlotPatch {
            slot: 1,
            network_id: Some("network-remote".into()),
            team: None,
            leader: Some("LEADER_TRAJAN".into()),
        },
        SlotPatch {
            slot: 0,
            network_id: Some("wrong".into()),
            team: Some(-1),
            leader: None,
        },
    ] {
        assert!(c.submit(&auth(), apply(vec![patch]), NOW).is_err());
    }
    let _ticket = c
        .submit(
            &auth(),
            apply(vec![SlotPatch {
                slot: 0,
                network_id: Some("network-local".into()),
                team: None,
                leader: Some("LEADER_GILGAMESH".into()),
            }]),
            NOW,
        )
        .unwrap();
    let wire: Value =
        serde_json::from_slice(&fs::read(f.dir().join("command.json")).unwrap()).unwrap();
    assert!(wire["operation"]["slots"][0]["team"].is_null());
}
#[test]
fn typed_lifecycle_inbox_is_transactional_bounded_and_not_result_authority() {
    let f = Fixture::new();
    let mut c = f.selected();
    events(&f, &[observation(1, "started"), observation(3, "victory")]);
    let step = c
        .poll_step(
            NOW,
            BridgeBudget {
                lines: 1,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(step.observations_added, 1);
    assert!(step.more_work);
    let first = c.observations(64).unwrap();
    assert!(first.observations[0].associated_with(&auth(), NOW));
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    c.ack_observations(&first).unwrap();
    let last = c.observations(64).unwrap();
    assert_eq!(last.observations.len(), 1);
    assert_eq!(last.observations[0].record().seq, 3);
    assert_eq!(c.quality(STREAM).unwrap().sequence_gaps, 1);
    drop(c);
    let mut c = f.client();
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    assert_eq!(c.observations(64).unwrap().observations.len(), 1);
}

#[test]
fn discovery_retains_its_iterator_and_enforces_entry_and_byte_limits() {
    let f = Fixture::new();
    for i in 0..70 {
        fs::create_dir(f.root.join(format!("not-a-stream-{i}"))).unwrap();
    }
    let mut c = f.client();
    let budget = DiscoveryBudget {
        entries: 2,
        bytes: MAX_STATUS + 1,
    };
    let mut found = false;
    let mut checked = 0;
    for _ in 0..80 {
        let r = c.discover_step(NOW, budget).unwrap();
        assert!(r.entries_checked <= 2);
        assert!(r.bytes_read <= budget.bytes);
        checked += r.entries_checked;
        found |= r.candidates.iter().any(|v| v.stream() == STREAM);
        if !r.more_work {
            break;
        }
    }
    assert!(found);
    assert_eq!(checked, 71);
    fs::write(f.dir().join("status.json"), vec![b'x'; MAX_STATUS + 1]).unwrap();
    let r = c.discover_step(NOW, DiscoveryBudget::default()).unwrap();
    assert!(r.candidates.is_empty());
    assert!(r.bytes_read <= DiscoveryBudget::default().bytes);
}

#[test]
fn fresh_association_owner_and_attempt_scope_are_required_for_replay() {
    let f = Fixture::new();
    let mut c = f.selected();
    let expired = ServerAssociation::from_authenticated_server(
        "synthetic-account".into(),
        "synthetic-session".into(),
        "synthetic-attempt".into(),
        7,
        NOW,
    )
    .unwrap();
    assert!(matches!(
        c.submit(&expired, BridgeRequest::Pair, NOW),
        Err(BridgeError::NotAuthorized)
    ));
    assert!(c.pending_command().unwrap().is_none());
    c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    for (account, attempt, revision) in [
        ("different-account", "synthetic-attempt", 7),
        ("synthetic-account", "other-attempt", 7),
        ("synthetic-account", "synthetic-attempt", 8),
    ] {
        let other = ServerAssociation::from_authenticated_server(
            account.into(),
            "synthetic-session".into(),
            attempt.into(),
            revision,
            NOW + 120_000,
        )
        .unwrap();
        assert!(matches!(
            c.retry_pending(&other, NOW),
            Err(BridgeError::NotAuthorized)
        ));
    }
}

#[test]
fn game_context_transition_requires_explicit_bind_and_unpair_has_no_arbitrary_ids() {
    let f = Fixture::new();
    let mut c = f.selected();
    let pair = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    f.acknowledge_pair(&pair);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let mut s = status();
    s["context"] = json!(2);
    s["pairing"] = pairing(1);
    s["last_command_seq"] = json!(pair.sequence());
    f.status(s.clone());
    assert!(matches!(
        c.submit(&auth(), BridgeRequest::Snapshot, NOW),
        Err(BridgeError::NotAuthorized)
    ));
    let bind = c.submit(&auth(), BridgeRequest::BindAttempt, NOW).unwrap();
    let wire: Value =
        serde_json::from_slice(&fs::read(f.dir().join("command.json")).unwrap()).unwrap();
    assert_eq!(wire["context"], 2);
    assert_eq!(wire["operation"]["kind"], "bind_attempt");
    s["pairing"] = pairing(2);
    s["last_command_seq"] = json!(bind.sequence());
    s["last_response"] = json!({"kind":"response","command_seq":bind.sequence(),"code":"paired","result":null,"context":2,"phase":"lobby","revision":0,"association":pairing(2)});
    f.status(s);
    fs::remove_file(f.dir().join("command.json")).unwrap();
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let _unpair = c.submit(&auth(), BridgeRequest::Unpair, NOW).unwrap();
    let wire: Value =
        serde_json::from_slice(&fs::read(f.dir().join("command.json")).unwrap()).unwrap();
    assert_eq!(wire["operation"], json!({"kind":"unpair"}));
}

#[test]
fn captured_selection_rejects_old_context_with_retained_pairing_before_any_write() {
    let f = Fixture::new();
    let mut c = f.selected();
    let pair = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    f.acknowledge_pair(&pair);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let captured = c.read_status(NOW).unwrap();
    let mut s = status();
    s["context"] = json!(2);
    s["pairing"] = pairing(1);
    s["last_command_seq"] = json!(pair.sequence());
    f.status(s);
    let changes = c.db.total_changes();
    for request in [
        BridgeRequest::BindAttempt,
        BridgeRequest::Unpair,
        BridgeRequest::Snapshot,
        apply(vec![SlotPatch {
            slot: 0,
            network_id: Some("network-local".into()),
            team: Some(-1),
            leader: None,
        }]),
    ] {
        assert!(matches!(
            c.submit_for_selection(&auth(), &captured.stream, captured.context, request, NOW),
            Err(BridgeError::NotAvailable)
        ));
        assert_eq!(c.db.total_changes(), changes);
        assert!(c.pending_command().unwrap().is_none());
        assert!(!f.dir().join("command.json").exists());
        assert!(!f.dir().join(c.temp_name()).exists());
    }
    // A new, explicit intent for context 2 can rebind the retained old pairing.
    let fresh = c.read_status(NOW).unwrap();
    let ticket = c
        .submit_for_selection(
            &auth(),
            &fresh.stream,
            fresh.context,
            BridgeRequest::BindAttempt,
            NOW,
        )
        .unwrap();
    assert_eq!(ticket.sequence(), pair.sequence() + 1);
    assert_eq!(c.pending_command().unwrap().unwrap().context, 2);
    let wire: Value =
        serde_json::from_slice(&fs::read(f.dir().join("command.json")).unwrap()).unwrap();
    assert_eq!(wire["context"], 2);
    assert_eq!(wire["operation"]["kind"], "bind_attempt");
}

#[test]
fn captured_selection_rejects_old_unpaired_context_without_claiming_owner_or_sequence() {
    let f = Fixture::new();
    let mut c = f.selected();
    let captured = c.read_status(NOW).unwrap();
    let mut s = status();
    s["context"] = json!(2);
    f.status(s);
    let changes = c.db.total_changes();
    assert!(matches!(
        c.submit_for_selection(
            &auth(),
            &captured.stream,
            captured.context,
            BridgeRequest::Pair,
            NOW,
        ),
        Err(BridgeError::NotAvailable)
    ));
    assert_eq!(c.db.total_changes(), changes);
    assert_eq!(
        c.db.query_row(
            "SELECT COUNT(*) FROM meta WHERE key='owner' OR key LIKE 'sequence:%'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap(),
        0
    );
    assert!(c.pending_command().unwrap().is_none());
    assert!(!f.dir().join("command.json").exists());
    assert!(!f.dir().join(c.temp_name()).exists());
    let ticket = c
        .submit_for_selection(&auth(), &captured.stream, 2, BridgeRequest::Pair, NOW)
        .unwrap();
    assert_eq!(ticket.sequence(), 1);
    assert_eq!(c.pending_command().unwrap().unwrap().context, 2);
    let wire: Value =
        serde_json::from_slice(&fs::read(f.dir().join("command.json")).unwrap()).unwrap();
    assert_eq!(wire["context"], 2);
    assert_eq!(wire["operation"]["kind"], "pair");
}

#[test]
fn captured_selection_rejects_changed_selected_stream_even_with_equal_context() {
    let f = Fixture::new();
    let mut c = f.selected();
    let captured = c.read_status(NOW).unwrap();
    let other_stream = "321-1123456789abcdef0123456789abcdef";
    let other_dir = f.root.join(other_stream);
    fs::create_dir(&other_dir).unwrap();
    let mut s = status();
    s["stream"] = json!(other_stream);
    s["nonce"] = json!("1123456789abcdef0123456789abcdef");
    fs::write(other_dir.join("status.json"), s.to_string()).unwrap();
    let report = c.discover_step(NOW, DiscoveryBudget::default()).unwrap();
    let candidate = report
        .candidates
        .iter()
        .find(|candidate| candidate.stream() == other_stream)
        .unwrap();
    let fresh = c.select(candidate, NOW).unwrap();
    assert_eq!(fresh.context, captured.context);
    let changes = c.db.total_changes();
    assert!(matches!(
        c.submit_for_selection(
            &auth(),
            &captured.stream,
            captured.context,
            BridgeRequest::Pair,
            NOW,
        ),
        Err(BridgeError::NotAvailable)
    ));
    assert_eq!(c.db.total_changes(), changes);
    assert!(c.pending_command().unwrap().is_none());
    for dir in [f.dir(), other_dir.clone()] {
        assert!(!dir.join("command.json").exists());
        assert!(!dir.join(c.temp_name()).exists());
    }
    let ticket = c
        .submit_for_selection(
            &auth(),
            &fresh.stream,
            fresh.context,
            BridgeRequest::Pair,
            NOW,
        )
        .unwrap();
    assert_eq!(ticket.stream(), other_stream);
    assert_eq!(ticket.sequence(), 1);
    let wire: Value =
        serde_json::from_slice(&fs::read(other_dir.join("command.json")).unwrap()).unwrap();
    assert_eq!(wire["nonce"], fresh.nonce);
    assert_eq!(wire["context"], captured.context);
    assert!(!f.dir().join("command.json").exists());
}

#[test]
fn captured_selection_retry_keeps_original_context_bytes_after_later_engine_transition() {
    let f = Fixture::new();
    let mut c = f.selected();
    let captured = c.read_status(NOW).unwrap();
    let ticket = c
        .submit_for_selection(
            &auth(),
            &captured.stream,
            captured.context,
            BridgeRequest::Pair,
            NOW,
        )
        .unwrap();
    let bytes = fs::read(f.dir().join("command.json")).unwrap();
    fs::remove_file(f.dir().join("command.json")).unwrap();
    let mut s = status();
    s["context"] = json!(2);
    f.status(s.clone());
    assert_eq!(c.retry_pending(&auth(), NOW).unwrap(), Delivery::Published);
    assert_eq!(fs::read(f.dir().join("command.json")).unwrap(), bytes);
    let wire: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(wire["context"], 1);
    assert_eq!(c.pending_command().unwrap().unwrap().context, 1);
    // Model the producer's stale-context rejection, not an automatic rebind.
    s["last_command_seq"] = json!(ticket.sequence());
    s["last_response"] = json!({"kind":"response","command_seq":ticket.sequence(),"code":"stale_context","result":null,"context":2,"phase":"lobby","revision":0,"association":null});
    f.status(s);
    fs::remove_file(f.dir().join("command.json")).unwrap();
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let Some(CommandOutcome::Acknowledged(response)) = c.outcome(&ticket).unwrap() else {
        panic!("expected the producer rejection");
    };
    assert_eq!(response.code, ResponseCode::StaleContext);
    assert!(c.pending_command().unwrap().is_none());
    assert!(!f.dir().join("command.json").exists());
}

#[test]
fn busy_command_file_and_partial_temp_never_clobber_other_commands() {
    let f = Fixture::new();
    let mut c = f.selected();
    let command = f.dir().join("command.json");
    fs::write(&command, b"another client's command").unwrap();
    assert!(matches!(
        c.submit(&auth(), BridgeRequest::Pair, NOW),
        Err(BridgeError::CommandFileBusy)
    ));
    assert_eq!(fs::read(&command).unwrap(), b"another client's command");
    let p = c.pending_command().unwrap().unwrap();
    let bytes: Vec<u8> =
        c.db.query_row(
            "SELECT bytes FROM commands WHERE id=?",
            [p.ticket.id()],
            |r| r.get(0),
        )
        .unwrap();
    fs::remove_file(command).unwrap();
    fs::write(f.dir().join(c.temp_name()), &bytes[..bytes.len() / 2]).unwrap();
    drop(c);
    let mut c = f.client();
    assert_eq!(c.retry_pending(&auth(), NOW).unwrap(), Delivery::Published);
    assert_eq!(fs::read(f.dir().join("command.json")).unwrap(), bytes);
}

#[test]
fn ambiguous_commands_stay_blocked_until_a_proven_process_end() {
    let f = Fixture::new();
    let mut c = f.selected();
    let ticket = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    let mut s = status();
    s["last_command_seq"] = json!(ticket.sequence() + 1);
    f.status(s);
    assert!(matches!(
        c.retry_pending(&auth(), NOW),
        Err(BridgeError::PendingCommand)
    ));
    assert!(c.pending_command().unwrap().unwrap().ambiguous);
    assert!(matches!(
        c.close_ended_process_command(),
        Err(BridgeError::PendingCommand)
    ));
    drop(c);
    let mut c = f.client();
    assert!(c.pending_command().unwrap().unwrap().ambiguous);
    *f.process.lock().unwrap() = None;
    let closed = c.close_ended_process_command().unwrap();
    assert_eq!(closed.id(), ticket.id());
    assert_eq!(
        c.outcome(&ticket).unwrap(),
        Some(CommandOutcome::ProcessEndedUnconfirmed)
    );
    assert!(matches!(
        c.forget_ended_stream(STREAM),
        Err(BridgeError::RecordsPending)
    ));
    c.ack_outcome(&ticket).unwrap();
    c.forget_ended_stream(STREAM).unwrap();
    assert!(f.dir().exists());
}

#[test]
fn partial_application_ack_is_preserved_without_claiming_rollback_or_resending() {
    let f = Fixture::new();
    let mut c = f.selected();
    let pair = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    f.acknowledge_pair(&pair);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let ticket = c
        .submit(
            &auth(),
            apply(vec![SlotPatch {
                slot: 0,
                network_id: Some("network-local".into()),
                team: Some(-1),
                leader: None,
            }]),
            NOW,
        )
        .unwrap();
    let mut s = status();
    s["pairing"] = pairing(1);
    s["revision"] = json!(1);
    s["last_command_seq"] = json!(ticket.sequence());
    s["last_response"] = json!({"kind":"response","command_seq":ticket.sequence(),"code":"executed","result":{"code":"partial","differences":[{"field":"team.0","code":"unavailable"}],"snapshot":snapshot()},"context":1,"phase":"lobby","revision":1,"association":pairing(1)});
    f.status(s);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let Some(CommandOutcome::Acknowledged(r)) = c.outcome(&ticket).unwrap() else {
        panic!("missing ACK")
    };
    assert!(matches!(
        r.result,
        Some(ResponseResult::Applied(AppliedResult {
            code: ApplyCode::Partial,
            ..
        }))
    ));
    assert!(c.pending_command().unwrap().is_none());
    assert_eq!(
        c.db.query_row("SELECT COUNT(*) FROM commands", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
}

#[test]
fn acknowledgement_scope_mismatch_never_completes_a_pending_command() {
    let f = Fixture::new();
    let mut c = f.selected();
    let ticket = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    f.acknowledge_pair(&ticket);
    let mut s: Value =
        serde_json::from_slice(&fs::read(f.dir().join("status.json")).unwrap()).unwrap();
    s["last_response"]["association"]["attempt"] = json!("other-attempt");
    f.status(s);
    assert!(c.poll_step(NOW, BridgeBudget::default()).is_err());
    assert!(c.outcome(&ticket).unwrap().is_none());
}

#[test]
fn inbox_cursor_and_quality_rollback_together_and_resume_after_database_failure() {
    let f = Fixture::new();
    let mut c = f.selected();
    events(&f, &[observation(1, "started"), observation(2, "turn")]);
    c.db.execute_batch("CREATE TRIGGER synthetic_failure BEFORE INSERT ON inbox WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;").unwrap();
    assert!(matches!(
        c.poll_step(NOW, BridgeBudget::default()),
        Err(BridgeError::Database(_))
    ));
    assert_eq!(c.observations(64).unwrap().observations.len(), 0);
    assert_eq!(c.quality(STREAM).unwrap(), BridgeQuality::default());
    c.db.execute_batch("DROP TRIGGER synthetic_failure")
        .unwrap();
    assert_eq!(
        c.poll_step(NOW, BridgeBudget::default())
            .unwrap()
            .observations_added,
        2
    );
}

#[test]
fn bounded_journal_reads_and_backpressure_leave_unread_records_for_later() {
    let f = Fixture::new();
    let mut c = f.selected();
    events(
        &f,
        &(1..=520)
            .map(|i| observation(i, "turn"))
            .collect::<Vec<_>>(),
    );
    let budget = BridgeBudget {
        bytes: 64 * 1024,
        lines: 256,
    };
    for _ in 0..20 {
        let r = c.poll_step(NOW, budget).unwrap();
        assert!(r.bytes_read <= MAX_STATUS + budget.bytes);
        assert!(r.lines_read <= budget.lines);
        if r.inbox_full {
            break;
        }
    }
    assert_eq!(
        c.db.query_row("SELECT COUNT(*) FROM inbox", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        MAX_INBOX
    );
    let batch = c.observations(64).unwrap();
    c.ack_observations(&batch).unwrap();
    for _ in 0..4 {
        c.poll_step(NOW, budget).unwrap();
    }
    assert_eq!(
        c.db.query_row("SELECT MAX(seq) FROM inbox", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        520
    );
    let file = File::create(f.dir().join("events.jsonl")).unwrap();
    file.set_len(MAX_JOURNAL).unwrap();
    drop(file);
    let r = c.poll_step(NOW, budget).unwrap();
    assert!(r.bytes_read <= MAX_STATUS + budget.bytes);
    assert!(r.more_work);
    assert_eq!(r.quality.oversized_lines, 1);
}

#[test]
fn invalid_conflicting_reset_missing_and_producer_loss_remain_durable() {
    let f = Fixture::new();
    let mut c = f.selected();
    events(&f, &[observation(1, "started")]);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let mut file = OpenOptions::new()
        .append(true)
        .open(f.dir().join("events.jsonl"))
        .unwrap();
    writeln!(file, "{}", observation(1, "leave")).unwrap();
    writeln!(file, "not-json").unwrap();
    writeln!(file, "{}", "x".repeat(MAX_LINE + 10)).unwrap();
    write!(file, "partial").unwrap();
    drop(file);
    let mut s = status();
    s["dropped"] = json!(3);
    s["write_errors"] = json!(2);
    f.status(s);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let q = c.quality(STREAM).unwrap();
    assert_eq!(q.conflicting_records, 1);
    assert_eq!(q.invalid_lines, 1);
    assert_eq!(q.oversized_lines, 1);
    assert_eq!(q.producer_dropped, 3);
    drop(c);
    fs::remove_file(f.dir().join("events.jsonl")).unwrap();
    let mut c = f.client();
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    let q = c.quality(STREAM).unwrap();
    assert_eq!(q.missing_sources, 1);
    assert_eq!(q.unread_bytes_lost, 7);
    events(&f, &[observation(2, "turn")]);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    fs::write(f.dir().join("events.jsonl"), b"").unwrap();
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    assert_eq!(c.quality(STREAM).unwrap().source_resets, 1);
    let batch = c.observations(64).unwrap();
    c.ack_observations(&batch).unwrap();
    assert_eq!(c.quality(STREAM).unwrap().producer_write_errors, 2);
}

#[test]
fn receipts_and_command_tickets_are_bound_to_their_private_store() {
    let f = Fixture::new();
    let mut a = f.selected();
    events(&f, &[observation(1, "started")]);
    a.poll_step(NOW, BridgeBudget::default()).unwrap();
    let batch = a.observations(64).unwrap();
    let mut b = BridgeClient::open_internal(
        BridgeConfig {
            root: f.root.clone(),
            executable: f.exe.clone(),
            client: "synthetic-client".into(),
        },
        f.temp.path().join("other-state"),
        Box::new(FakeProcess::new(f.process.clone(), f.foreground.clone())),
    )
    .unwrap();
    let r = b.discover_step(NOW, DiscoveryBudget::default()).unwrap();
    b.select(&r.candidates[0], NOW).unwrap();
    b.poll_step(NOW, BridgeBudget::default()).unwrap();
    assert!(matches!(
        b.ack_observations(&batch),
        Err(BridgeError::NotAuthorized)
    ));
    assert_eq!(b.observations(64).unwrap().observations.len(), 1);
    let ticket = a.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    let other = b.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    assert_eq!(ticket.id(), other.id());
    assert!(matches!(b.outcome(&ticket), Err(BridgeError::NotFound)));
}

#[test]
fn mph_evidence_keeps_missing_winner_unknown_and_rejects_impossible_host_shapes() {
    let f = Fixture::new();
    let mut c = f.selected();
    let mut record = observation(1, "mph_concede");
    record["observation"]["losing_team"] = json!(0);
    record["observation"]["winning_team"] = Value::Null;
    record["observation"]["snapshot"] = snapshot();
    let mut invalid = record.clone();
    invalid["seq"] = json!(2);
    invalid["observation"]["winning_team"] = json!(0);
    events(&f, &[record, invalid]);
    let step = c.poll_step(NOW, BridgeBudget::default()).unwrap();
    assert_eq!(step.observations_added, 1);
    assert_eq!(step.quality.invalid_lines, 1);
    let batch = c.observations(64).unwrap();
    let BridgeEvent::Observation { observation } = &batch.observations[0].record().event else {
        panic!("expected observation")
    };
    assert_eq!(observation.winning_team, None);
    assert_eq!(observation.losing_team, Some(0));
}

#[test]
fn apply_gates_closed_parameters_domains_capability_and_snapshot_age() {
    let mut s = status();
    s["pairing"] = pairing(1);
    let fresh = BridgeStatus::parse(&serde_json::to_vec(&s).unwrap(), STREAM, NOW).unwrap();
    let request = |parameter: &str, value: Scalar| {
        BridgeRequest::Apply(ApplyRequest {
            expected_context: 1,
            expected_revision: 0,
            revision: 1,
            settings: vec![Setting {
                parameter: parameter.into(),
                value,
            }],
            slots: vec![],
        })
    };
    assert!(prepare(
        &fresh,
        "synthetic-client",
        "synthetic-session",
        "synthetic-attempt",
        request("MapSize", Scalar::Text("MAPSIZE_STANDARD".into())),
        NOW
    )
    .is_err());
    assert!(prepare(
        &fresh,
        "synthetic-client",
        "synthetic-session",
        "synthetic-attempt",
        request("GameSpeeds", Scalar::Text("not-in-domain".into())),
        NOW
    )
    .is_err());
    assert!(prepare(
        &fresh,
        "synthetic-client",
        "synthetic-session",
        "synthetic-attempt",
        request("GameSpeeds", Scalar::Text("GAMESPEED_QUICK".into())),
        NOW
    )
    .is_ok());
    assert!(prepare(
        &fresh,
        "synthetic-client",
        "synthetic-session",
        "synthetic-attempt",
        request("GameSpeeds", Scalar::Text("GAMESPEED_QUICK".into())),
        NOW + EDITABLE_MS + 1
    )
    .is_err());
    let mut no_patch = fresh.clone();
    no_patch.capabilities.slot_patch = None;
    assert!(prepare(
        &no_patch,
        "synthetic-client",
        "synthetic-session",
        "synthetic-attempt",
        apply(vec![SlotPatch {
            slot: 0,
            network_id: Some("network-local".into()),
            team: Some(-1),
            leader: None
        }]),
        NOW
    )
    .is_err());
    assert!(prepare(
        &no_patch,
        "synthetic-client",
        "synthetic-session",
        "synthetic-attempt",
        apply(vec![SlotPatch {
            slot: 0,
            network_id: Some("network-local".into()),
            team: Some(0),
            leader: Some("LEADER_GILGAMESH".into())
        }]),
        NOW
    )
    .is_ok());
}

#[test]
fn snapshot_and_unpair_responses_are_recovered_as_completed_commands() {
    let f = Fixture::new();
    let mut c = f.selected();
    let pair = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    f.acknowledge_pair(&pair);
    c.poll_step(NOW, BridgeBudget::default()).unwrap();
    for snapshot_request in [true, false] {
        let request = if snapshot_request {
            BridgeRequest::Snapshot
        } else {
            BridgeRequest::Unpair
        };
        let ticket = c.submit(&auth(), request, NOW).unwrap();
        let mut s = status();
        s["pairing"] = if snapshot_request {
            pairing(1)
        } else {
            Value::Null
        };
        s["last_command_seq"] = json!(ticket.sequence());
        s["last_response"] = json!({"kind":"response","command_seq":ticket.sequence(),"code":if snapshot_request {"snapshot"} else {"unpaired"},"result":if snapshot_request {json!({"snapshot":snapshot(),"snapshot_at_ms":NOW})} else {Value::Null},"context":1,"phase":"lobby","revision":0,"association":if snapshot_request {pairing(1)} else {Value::Null}});
        f.status(s);
        fs::remove_file(f.dir().join("command.json")).unwrap();
        c.poll_step(NOW, BridgeBudget::default()).unwrap();
        assert!(c.outcome(&ticket).unwrap().is_some());
    }
    drop(c);
    assert_eq!(f.client().completed_commands(64).unwrap().len(), 3);
}

// Fully serialized producer-shaped data, including every optional null and the
// stream envelope. Grow only recognized, bounded token fields: no JSON whitespace
// or ignored padding can conceal an envelope/serialization-size regression.
fn complete_boundary_record(bytes: usize) -> BridgeRecord {
    let mut snapshot: Snapshot = serde_json::from_value(snapshot()).unwrap();
    let token_field = |prefix: String| format!("{prefix}{}", "x".repeat(96 - prefix.len()));
    snapshot.settings = (0..128)
        .map(|i| ObservedSetting {
            parameter: token_field(format!("synthetic-parameter-{i:03}-")),
            value: Some(Scalar::Text("x".into())),
        })
        .collect();
    snapshot.slots = (0..64)
        .map(|slot| Slot {
            moving_to: None,
            slot,
            network_id: Some(token_field(format!("network-{slot:02}-"))),
            team: Some(-1),
            leader: Some(token_field(format!("LEADER_SYNTHETIC_{slot:02}_"))),
            civilization: Some(token_field(format!("CIVILIZATION_SYNTHETIC_{slot:02}_"))),
            human: Some(true),
            status: Some(1),
            connected: Some(true),
            ready: Some(false),
        })
        .collect();
    let mut record: BridgeRecord = serde_json::from_value(observation(1, "snapshot")).unwrap();
    let BridgeEvent::Observation { observation } = &mut record.event else {
        unreachable!()
    };
    observation.snapshot = Some(snapshot);
    let base = serde_json::to_vec(&record).unwrap().len();
    assert!(
        base <= bytes,
        "boundary fixture already exceeds its target: {base}"
    );
    let mut remaining = bytes - base;
    let BridgeEvent::Observation { observation } = &mut record.event else {
        unreachable!()
    };
    for setting in &mut observation.snapshot.as_mut().unwrap().settings {
        let add = remaining.min(95);
        setting.value = Some(Scalar::Text("x".repeat(1 + add)));
        remaining -= add;
    }
    assert_eq!(remaining, 0, "target must fit the real producer schema");
    let wire = serde_json::to_vec(&record).unwrap();
    assert_eq!(wire.len(), bytes);
    assert_eq!(BridgeRecord::parse(&wire, STREAM, NOW).unwrap(), record);
    record
}

#[test]
fn complete_48_kib_record_is_delivered_without_loss_at_minimum_poll_budget() {
    let f = Fixture::new();
    let record = complete_boundary_record(48 * 1024);
    let mut wire = serde_json::to_vec(&record).unwrap();
    assert_eq!(wire.len(), 49_152); // Complete JSON envelope; delimiter excluded.
    wire.push(b'\n');
    let boundary = wire.len();
    wire.extend_from_slice(observation(2, "turn").to_string().as_bytes());
    wire.push(b'\n');
    fs::write(f.dir().join("events.jsonl"), &wire).unwrap();
    let budget = BridgeBudget {
        bytes: 64 * 1024,
        lines: 1,
    };
    let mut c = f.selected();
    let step = c.poll_step(NOW, budget).unwrap();
    assert_eq!(step.observations_added, 1);
    assert_eq!(step.lines_read, 1);
    assert!(step.bytes_read <= MAX_STATUS + budget.bytes);
    assert!(step.more_work);
    assert_eq!(step.quality, BridgeQuality::default());
    assert_eq!(
        c.db.query_row("SELECT offset FROM streams WHERE stream=?", [STREAM], |r| r
            .get::<_, i64>(0)
            .map(|n| n as usize))
            .unwrap(),
        boundary
    );
    let batch = c.observations(64).unwrap();
    assert_eq!(batch.observations.len(), 1);
    assert_eq!(batch.observations[0].record(), &record); // No hidden truncation.
    drop(c);
    let mut c = f.client();
    let step = c.poll_step(NOW, budget).unwrap();
    assert_eq!(step.observations_added, 1);
    assert_eq!(step.quality, BridgeQuality::default());
    assert_eq!(
        c.db.query_row("SELECT offset FROM streams WHERE stream=?", [STREAM], |r| r
            .get::<_, i64>(0)
            .map(|n| n as usize))
            .unwrap(),
        wire.len()
    );
    let batch = c.observations(64).unwrap();
    assert_eq!(batch.observations.len(), 2);
    assert_eq!(batch.observations[0].record(), &record);
    assert_eq!(batch.observations[1].record().seq, 2);
}

#[test]
fn complete_record_one_byte_over_limit_is_discarded_with_durable_loss_not_truncated() {
    let f = Fixture::new();
    let record = complete_boundary_record(48 * 1024 + 1);
    let mut wire = serde_json::to_vec(&record).unwrap();
    wire.push(b'\n');
    let rejected_boundary = wire.len();
    wire.extend_from_slice(observation(2, "turn").to_string().as_bytes());
    wire.push(b'\n');
    fs::write(f.dir().join("events.jsonl"), &wire).unwrap();
    let budget = BridgeBudget {
        bytes: 64 * 1024,
        lines: 1,
    };
    let mut c = f.selected();
    let step = c.poll_step(NOW, budget).unwrap();
    assert_eq!(step.observations_added, 0);
    assert_eq!(step.lines_read, 1);
    assert!(step.bytes_read <= MAX_STATUS + budget.bytes);
    assert!(step.more_work);
    assert_eq!(
        step.quality,
        BridgeQuality {
            oversized_lines: 1,
            ..Default::default()
        }
    );
    assert!(c.observations(64).unwrap().observations.is_empty());
    assert_eq!(
        c.db.query_row("SELECT offset FROM streams WHERE stream=?", [STREAM], |r| r
            .get::<_, i64>(0)
            .map(|n| n as usize))
            .unwrap(),
        rejected_boundary
    );
    drop(c);
    let mut c = f.client();
    let step = c.poll_step(NOW, budget).unwrap();
    assert_eq!(step.observations_added, 1);
    assert_eq!(
        step.quality,
        BridgeQuality {
            oversized_lines: 1,
            sequence_gaps: 1,
            ..Default::default()
        }
    );
    let batch = c.observations(64).unwrap();
    assert_eq!(batch.observations.len(), 1);
    assert_eq!(batch.observations[0].record().seq, 2);
    assert_eq!(
        c.db.query_row("SELECT offset FROM streams WHERE stream=?", [STREAM], |r| r
            .get::<_, i64>(0)
            .map(|n| n as usize))
            .unwrap(),
        wire.len()
    );
}

#[test]
fn retained_stream_metadata_is_bounded_restartable_and_does_not_grant_forget_authority() {
    let f = Fixture::new();
    let mut c = f.selected();
    events(&f, &[observation(1, "started"), observation(2, "turn")]);
    c.poll_step(
        NOW,
        BridgeBudget {
            lines: 1,
            ..Default::default()
        },
    )
    .unwrap();
    let ticket = c.submit(&auth(), BridgeRequest::Pair, NOW).unwrap();
    let process = encode(f.process.lock().unwrap().as_ref().unwrap()).unwrap();
    let tx = c.db.transaction().unwrap();
    for i in 0..63 {
        let stream = format!("{}-0123456789abcdef0123456789abcdef", 1000 + i);
        tx.execute(
            "INSERT INTO streams(stream,process) VALUES(?,?)",
            params![stream, process],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    let rows = c.retained_streams("", 64).unwrap();
    assert_eq!(rows.len(), 64);
    let live = rows.iter().find(|r| r.stream == STREAM).unwrap();
    assert_eq!(live.pending_command_seq, Some(ticket.sequence()));
    assert!(live.selected);
    assert!(live.cursor_offset > 0);
    assert!(live.seen_bytes > live.cursor_offset);
    assert_eq!(live.last_sequence, 1);
    assert_eq!(live.inbox_records, 1);
    assert_eq!(live.completed_commands, 0);
    assert!(matches!(
        c.forget_ended_stream(STREAM),
        Err(BridgeError::NotAvailable)
    ));
    assert!(c.outcome(&ticket).unwrap().is_none());
    let mut after = String::new();
    let mut ids = vec![];
    loop {
        let page = c.retained_streams(&after, 7).unwrap();
        assert!(page.len() <= 7);
        if page.is_empty() {
            break;
        }
        after = page.last().unwrap().stream.clone();
        ids.extend(page.into_iter().map(|r| r.stream));
    }
    assert_eq!(
        ids,
        rows.iter().map(|r| r.stream.clone()).collect::<Vec<_>>()
    );
    for limit in [0, 65] {
        assert!(matches!(
            c.retained_streams("", limit),
            Err(BridgeError::InvalidConfiguration)
        ));
    }
    let mut newer = status();
    newer["last_command_seq"] = json!(ticket.sequence() + 1);
    f.status(newer);
    assert!(matches!(
        c.retry_pending(&auth(), NOW),
        Err(BridgeError::PendingCommand)
    ));
    assert!(
        c.retained_streams("", 64)
            .unwrap()
            .iter()
            .find(|r| r.stream == STREAM)
            .unwrap()
            .pending_ambiguous
    );
    drop(c);
    *f.process.lock().unwrap() = None;
    let mut c = f.client();
    let rows = c.retained_streams("", 64).unwrap();
    assert_eq!(
        rows.len(),
        64,
        "ended history remains enumerable without process or filesystem discovery"
    );
    assert_eq!(
        rows.iter()
            .find(|r| r.stream == STREAM)
            .unwrap()
            .pending_command_seq,
        Some(ticket.sequence())
    );
    assert!(
        rows.iter()
            .find(|r| r.stream == STREAM)
            .unwrap()
            .pending_ambiguous
    );
    assert!(matches!(
        c.forget_ended_stream(STREAM),
        Err(BridgeError::RecordsPending)
    ));
    let row = c
        .retained_streams("", 64)
        .unwrap()
        .into_iter()
        .find(|r| r.stream == STREAM)
        .unwrap();
    assert_eq!(row.inbox_records, 1);
    assert_eq!(row.pending_command_seq, Some(ticket.sequence()));
    c.close_ended_process_command().unwrap();
    let row = c
        .retained_streams("", 64)
        .unwrap()
        .into_iter()
        .find(|r| r.stream == STREAM)
        .unwrap();
    assert_eq!(row.pending_command_seq, None);
    assert_eq!(row.completed_commands, 1);
    c.ack_outcome(&ticket).unwrap();
    let batch = c.observations(64).unwrap();
    c.ack_observations(&batch).unwrap();
    c.forget_ended_stream(STREAM).unwrap();
    assert_eq!(c.retained_streams("", 64).unwrap().len(), 63);
}

#[test]
fn selected_process_foreground_uses_verified_identity_not_visibility_or_running_state() {
    let f = Fixture::new();
    *f.foreground.lock().unwrap() = Some(321);
    let mut c = f.client();
    assert_eq!(
        c.selected_process_foreground(),
        None,
        "unselected is not proof"
    );
    let report = c.discover_step(NOW, DiscoveryBudget::default()).unwrap();
    c.select(&report.candidates[0], NOW).unwrap();
    assert_eq!(c.selected_process_foreground(), Some(true));
    *f.foreground.lock().unwrap() = Some(999);
    assert_eq!(c.selected_process_foreground(), Some(false));
    *f.foreground.lock().unwrap() = None;
    assert_eq!(
        c.selected_process_foreground(),
        None,
        "running is not foreground"
    );
    *f.foreground.lock().unwrap() = Some(0);
    assert_eq!(c.selected_process_foreground(), None);
    *f.foreground.lock().unwrap() = Some(321);
    f.process.lock().unwrap().as_mut().unwrap().created_100ns += 1;
    assert_eq!(
        c.selected_process_foreground(),
        None,
        "PID reuse cannot satisfy selected identity"
    );
    assert!(matches!(
        c.read_status(NOW),
        Err(BridgeError::UntrustedProcess)
    ));
    assert_eq!(c.selected_process_foreground(), None);
    *f.process.lock().unwrap() = None;
    assert_eq!(c.selected_process_foreground(), None);
    drop(c);
    let c = f.client();
    assert_eq!(
        c.selected_process_foreground(),
        None,
        "retained DB selection alone is not a verified live handle"
    );
    let expected = ProcessIdentity {
        pid: 321,
        created_100ns: 0,
        executable: f.exe.clone(),
    };
    assert_eq!(
        WindowsProcessVerifier::default().foreground(&expected),
        None,
        "no retained native handle means unavailable without a window query"
    );
}

#[test]
fn own_slot_requires_the_advertised_local_unready_human_and_no_settings() {
    let mut raw = status();
    raw["pairing"] = pairing(1);
    raw["snapshot"]["host"] = json!(false);
    raw["snapshot"]["editable"] = json!(false);
    raw["snapshot"]["slots"][0]["status"] = json!(3);
    raw["capabilities"]["own_slot"] = json!(true);
    raw["capabilities"]["snapshot"] = json!("draft_v1");
    let mut fresh = BridgeStatus::parse(&serde_json::to_vec(&raw).unwrap(), STREAM, NOW).unwrap();
    let request = ApplyRequest {
        expected_context: 1,
        expected_revision: 0,
        revision: 1,
        settings: vec![],
        slots: vec![SlotPatch {
            slot: 0,
            network_id: Some("network-local".into()),
            team: Some(0),
            leader: Some("LEADER_TRAJAN".into()),
        }],
    };
    let submit = |s: &BridgeStatus, a: ApplyRequest| {
        prepare(
            s,
            "synthetic-client",
            "synthetic-session",
            "synthetic-attempt",
            BridgeRequest::OwnSlot(a),
            NOW,
        )
    };
    let operation = serde_json::to_value(submit(&fresh, request.clone()).unwrap()).unwrap();
    assert_eq!(operation["kind"], "own_slot");
    assert!(operation.get("settings").is_none());
    let mut remote = request.clone();
    remote.slots[0].slot = 1;
    remote.slots[0].network_id = Some("network-remote".into());
    assert!(submit(&fresh, remote).is_err());
    let mut extra = request.clone();
    extra.settings.push(Setting {
        parameter: "GameSpeeds".into(),
        value: Scalar::Text("GAMESPEED_QUICK".into()),
    });
    assert!(submit(&fresh, extra).is_err());
    fresh.capabilities.own_slot = false;
    assert!(submit(&fresh, request.clone()).is_err());
    fresh.capabilities.own_slot = true;
    fresh.snapshot.as_mut().unwrap().slots[0].ready = Some(true);
    assert!(submit(&fresh, request).is_err());
}

#[test]
fn a_whole_lobby_may_hold_values_that_only_exist_with_the_new_map() {
    let mut raw = status();
    raw["pairing"] = pairing(1);
    raw["capabilities"]["whole_lobby"] = json!(true);
    let mut fresh = BridgeStatus::parse(&serde_json::to_vec(&raw).unwrap(), STREAM, NOW).unwrap();
    let setting = |parameter: &&str| Setting {
        parameter: (*parameter).into(),
        value: Scalar::Int(1),
    };
    let submit = |s: &BridgeStatus, settings: Vec<Setting>| {
        let request = BridgeRequest::Apply(ApplyRequest {
            expected_context: 1,
            expected_revision: 0,
            revision: 1,
            settings,
            slots: vec![],
        });
        prepare(
            s,
            "synthetic-client",
            "synthetic-session",
            "synthetic-attempt",
            request,
            NOW,
        )
    };
    let all = || SETTINGS.iter().map(setting).collect::<Vec<_>>();
    assert!(submit(&fresh, all()).is_ok());
    assert!(submit(&fresh, vec![setting(&"BBS_RIDGES")]).is_err());
    let mut unknown = all();
    unknown[0].parameter = "SOMETHING_ELSE".into();
    assert!(submit(&fresh, unknown).is_err());
    fresh.capabilities.whole_lobby = false;
    assert!(submit(&fresh, all()).is_err());
    assert!(submit(&fresh, vec![setting(&"Map"), setting(&"BBS_RIDGES")]).is_err());
}

#[test]
fn only_the_local_unready_player_can_move_seats() {
    let mut raw = status();
    raw["pairing"] = pairing(1);
    raw["snapshot"]["host"] = json!(false);
    raw["snapshot"]["editable"] = json!(false);
    raw["snapshot"]["slots"][0]["status"] = json!(3);
    raw["capabilities"]["move_seat"] = json!(true);
    let mut fresh = BridgeStatus::parse(&serde_json::to_vec(&raw).unwrap(), STREAM, NOW).unwrap();
    let request = MoveRequest {
        expected_context: 1,
        expected_revision: 0,
        revision: 1,
        slot: 0,
        network_id: "network-local".into(),
        to: 4,
    };
    let submit = |s: &BridgeStatus, m: MoveRequest| {
        prepare(
            s,
            "synthetic-client",
            "synthetic-session",
            "synthetic-attempt",
            BridgeRequest::MoveSeat(m),
            NOW,
        )
    };
    assert_eq!(
        serde_json::to_value(submit(&fresh, request.clone()).unwrap()).unwrap(),
        json!({"kind":"move_seat","expected_revision":0,"revision":1,"slot":0,"network_id":"network-local","to":4})
    );
    let mut remote = request.clone();
    remote.slot = 1;
    remote.network_id = "network-remote".into();
    assert!(submit(&fresh, remote).is_err());
    fresh.snapshot.as_mut().unwrap().slots[0].ready = Some(true);
    assert!(submit(&fresh, request.clone()).is_err());
    fresh.snapshot.as_mut().unwrap().slots[0].ready = Some(false);
    fresh.capabilities.move_seat = false;
    assert!(submit(&fresh, request.clone()).is_err());
    fresh.capabilities.move_seat = true;
    fresh.pairing = None;
    assert!(submit(&fresh, request).is_err());
}
