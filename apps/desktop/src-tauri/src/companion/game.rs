use super::model::{load, now_ms, persist, CaptureContext, Failure, Result};
use civup_native::bridge::{
    self, ApplyRequest, BridgeBudget, BridgeCandidate, BridgeClient, BridgeConfig, BridgeEvent,
    BridgeRecord, BridgeRequest, BridgeStatus, CommandOutcome, DiscoveryBudget, LifecycleEvent,
    Phase, ResponseResult, Scalar, Setting, WorkerState,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

pub(crate) mod lobby;
mod seats;

pub struct Game {
    lobby: Option<lobby::Setup>,
    links: lobby::Links,
    follow: seats::Follow,
    /// The match whose page is open in the app.
    pub shown: Option<String>,
    pub lobby_failed: bool,
    instance_id: String,
    client: BridgeClient,
    client_id: String,
    pub key: String,
    candidates: Vec<BridgeCandidate>,
    generation: u64,
    search: Option<Vec<BridgeCandidate>>,
    lost: bool,
    search_lost: bool,
    bound: Option<(Option<String>, super::intent::BridgeSelection)>,
    status: Option<BridgeStatus>,
    ended: bool,
    history: History,
    history_file: PathBuf,
    evidence: super::evidence::Evidence,
    cleanup_cursor: String,
    outcomes: Vec<PendingOutcome>,
    reports: super::automatic_report::Journal,
    pub error: Option<Failure>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingOutcome {
    pub key: String,
    pub account_id: String,
    pub attempt_id: String,
    #[serde(alias = "revision")]
    pub attempt_revision: u64,
    #[serde(default)]
    pub slots: Vec<super::model::CaptureSlot>,
    pub settings_revision: u64,
    pub received_at_ms: u64,
    pub record: BridgeRecord,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct History {
    #[serde(default, skip_serializing)]
    outcomes: Vec<PendingOutcome>,
    last_command: Option<Value>,
    quality: Option<bridge::BridgeQuality>,
    #[serde(default)]
    last_observation: Option<(String, u64, u32)>,
    #[serde(default)]
    capture_paused: bool,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Select {
        index: usize,
        generation: u64,
    },
    Pair,
    BindAttempt,
    Unpair,
    Readback,
    Lobby {
        view: String,
        command: lobby::Command,
    },
    Retry,
}
pub fn failure(error: bridge::BridgeError) -> Failure {
    use bridge::BridgeError::*;
    let code = match &error {
        ProcessGone => "bridge_game_closed",
        NotSelected => "bridge_select_game",
        PendingCommand | CommandFileBusy | DeliveryPending(_) => "bridge_pending",
        NotAuthorized => "association_required",
        NotEditable => "bridge_not_editable",
        NotAvailable | Unsupported => "bridge_unavailable",
        StorageFull => "storage_full",
        _ => "bridge_failed",
    };
    Failure::diagnostic(code, error)
}
impl Game {
    pub fn scope_key(executable: &std::path::Path, account: Option<&str>) -> String {
        format!(
            "{}-{}",
            hash(account.unwrap_or("local").as_bytes()),
            hash(executable.as_os_str().to_string_lossy().as_bytes())
        )
    }
    pub fn open(
        executable: PathBuf,
        recorder: &str,
        account: Option<&str>,
        root: PathBuf,
    ) -> Result<Self> {
        let owner = hash(account.unwrap_or("local").as_bytes());
        let executable = executable
            .canonicalize()
            .map_err(|e| Failure::diagnostic("bridge_select_game", e))?;
        let key = Self::scope_key(&executable, account);
        let client_id = format!("{recorder}.{}", &owner[..12]);
        let directory = root.join(&key);
        let config = BridgeConfig::opted_in(executable, client_id.clone()).map_err(failure)?;
        let client = BridgeClient::open(config, directory.clone()).map_err(failure)?;
        let history_file = directory.join("observations.json");
        // Existing but unreadable state is not an empty history. Leave it untouched.
        let mut history = if history_file
            .try_exists()
            .map_err(|e| Failure::diagnostic("storage_failed", e))?
        {
            load::<History>(&history_file, 4 * 1024 * 1024)
                .filter(|h| h.outcomes.len() <= 64)
                .ok_or_else(|| Failure::new("evidence_invalid"))?
        } else {
            History::default()
        };
        let mut evidence = super::evidence::Evidence::open(directory.join("evidence"))?;
        // A failed/live forget or a crash before native deletion is still retained.
        // Missing rows are NOT reconstructed as ended: a reset store proves nothing.
        for retained in client.retained_streams("", 64).map_err(failure)? {
            evidence.preserve_stream(
                &retained,
                &client.quality(&retained.stream).map_err(failure)?,
            )?;
        }
        for outcome in &history.outcomes {
            if Some(outcome.account_id.as_str()) != account
                || outcome
                    .record
                    .association
                    .as_ref()
                    .is_none_or(|p| p.client != client_id || p.attempt != outcome.attempt_id)
            {
                return Err(Failure::new("evidence_invalid"));
            }
            let preserved = evidence.preserve_observation(
                &outcome.record,
                &Some(outcome.clone()),
                outcome.received_at_ms,
            )?;
            if preserved.as_ref() != Some(outcome) {
                return Err(Failure::new("evidence_conflict"));
            }
        }
        if !history.outcomes.is_empty() {
            history.outcomes.clear();
            persist(&history_file, &history)?;
        }
        let mut outcomes = Vec::new();
        for item in evidence.list()? {
            outcomes.extend(evidence.outcomes(&item.id)?);
        }
        outcomes.sort_by_key(|o| o.received_at_ms);
        if outcomes.len() > 64 {
            outcomes.drain(..outcomes.len() - 64);
        }
        let account = account.ok_or_else(|| Failure::new("sign_in_required"))?;
        let mut reports = super::automatic_report::Journal::open_account(account, &root)?;
        for archive in super::evidence::Evidence::sibling_archives(&root, &key)? {
            let archive = super::evidence::Evidence::open(archive)?;
            Self::block_orphan_report_pins(&archive, account, &mut reports)?;
        }
        let mut game = Self {
            lobby: None,
            links: Default::default(),
            follow: Default::default(),
            shown: None,
            lobby_failed: false,
            instance_id: super::intent::opaque_id()?,
            client,
            client_id,
            key,
            candidates: vec![],
            generation: 0,
            search: None,
            lost: false,
            search_lost: false,
            bound: None,
            status: None,
            ended: false,
            history,
            history_file,
            evidence,
            cleanup_cursor: String::new(),
            outcomes,
            reports,
            error: None,
        };
        Self::block_orphan_report_pins(&game.evidence, account, &mut game.reports)?;
        game.reconcile_report_pins()?;
        Ok(game)
    }
    pub fn is_bound(&self, context: &CaptureContext) -> bool {
        context.expires_at > now_ms()
            && !self.history.capture_paused
            && self.status.as_ref().is_some_and(|s| {
                s.active
                    && s.worker == WorkerState::Active
                    && s.context > 0
                    && matches!(s.phase, Phase::Lobby | Phase::Game)
                    && s.snapshot.is_some()
                    && now_ms().saturating_sub(s.snapshot_at_ms) <= 15_000
                    && now_ms().saturating_sub(s.observed_at_ms) <= 15_000
                    && s.pairing.as_ref().is_some_and(|p| {
                        p.client == self.client_id
                            && p.session == context.session_id
                            && Some(p.attempt.as_str()) == context.attempt_id.as_deref()
                            && p.context == s.context
                    })
            })
    }
    /// Saves belong to the linked match unless the connected game shows a different lobby.
    pub fn allows_capture(&self, context: &CaptureContext) -> bool {
        if self.history.capture_paused {
            return false;
        }
        let shows_lobby = self.selection().is_some()
            && self.status.as_ref().is_some_and(|s| {
                matches!(s.phase, Phase::Lobby | Phase::Game) && s.snapshot.is_some()
            });
        !shows_lobby || self.is_bound(context)
    }
    /// Moves our own link from the lobby to the recording once the recording exists.
    pub fn bind_recording(&mut self, context: &CaptureContext) {
        let Some(selected) = self.selection() else {
            return;
        };
        let target = (context.attempt_id.clone(), selected.clone());
        if context.phase.as_deref() != Some("active")
            || context.expires_at <= now_ms()
            || self.history.capture_paused
            || self.bound.as_ref() == Some(&target)
            || self.client.pending_command().map_or(true, |p| p.is_some())
            || self.status.as_ref().is_none_or(|s| {
                !matches!(s.phase, Phase::Lobby | Phase::Game)
                    || s.snapshot.is_none()
                    || s.pending_command_seq.is_some()
                    || s.pairing.as_ref().is_none_or(|p| {
                        p.client != self.client_id
                            || p.session != context.session_id
                            || Some(&p.attempt) == context.attempt_id.as_ref()
                    })
            })
        {
            return;
        }
        self.bound = Some(target);
        if let Err(error) = self.action(Action::BindAttempt, Some(context), Some(&selected)) {
            eprintln!("[companion:bind] {}", error.code);
        }
    }
    /// Looks for running games until one is connected. Finding none is not an error.
    pub fn seek(&mut self) {
        if self.selection().is_none() && self.search.is_none() {
            self.search = Some(Vec::new());
            self.search_lost = false;
        }
    }
    pub fn forget_candidates(&mut self) {
        self.search = None;
        self.lost = false;
        self.show_candidates(Vec::new());
    }
    fn show_candidates(&mut self, mut found: Vec<BridgeCandidate>) {
        found.sort_by(|a, b| a.stream().cmp(b.stream()));
        let streams = |list: &[BridgeCandidate]| {
            list.iter()
                .map(|c| c.stream().to_owned())
                .collect::<Vec<_>>()
        };
        if streams(&found) != streams(&self.candidates) {
            self.generation = self.generation.saturating_add(1);
        }
        self.candidates = found;
    }
    fn search_step(&mut self) -> bool {
        let Some(mut found) = self.search.take() else {
            return false;
        };
        let budget = DiscoveryBudget {
            bytes: 4 * 1024 * 1024,
            ..DiscoveryBudget::default()
        };
        // The folder is missing until the game has run once, so a failure just means nothing is there yet.
        if let Ok(report) = self.client.discover_step(now_ms(), budget) {
            self.search_lost |= report.lost;
            for candidate in report.candidates {
                let status = candidate.status();
                if found.len() < 64
                    && status.active
                    && status.worker == WorkerState::Active
                    && !found.iter().any(|old| old.stream() == candidate.stream())
                {
                    found.push(candidate);
                }
            }
            if report.more_work && found.len() < 64 {
                self.search = Some(found);
                return true;
            }
        }
        self.show_candidates(found);
        self.lost = self.search_lost && self.candidates.is_empty();
        if let [only] = self.candidates.as_slice() {
            if let Ok(status) = self.client.select(only, now_ms()) {
                self.status = Some(status);
                self.ended = false;
            }
        }
        false
    }
    pub fn discovery_scope(&self) -> (String, u64) {
        (self.instance_id.clone(), self.generation)
    }
    pub fn selection(&self) -> Option<super::intent::BridgeSelection> {
        self.status
            .as_ref()
            .filter(|s| {
                s.active
                    && s.worker == WorkerState::Active
                    && now_ms().saturating_sub(s.observed_at_ms) <= 15_000
            })
            .map(|s| super::intent::BridgeSelection {
                instance: self.instance_id.clone(),
                stream: s.stream.clone(),
                context: s.context,
            })
    }
    pub fn validate_selection(&mut self, expected: &super::intent::BridgeSelection) -> Result<()> {
        self.status = Some(self.client.read_status(now_ms()).map_err(failure)?);
        if self.selection().as_ref() != Some(expected) {
            return Err(Failure::new("association_changed"));
        }
        Ok(())
    }
    pub fn action(
        &mut self,
        action: Action,
        context: Option<&CaptureContext>,
        selected: Option<&super::intent::BridgeSelection>,
    ) -> Result<()> {
        match action {
            Action::Select { index, generation } => {
                if generation != self.generation {
                    return Err(Failure::new("bridge_select_game"));
                }
                let candidate = self
                    .candidates
                    .get(index)
                    .ok_or_else(|| Failure::new("bridge_select_game"))?;
                self.status = Some(self.client.select(candidate, now_ms()).map_err(failure)?);
                self.ended = false;
                return Ok(());
            }
            _ => {}
        }
        let context = context.ok_or_else(|| Failure::new("association_required"))?;
        let auth = context.association()?;
        if context.expires_at <= now_ms() {
            return Err(Failure::new("association_required"));
        }
        if matches!(action, Action::Retry) {
            self.client
                .retry_pending(&auth, now_ms())
                .map_err(failure)?;
            return Ok(());
        }
        let selected = selected
            .filter(|s| s.instance == self.instance_id)
            .ok_or_else(|| Failure::new("association_changed"))?;
        let unpair = matches!(action, Action::Unpair);
        let request = match action {
            Action::Pair => BridgeRequest::Pair,
            Action::BindAttempt => BridgeRequest::BindAttempt,
            Action::Unpair => BridgeRequest::Unpair,
            Action::Readback => BridgeRequest::Snapshot,
            _ => return Err(Failure::new("bridge_failed")),
        };
        let result = self.client.submit_for_selection(
            &auth,
            &selected.stream,
            selected.context,
            request,
            now_ms(),
        );
        // A rejected stale selection has no local pause side effect. A durably
        // queued unpair still pauses capture even if publication is uncertain.
        if unpair
            && (result.is_ok() || matches!(&result, Err(bridge::BridgeError::DeliveryPending(_))))
        {
            self.history.capture_paused = true;
            persist(&self.history_file, &self.history)?;
        }
        result.map(|_| ()).map_err(|error| {
            if matches!(error, bridge::BridgeError::NotAvailable) {
                Failure::new("association_changed")
            } else {
                failure(error)
            }
        })
    }
    pub fn tick(&mut self, context: Option<&CaptureContext>) -> bool {
        match self.step(context) {
            Ok(more) => more,
            Err(error) => {
                self.error = Some(error);
                false
            }
        }
    }
    fn step(&mut self, context: Option<&CaptureContext>) -> Result<bool> {
        // The inbox/outcome queues are independent of selected-process polling.
        // Recover them even with no selected game or an unavailable status file.
        let drained = self.drain_evidence(context);
        // Backpressure on one unread stream must not starve independent native
        // cleanup. Both operations are bounded; unread data still forbids forget.
        let cleanup = self.cleanup_stream();
        let searching = self.search_step();
        let mut more = drained? | searching;
        cleanup?;
        let step = match self.client.poll_step(now_ms(), BridgeBudget::default()) {
            Ok(step) => step,
            Err(bridge::BridgeError::NotSelected) => {
                self.status = None;
                self.error = None;
                return Ok(more);
            }
            Err(bridge::BridgeError::ProcessGone) => {
                self.ended = true;
                self.status = None;
                self.error = None;
                if self.client.pending_command().map_err(failure)?.is_some() {
                    self.client.close_ended_process_command().map_err(failure)?;
                }
                self.drain_evidence(context)?;
                return Ok(more);
            }
            Err(error) => {
                self.status = None;
                // Without a readable status the game is still starting, loading or gone.
                if self.client.read_status(now_ms()).is_err() {
                    self.error = None;
                    return Ok(more);
                }
                return Err(failure(error));
            }
        };
        self.ended = false;
        self.lost = step.status.worker == WorkerState::Stopped;
        self.error = None;
        more |= step.more_work;
        let quality_changed = self.history.quality.as_ref() != Some(&step.quality);
        self.history.quality = Some(step.quality);
        self.observe_seats(&step.status);
        self.status = Some(step.status);
        if quality_changed {
            persist(&self.history_file, &self.history)?;
        }
        more |= self.drain_evidence(context)?;
        Ok(more)
    }
    fn drain_evidence(&mut self, context: Option<&CaptureContext>) -> Result<bool> {
        let observations = self.save_observations(context);
        let commands = self.save_outcomes();
        Ok(observations? | commands?)
    }
    fn pending_outcome(
        &self,
        record: &BridgeRecord,
        context: Option<&CaptureContext>,
    ) -> Option<PendingOutcome> {
        let BridgeEvent::Observation { observation } = &record.event else {
            return None;
        };
        if !matches!(
            observation.event,
            LifecycleEvent::Victory | LifecycleEvent::MphConcede
        ) {
            return None;
        }
        let context = context.filter(|c| c.expires_at > now_ms())?;
        let pairing = record.association.as_ref()?;
        if pairing.client != self.client_id
            || pairing.session != context.session_id
            || Some(pairing.attempt.as_str()) != context.attempt_id.as_deref()
            || pairing.context != record.context
        {
            return None;
        }
        Some(PendingOutcome {
            key: hash(
                &serde_json::to_vec(&(record.stream.as_str(), record.seq, record.context)).ok()?,
            ),
            account_id: context.account_id.clone()?,
            attempt_id: context.attempt_id.clone()?,
            attempt_revision: context.revision?,
            settings_revision: context.settings_revision?,
            slots: context.slots.clone(),
            received_at_ms: now_ms(),
            record: record.clone(),
        })
    }
    fn save_observations(&mut self, context: Option<&CaptureContext>) -> Result<bool> {
        for _ in 0..32 {
            // ACK one exact native receipt after its durable archive write. A
            // later full-quota record cannot strand an already-preserved prefix.
            let batch = self.client.observations(1).map_err(failure)?;
            let Some(stored) = batch.observations.first() else {
                return Ok(false);
            };
            let record = stored.record();
            let pending = self.pending_outcome(record, context);
            // Preserve every typed observation, including unmatched/unassociated records.
            // Replays return the original immutable pin, never today's match context.
            if let Some(pending) = self
                .evidence
                .preserve_observation(record, &pending, now_ms())?
            {
                if !self.outcomes.iter().any(|o| o.key == pending.key) {
                    if self.outcomes.len() >= 64 {
                        self.outcomes.remove(0);
                    }
                    self.outcomes.push(pending);
                }
            }
            self.history.last_observation =
                Some((record.stream.clone(), record.seq, record.context));
            persist(&self.history_file, &self.history)?;
            self.client.ack_observations(&batch).map_err(failure)?;
        }
        Ok(true)
    }
    fn save_outcomes(&mut self) -> Result<bool> {
        if self.client.pending_command().map_err(failure)?.is_some() {
            match self.client.close_ended_process_command() {
                Ok(_)
                | Err(
                    bridge::BridgeError::PendingCommand
                    | bridge::BridgeError::UntrustedProcess
                    | bridge::BridgeError::Io(_),
                ) => {}
                Err(error) => return Err(failure(error)),
            }
        }
        let completed_commands = self.client.completed_commands(16).map_err(failure)?;
        for completed in &completed_commands {
            self.evidence.preserve_command(completed, now_ms())?;
            self.history.last_command = Some(match &completed.outcome {
                CommandOutcome::ProcessEndedUnconfirmed => {
                    json!({"code":"unconfirmed","differences":[]})
                }
                CommandOutcome::Acknowledged(response) => {
                    if response.code == bridge::ResponseCode::Paired {
                        self.history.capture_paused = false;
                    }
                    if response.code == bridge::ResponseCode::Unpaired {
                        self.history.capture_paused = true;
                    }
                    let (code, fields) = match &response.result {
                        Some(ResponseResult::Applied(applied)) => (
                            serde_json::to_value(&applied.code).unwrap_or(Value::Null),
                            applied
                                .differences
                                .iter()
                                .map(|d| safe_field(&d.field))
                                .collect::<Vec<_>>(),
                        ),
                        _ => (
                            serde_json::to_value(&response.code).unwrap_or(Value::Null),
                            vec![],
                        ),
                    };
                    json!({"code":code,"differences":fields})
                }
            });
            persist(&self.history_file, &self.history)?;
            self.client
                .ack_outcome(&completed.ticket)
                .map_err(failure)?;
        }
        Ok(completed_commands.len() == 16)
    }
    fn cleanup_stream(&mut self) -> Result<()> {
        // One retained stream per ordinary actor step; native alone proves process end.
        let retained = self
            .client
            .retained_streams(&self.cleanup_cursor, 1)
            .map_err(failure)?;
        let Some(retained) = retained.first() else {
            self.cleanup_cursor.clear();
            return Ok(());
        };
        self.cleanup_cursor = retained.stream.clone();
        if retained.inbox_records > 0
            || retained.completed_commands > 0
            || retained.pending_command_seq.is_some()
            || retained.pending_ambiguous
        {
            return Ok(());
        }
        let quality = self.client.quality(&retained.stream).map_err(failure)?;
        match self.client.forget_ended_stream(&retained.stream) {
            Ok(()) => {
                self.evidence.finish_stream(retained, &quality)?;
                if retained.selected {
                    self.status = None;
                    self.ended = true;
                }
            }
            Err(error) => {
                if !matches!(
                    error,
                    bridge::BridgeError::NotAvailable
                        | bridge::BridgeError::UntrustedProcess
                        | bridge::BridgeError::RecordsPending
                        | bridge::BridgeError::Io(_)
                ) {
                    return Err(failure(error));
                }
            }
        }
        // Never infer end from missing status/age or an absent row after a store reset.
        Ok(())
    }
    pub fn history_scope(&self) -> String {
        self.instance_id.clone()
    }
    fn block_orphan_report_pins(
        evidence: &super::evidence::Evidence,
        owner: &str,
        reports: &mut super::automatic_report::Journal,
    ) -> Result<()> {
        for item in evidence
            .list()?
            .into_iter()
            .filter(|m| m.report_pinned)
            .collect::<Vec<_>>()
        {
            let outcomes = evidence.outcomes(&item.id)?;
            if outcomes.is_empty() {
                return Err(Failure::new("automatic_result_recovery"));
            }
            for pending in outcomes {
                let association = pending
                    .record
                    .association
                    .as_ref()
                    .filter(|p| pending.account_id == owner && p.attempt == pending.attempt_id)
                    .ok_or_else(|| Failure::new("automatic_result_recovery"))?;
                if !reports.known_attempt_evidence(
                    &item.id,
                    &association.session,
                    &pending.attempt_id,
                ) {
                    reports.block_orphan_attempt(&association.session, &pending.attempt_id)?;
                }
            }
        }
        Ok(())
    }
    fn reconcile_report_pins(&mut self) -> Result<()> {
        let metadata = self.evidence.list()?;
        // The account-wide journal may refer to another executable's archive.
        // Absence here never authorizes deleting its receipt or releasing a pin.
        let ids = metadata
            .into_iter()
            .filter(|m| {
                m.report_pinned
                    && !self.reports.pending_evidence(&m.id)
                    && self.reports.resolved().any(|r| r.evidence_id == m.id)
            })
            .map(|m| m.id)
            .collect::<Vec<_>>();
        for id in ids {
            // One process stream can span more than one approved attempt. A
            // resolved receipt for A cannot release an unknown pin for B.
            if self.evidence.outcomes(&id)?.iter().all(|pending| {
                pending.record.association.as_ref().is_some_and(|p| {
                    self.reports
                        .known_attempt_evidence(&id, &p.session, &pending.attempt_id)
                })
            }) {
                self.evidence.set_report_pin(&id, false)?;
            }
        }
        Ok(())
    }
    pub fn report_plan(
        &mut self,
        player: &str,
        context: Option<&CaptureContext>,
    ) -> Result<Option<super::automatic_report::Plan>> {
        use super::automatic_report::{Plan, Work};
        if let Some(receipt) = self.reports.next(player)? {
            return Ok(Some(Plan {
                scope: self.history_scope(),
                work: Work::Retry(Box::new(receipt)),
            }));
        }
        let owner = self.reports.owner().to_owned();
        Self::block_orphan_report_pins(&self.evidence, &owner, &mut self.reports)?;
        self.reconcile_report_pins()?;
        let Some(context) = context.filter(|c| c.phase.as_deref() == Some("active")) else {
            return Ok(None);
        };
        let Some(attempt) = context.attempt_id.as_deref() else {
            return Ok(None);
        };
        if self
            .reports
            .seen_attempt(player, &context.session_id, attempt)
        {
            return Ok(None);
        }
        let history = self.evidence.list()?;
        for item in history
            .into_iter()
            .filter(|m| m.typed_outcomes > 0 && !m.report_pinned)
        {
            for pending in self.evidence.outcomes(&item.id)? {
                if pending.account_id != context.account_id.as_deref().unwrap_or("")
                    || pending.attempt_id != attempt
                    || pending.record.association.as_ref().is_none_or(|p| {
                        p.session != context.session_id || p.client != self.client_id
                    })
                {
                    continue;
                }
                // Fresh authority and the exact builder are rechecked after HTTP.
                if super::automatic_request::build(
                    &pending,
                    context,
                    &self.client_id,
                    0,
                    "a".repeat(64),
                )
                .is_none()
                {
                    continue;
                }
                return Ok(Some(Plan {
                    scope: self.history_scope(),
                    work: Work::New {
                        evidence_id: item.id,
                        pending: Box::new(pending),
                    },
                }));
            }
        }
        Ok(None)
    }
    pub fn prepare_report(
        &mut self,
        owner: &str,
        player: &str,
        input: super::automatic_report::Preparation,
    ) -> Result<Option<super::automatic_report::Receipt>> {
        let super::automatic_report::Preparation {
            evidence_id,
            pending,
            fresh,
            revision,
        } = input;
        if !self.evidence.outcomes(&evidence_id)?.contains(&pending) {
            return Err(Failure::new("automatic_result_recovery"));
        }
        let Some(request) = super::automatic_request::build(
            &pending,
            &fresh,
            &self.client_id,
            revision,
            super::intent::opaque_id()?,
        ) else {
            return Ok(None);
        };
        let id = evidence_id.clone();
        let receipt = self.reports.prepare(super::automatic_report::Receipt {
            owner: owner.into(),
            player: player.into(),
            session: fresh.session_id,
            attempt: fresh
                .attempt_id
                .ok_or_else(|| Failure::new("association_changed"))?,
            evidence_id,
            request,
            state: super::automatic_report::State::Prepared,
            accepted_at: None,
            applied_at: None,
            rejected_status: None,
        })?;
        // Both the full original request and its account-wide attempt guard are
        // durable before pinning or sending. A pin without a receipt is not normal
        // crash recovery and cannot be used to manufacture a new operation.
        self.evidence.set_report_pin(&id, true)?;
        Ok(Some(receipt))
    }
    pub fn release_report_candidate(&mut self, id: &str) -> Result<()> {
        if !self.reports.pending_evidence(id) {
            self.evidence.set_report_pin(id, false)?;
        }
        Ok(())
    }
    pub fn report_response(
        &mut self,
        receipt: &super::automatic_report::Receipt,
        status: u16,
        body: &Value,
    ) -> Result<super::automatic_report::State> {
        let saved = self.reports.response(receipt, status, body)?;
        self.reconcile_report_pins()?;
        Ok(saved.state)
    }
    /// How each recorded game ended, including games outside CivUp.
    pub fn endings(&self) -> Vec<Value> {
        self.evidence.records().filter_map(ending).collect()
    }
    /// What this computer saw of the match's latest attempt, by any of the match's IDs.
    pub fn match_recording(&self, sessions: &[String]) -> Option<Value> {
        let attempt = |r: &BridgeRecord| {
            r.association
                .as_ref()
                .filter(|p| sessions.contains(&p.session))
                .map(|p| p.attempt.clone())
        };
        let mut records: Vec<_> = self
            .evidence
            .records()
            .filter(|r| matches!(r.phase, Phase::Game | Phase::Unavailable))
            .filter(|r| attempt(r).is_some())
            .collect();
        records.sort_by_key(|r| r.observed_at_ms);
        let last = *records.last()?;
        let latest = attempt(last);
        records.retain(|r| attempt(r) == latest);
        let (mut turn, mut lost): (Option<i32>, bool) = (None, false);
        for record in &records {
            if let BridgeEvent::Observation { observation } = &record.event {
                turn = turn.max(observation.snapshot.as_ref().and_then(|s| s.turn));
                lost |= observation.event == LifecycleEvent::Unavailable;
            }
        }
        let endings: Vec<_> = records.iter().filter_map(|r| ending(r)).collect();
        let shown = endings
            .iter()
            .rfind(|e| e["concession"] == false)
            .or(endings.last());
        Some(json!({
            "ending": shown,
            "at": last.observed_at_ms,
            "turn": turn,
            "complete": !lost && self.complete(&last.stream),
        }))
    }
    /// `science-0-2` for a victory by slots 0 and 2. `concession` when followed to the end without one.
    pub fn match_ending(&self, session: &str, attempt: &str, last_turn: i64) -> Option<String> {
        let observed: Vec<_> = self
            .evidence
            .records()
            .filter(|r| {
                matches!(r.phase, Phase::Game | Phase::Unavailable)
                    && r.association
                        .as_ref()
                        .is_some_and(|p| p.session == session && p.attempt == attempt)
            })
            .filter_map(|r| match &r.event {
                BridgeEvent::Observation { observation } => Some((r, observation)),
                _ => None,
            })
            .collect();
        if let Some((_, victory)) = observed
            .iter()
            .filter(|(_, o)| o.event == LifecycleEvent::Victory)
            .max_by_key(|(r, _)| r.observed_at_ms)
        {
            let kind = super::automatic_request::VictoryType::from_engine(
                victory.victory_type.as_deref()?,
            )?;
            let mut ending = serde_json::to_value(kind).ok()?.as_str()?.to_owned();
            let slots = victory.snapshot.iter().flat_map(|s| &s.slots);
            for slot in slots.filter(|s| s.team.is_some_and(|t| t >= 0) && s.team == victory.team) {
                ending.push_str(&format!("-{}", slot.slot));
            }
            return Some(ending);
        }
        let conceded = observed
            .iter()
            .any(|(_, o)| o.event == LifecycleEvent::MphConcede);
        let followed = observed.iter().any(|(r, o)| {
            o.snapshot
                .as_ref()
                .and_then(|s| s.turn)
                .is_some_and(|turn| i64::from(turn) >= last_turn)
                && self.complete(&r.stream)
        }) && !observed
            .iter()
            .any(|(_, o)| o.event == LifecycleEvent::Unavailable);
        (conceded || followed).then(|| "concession".into())
    }
    /// Whether everything the game reported in this stream was read.
    fn complete(&self, stream: &str) -> bool {
        let quality = self.client.quality(stream).ok();
        quality.as_ref().or(self.evidence.quality(stream)) == Some(&Default::default())
    }
    pub fn export_history(&self, id: &str) -> Result<super::evidence::EvidenceExport> {
        self.evidence.export(id)
    }
    pub fn remove_history(&mut self, id: &str) -> Result<()> {
        let stream = self.evidence.stream(id)?;
        self.reports.can_remove_evidence(id)?;
        self.evidence.remove(id)?;
        self.reports.remove_resolved_evidence(&[id.to_owned()])?;
        self.outcomes.retain(|o| o.record.stream != stream);
        Ok(())
    }
    pub fn discard_history(&mut self, id: &str) -> Result<()> {
        let stream = self.evidence.stream(id)?;
        self.reports.can_remove_evidence(id)?;
        self.evidence.discard_contents(id)?;
        // No stale view or in-flight candidate may report locally discarded data.
        self.outcomes.retain(|o| o.record.stream != stream);
        self.reports.remove_resolved_evidence(&[id.to_owned()])?;
        Ok(())
    }
    pub fn state(&self, context: Option<&CaptureContext>) -> Value {
        let status = self
            .status
            .as_ref()
            .filter(|s| now_ms().saturating_sub(s.observed_at_ms) <= 15_000);
        let snapshot = status.and_then(|s| {
            s.snapshot
                .as_ref()
                .filter(|_| now_ms().saturating_sub(s.snapshot_at_ms) <= 15_000)
        });
        let editable = status.is_some_and(|s| {
            s.active
                && s.worker == WorkerState::Active
                && s.phase == Phase::Lobby
                && now_ms().saturating_sub(s.snapshot_at_ms) <= bridge::EDITABLE_MS
        }) && snapshot
            .is_some_and(|s| s.host && s.editable && s.in_session && !s.truncated);
        let observed = if status.is_some_and(|s| s.phase == Phase::Lobby) {
            snapshot
                .map(|s| {
                    s.settings
                        .iter()
                        .filter_map(|setting| {
                            field(&setting.parameter).map(|field| {
                                let value = if setting.parameter == "NoBarbarians" {
                                    match &setting.value {
                                        Some(Scalar::Bool(v)) => Some(Scalar::Bool(!v)),
                                        _ => None,
                                    }
                                } else {
                                    setting.value.clone()
                                };
                                json!({"field":field,"value":value})
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        } else {
            vec![]
        };
        let result=self.history.last_command.as_ref().map(|r|json!({"code":r["code"].as_str().filter(|c|[
            "paired","unpaired","snapshot","executed","expired","stale_context","not_paired","already_paired","attempt_unbound","stale_revision",
            "not_editable","context_unavailable","applied","partial","rejected","error","unconfirmed"].contains(c)).unwrap_or("unconfirmed"),
            "differences":r["differences"].as_array().map(|fields|fields.iter().filter_map(|v|v.as_str()).filter(|v|[
                "speed","startingEra","cityStateCount","barbarians","scoreVictory","scienceVictory","dominationVictory","cultureVictory","diplomaticVictory","religiousVictory","other"].contains(v)).take(48).collect::<Vec<_>>()).unwrap_or_default()}));
        let observed_slots = if self.selection().is_some()
            && status.is_some_and(|s| s.phase == Phase::Lobby)
        {
            snapshot.filter(|snapshot|!snapshot.truncated).map(|snapshot|snapshot.slots.iter().filter(|slot|slot.slot<=61).take(62).map(|slot|json!({"slot":slot.slot,"team":slot.team.filter(|team|(-1..=63).contains(team)),"human":slot.human,"leader":slot.leader.as_deref().filter(|leader|leader.starts_with("LEADER_") && leader.len()<=128 && leader.bytes().all(|b|b.is_ascii_uppercase() || b.is_ascii_digit() || b==b'_'))})).collect::<Vec<_>>()).unwrap_or_default()
        } else {
            Vec::new()
        };
        json!({"enabled":true,"connected":status.is_some_and(|s|s.active && s.worker==WorkerState::Active),"gameRunning":if self.ended {Some(false)} else {status.map(|_|true)},
            "gameForeground":self.client.selected_process_foreground(),
            "observedSlots":observed_slots,
            "lobbyAvailable":status.is_some_and(|s|s.phase==Phase::Lobby && s.capabilities.snapshot=="draft_v1") && snapshot.is_some_and(|s|s.in_session&&!s.truncated),
            "lobby":status.and_then(|st|snapshot.and_then(|s|self.lobby_view(st,s,context))),
            "phase":status.map(|s|s.phase),"worker":status.map(|s|s.worker),"dllVersion":status.map(|s|&s.dll_version),"gameBuild":status.and_then(|s|s.game_build.as_ref()),
            "host":snapshot.map(|s|s.host),"editable":editable,"paused":snapshot.and_then(|s|s.paused),"turn":snapshot.and_then(|s|s.turn),
            "context":status.map(|s|s.context),"engineRevision":status.map(|s|s.revision),"bound":context.is_some_and(|c|self.is_bound(c)),
            "serverSettingsRevision":context.filter(|c|self.is_bound(c)).and_then(|c|c.settings_revision),"observedAt":status.filter(|_|snapshot.is_some()).map(|s|s.snapshot_at_ms),
            "paired":status.is_some_and(|s|s.pairing.is_some()),"owned":status.is_some_and(|s|s.pairing.as_ref().is_some_and(|p|p.client==self.client_id)),
            "slotPatchSupported":status.is_some_and(|s|s.capabilities.supports_slot_patches()),"steamLobbySupported":false,
            "pending":self.client.pending_command().ok().flatten().is_some(),"result":result,"observedSettings":observed,
            "quality":self.history.quality,"pendingResults":self.outcomes.len(),"error":self.error,
            "history":self.evidence.list().ok().map(|items|items.into_iter().map(|mut item|{item.report_pinned |= self.reports.pending_evidence(&item.id);item}).collect::<Vec<_>>()),
            "automaticResult":self.reports.summary(context),
            "completeResults":context.map_or(0,|c|self.outcomes.iter().filter(|o|placements(o,c).is_some()).count()),
            "lost":self.lost,"discoveryGeneration":self.generation,
            "candidates":self.candidates.iter().enumerate().map(|(index,c)|json!({"index":index,"backend":c.status().backend,"phase":c.status().phase,"dllVersion":c.status().dll_version})).collect::<Vec<_>>()})
    }
}
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn ending(record: &BridgeRecord) -> Option<Value> {
    let BridgeEvent::Observation { observation } = &record.event else {
        return None;
    };
    if !matches!(
        observation.event,
        LifecycleEvent::Victory | LifecycleEvent::MphConcede
    ) {
        return None;
    }
    let snapshot = observation.snapshot.as_ref()?;
    let slots: Vec<_> = snapshot
        .slots
        .iter()
        .map(|s| json!({"slot": s.slot, "team": s.team, "leader": s.leader}))
        .collect();
    Some(json!({
        "at": record.observed_at_ms,
        "turn": snapshot.turn,
        "concession": observation.event == LifecycleEvent::MphConcede,
        "victoryType": observation.victory_type,
        "player": observation.player,
        "team": observation.team,
        "losingTeam": observation.losing_team,
        "winningTeam": observation.winning_team,
        "slots": slots,
    }))
}
fn field(parameter: &str) -> Option<&'static str> {
    Some(match parameter {
        "GameSpeeds" => "speed",
        "GameStartEra" => "startingEra",
        "CityStateCount" => "cityStateCount",
        "NoBarbarians" => "barbarians",
        "VICTORY_SCORE" => "scoreVictory",
        "VICTORY_TECHNOLOGY" => "scienceVictory",
        "VICTORY_CONQUEST" => "dominationVictory",
        "VICTORY_CULTURE" => "cultureVictory",
        "VICTORY_DIPLOMATIC" => "diplomaticVictory",
        "VICTORY_RELIGIOUS" => "religiousVictory",
        _ => return None,
    })
}
fn safe_field(parameter: &str) -> &str {
    field(parameter).unwrap_or("other")
}
/// Complete two-sided placements only. Winner-only FFA and None teams remain manual.
pub fn placements(pending: &PendingOutcome, fresh: &CaptureContext) -> Option<Vec<(String, u8)>> {
    let r = &pending.record;
    if fresh.account_id.as_deref() != Some(pending.account_id.as_str())
        || fresh.attempt_id.as_deref() != Some(pending.attempt_id.as_str())
        || fresh.revision != Some(pending.attempt_revision)
        || fresh.settings_revision != Some(pending.settings_revision)
        || fresh.phase.as_deref() != Some("active")
        || fresh.expires_at <= now_ms()
        || r.observed_at_ms > pending.received_at_ms
        || pending.received_at_ms.saturating_sub(r.observed_at_ms) > 15_000
    {
        return None;
    }
    if pending.slots.len() != fresh.slots.len()
        || pending.slots.iter().any(|old| !fresh.slots.contains(old))
    {
        return None;
    }
    let pair = r.association.as_ref()?;
    if pair.session != fresh.session_id
        || Some(pair.attempt.as_str()) != fresh.attempt_id.as_deref()
        || pair.context != r.context
        || r.phase != Phase::Game
    {
        return None;
    }
    let BridgeEvent::Observation { observation: o } = &r.event else {
        return None;
    };
    let s = o.snapshot.as_ref()?;
    if !s.host
        || s.local_player.is_none()
        || s.local_player != s.host_player
        || s.truncated
        || !(2..=12).contains(&fresh.slots.len())
    {
        return None;
    }
    for (i, p) in fresh.slots.iter().enumerate() {
        if fresh.slots[..i]
            .iter()
            .any(|old| old.slot == p.slot || old.player_id == p.player_id)
        {
            return None;
        }
    }
    let teams: std::collections::BTreeSet<_> = fresh.slots.iter().map(|p| p.team).collect();
    if teams.len() != 2 || teams.iter().any(|t| t.is_none_or(|t| t < 0)) {
        return None;
    }
    for p in &fresh.slots {
        if !s.slots.iter().any(|observed| {
            observed.slot == p.slot && observed.team == p.team && observed.human == Some(true)
        }) {
            return None;
        }
    }
    if s.slots.iter().any(|observed| {
        observed.human == Some(true) && !fresh.slots.iter().any(|p| p.slot == observed.slot)
    }) {
        return None;
    }
    let winner = match o.event {
        LifecycleEvent::Victory => o.team?,
        LifecycleEvent::MphConcede => o.winning_team?,
        _ => return None,
    };
    if !teams.contains(&Some(winner)) {
        return None;
    }
    if o.event == LifecycleEvent::MphConcede
        && (o.losing_team.is_none()
            || o.losing_team == Some(winner)
            || !teams.contains(&o.losing_team))
    {
        return None;
    }
    Some(
        fresh
            .slots
            .iter()
            .map(|p| {
                (
                    p.player_id.clone(),
                    if p.team == Some(winner) { 1 } else { 2 },
                )
            })
            .collect(),
    )
}

#[cfg(test)]
#[path = "lobby_watch_tests.rs"]
mod lobby_watch_tests;
#[cfg(test)]
#[path = "game_tests.rs"]
mod tests;

#[cfg(test)]
pub(super) fn fixture(root: &std::path::Path) -> Game {
    let executable = root.join("CivilizationVI.exe");
    std::fs::write(&executable, b"synthetic").unwrap();
    let mut game = Game::open(
        executable,
        "companion-synthetic",
        Some("account-a"),
        root.join("bridge"),
    )
    .unwrap();
    game.status = Some(tests::status());
    game
}

#[cfg(test)]
pub(super) fn automatic_fixture(root: &std::path::Path) -> (Game, CaptureContext) {
    let mut game = fixture(root);
    let context = tests::context();
    if game.evidence.list().unwrap().is_empty() {
        // Trusted synthetic native inputs only, not a simulated server approval.
        // Combined workflow tests must create the attempt through the real API.
        let mut pending = tests::outcome();
        pending.record.stream = format!("{}-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", u32::MAX);
        pending.record.association.as_mut().unwrap().client = game.client_id.clone();
        if let BridgeEvent::Observation { observation } = &mut pending.record.event {
            observation.victory_type = Some("VICTORY_TECHNOLOGY".into());
        }
        tests::seed_stream(&game, &pending.record.stream, u32::MAX);
        let pending = game
            .evidence
            .preserve_observation(
                &pending.record,
                &Some(pending.clone()),
                pending.received_at_ms,
            )
            .unwrap()
            .unwrap();
        game.outcomes.push(pending);
        game.cleanup_stream().unwrap();
    }
    (game, context)
}
