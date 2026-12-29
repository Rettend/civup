//! Native-owned first-result receipts. No credentials or caller-supplied paths.
use super::automatic_request::AutomaticRequest;
use super::model::{valid_id, CaptureContext, Failure, Result};
#[path = "automatic_report_staging.rs"]
mod staging;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use staging::persist;
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_RECEIPT_BYTES: u64 = 64 * 1024;
const MAX_DECISIONS: usize = 4096;
const MAX_DECISION_BYTES: u64 = 4 * 1024 * 1024;
const SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Receipt {
    pub owner: String,
    pub player: String,
    pub session: String,
    pub attempt: String,
    pub evidence_id: String,
    pub request: AutomaticRequest,
    pub state: State,
    pub accepted_at: Option<u64>,
    pub applied_at: Option<u64>,
    pub rejected_status: Option<u16>,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum State {
    Prepared,
    Accepted,
    Completed,
    Rejected,
}
impl Receipt {
    pub fn pending(&self) -> bool {
        matches!(self.state, State::Prepared | State::Accepted)
    }
    fn validate(&self, owner: &str) -> Result<()> {
        let valid_time = |time: u64| time <= SAFE_INTEGER;
        if self.owner != owner
            || !valid_id(&self.owner)
            || !valid_id(&self.player)
            || !valid_id(&self.session)
            || !valid_id(&self.attempt)
            || !super::receipt_store::valid_id(&self.evidence_id)
            || !super::receipt_store::valid_id(&self.request.request_id)
            || self.request.expected_version > SAFE_INTEGER
            || self.request.expected_revision > SAFE_INTEGER
            || self.request.attempt_revision > SAFE_INTEGER
            || self.accepted_at.is_some_and(|t| !valid_time(t))
            || self.applied_at.is_some_and(|t| !valid_time(t))
            || match self.state {
                State::Prepared => {
                    self.accepted_at.is_some()
                        || self.applied_at.is_some()
                        || self.rejected_status.is_some()
                }
                State::Accepted => {
                    self.accepted_at.is_none()
                        || self.applied_at.is_some()
                        || self.rejected_status.is_some()
                }
                State::Completed => {
                    self.accepted_at.is_none()
                        || self.applied_at.is_none()
                        || self.applied_at < self.accepted_at
                        || self.rejected_status.is_some()
                }
                State::Rejected => {
                    self.accepted_at.is_some()
                        || self.applied_at.is_some()
                        || !self
                            .rejected_status
                            .is_some_and(|s| matches!(s, 400 | 403 | 409 | 413 | 422))
                }
            }
        {
            return Err(Failure::new("automatic_result_recovery"));
        }
        Ok(())
    }
    fn same_request(&self, other: &Self) -> bool {
        self.owner == other.owner
            && self.player == other.player
            && self.session == other.session
            && self.attempt == other.attempt
            && self.evidence_id == other.evidence_id
            && self.request == other.request
    }
    fn fingerprint(&self) -> Result<String> {
        digest(&(
            &self.owner,
            &self.player,
            &self.session,
            &self.attempt,
            &self.evidence_id,
            &self.request,
        ))
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Decision {
    player: String,
    session: String,
    attempt: String,
    evidence_id: String,
    request_id: String,
    fingerprint: String,
    state: State,
    accepted_at: Option<u64>,
    applied_at: Option<u64>,
    rejected_status: Option<u16>,
}
impl Decision {
    fn from_receipt(r: &Receipt) -> Result<Self> {
        Ok(Self {
            player: r.player.clone(),
            session: r.session.clone(),
            attempt: r.attempt.clone(),
            evidence_id: r.evidence_id.clone(),
            request_id: r.request.request_id.clone(),
            fingerprint: r.fingerprint()?,
            state: r.state,
            accepted_at: r.accepted_at,
            applied_at: r.applied_at,
            rejected_status: r.rejected_status,
        })
    }
    fn valid(&self) -> bool {
        valid_id(&self.player)
            && valid_id(&self.session)
            && valid_id(&self.attempt)
            && super::receipt_store::valid_id(&self.evidence_id)
            && super::receipt_store::valid_id(&self.request_id)
            && super::receipt_store::valid_id(&self.fingerprint)
            && self.accepted_at.is_none_or(|t| t <= SAFE_INTEGER)
            && self.applied_at.is_none_or(|t| t <= SAFE_INTEGER)
            && match self.state {
                State::Completed => {
                    self.accepted_at.is_some()
                        && self.applied_at.is_some()
                        && self.applied_at >= self.accepted_at
                        && self.rejected_status.is_none()
                }
                State::Rejected => {
                    self.accepted_at.is_none()
                        && self.applied_at.is_none()
                        && self
                            .rejected_status
                            .is_some_and(|s| matches!(s, 400 | 403 | 409 | 413 | 422))
                }
                State::Prepared => {
                    self.accepted_at.is_none()
                        && self.applied_at.is_none()
                        && self.rejected_status.is_none()
                }
                State::Accepted => {
                    self.accepted_at.is_some()
                        && self.applied_at.is_none()
                        && self.rejected_status.is_none()
                }
            }
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DecisionEnvelope {
    schema: u8,
    owner: String,
    sha256: String,
    decisions: BTreeMap<String, Decision>,
    orphan_attempts: BTreeMap<String, (String, String)>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    schema: u8,
    sha256: String,
    receipt: Receipt,
}
pub(super) struct Journal {
    root: PathBuf,
    pending: PathBuf,
    completed: PathBuf,
    owner: String,
    records: Vec<Receipt>,
    decisions: BTreeMap<String, Decision>,
    orphan_attempts: BTreeMap<String, (String, String)>,
}
fn io(error: impl std::fmt::Debug) -> Failure {
    Failure::diagnostic("automatic_result_recovery", error)
}
fn digest(value: &impl Serialize) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(value).map_err(io)?)
    ))
}
fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}
fn directory(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(io)?;
    let metadata = fs::symlink_metadata(path).map_err(io)?;
    if !metadata.is_dir() || is_link(&metadata) {
        return Err(Failure::new("automatic_result_recovery"));
    }
    Ok(())
}
fn read_value(path: &Path, maximum: u64) -> Result<Value> {
    let metadata = fs::symlink_metadata(path).map_err(io)?;
    if !metadata.is_file() || is_link(&metadata) || metadata.len() > maximum {
        return Err(Failure::new("automatic_result_recovery"));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000).share_mode(1 | 4);
    }
    let file = options.open(path).map_err(io)?;
    let metadata = file.metadata().map_err(io)?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err(Failure::new("automatic_result_recovery"));
    }
    let mut bytes = Vec::new();
    file.take(maximum + 1).read_to_end(&mut bytes).map_err(io)?;
    if bytes.len() as u64 > maximum {
        return Err(Failure::new("automatic_result_recovery"));
    }
    serde_json::from_slice(&bytes).map_err(io)
}
impl Journal {
    pub fn owner(&self) -> &str {
        &self.owner
    }
    pub fn open_account(owner: &str, bridge_root: &Path) -> Result<Self> {
        directory(bridge_root)?;
        let bridge_root = bridge_root.canonicalize().map_err(io)?;
        let owner_hash = format!("{:x}", Sha256::digest(owner.as_bytes()));
        let root = bridge_root.join(format!("results-{owner_hash}"));
        // Keep the owner anchor outside the per-executable/archive tree. A reset
        // of that tree cannot silently become a fresh automatic-report identity.
        let anchor = bridge_root
            .parent()
            .ok_or_else(|| Failure::new("automatic_result_recovery"))?
            .join(format!("result-owner-{owner_hash}.json"));
        staging::validate_anchor_stage(&anchor)?;
        let identity = serde_json::json!({"schema":1,"owner":owner});
        if anchor.try_exists().map_err(io)?
            && (read_value(&anchor, 512)? != identity
                || !root.join("identity.json").try_exists().map_err(io)?)
        {
            return Err(Failure::new("automatic_result_recovery"));
        }
        let journal = Self::open(owner, &root)?;
        if !anchor.try_exists().map_err(io)? {
            persist(&anchor, &identity)?;
        }
        Ok(journal)
    }
    pub fn open(owner: &str, game_directory: &Path) -> Result<Self> {
        // Preserve Windows' verbatim prefix for atomic tempfile publication in
        // the long owner/executable scope plus immutable request-ID filename.
        directory(game_directory)?;
        let game_directory = game_directory.canonicalize().map_err(io)?;
        let mut journal = Self {
            owner: owner.into(),
            pending: game_directory.join("pending"),
            completed: game_directory.join("completed"),
            root: game_directory,
            records: Vec::new(),
            decisions: BTreeMap::new(),
            orphan_attempts: BTreeMap::new(),
        };
        directory(&journal.pending)?;
        directory(&journal.completed)?;
        let mut residue = journal.validate_root_layout()?;
        if !journal
            .root
            .join("identity.json")
            .try_exists()
            .map_err(io)?
        {
            if !journal
                .published_paths(&journal.pending, &mut residue)?
                .is_empty()
                || !journal
                    .published_paths(&journal.completed, &mut residue)?
                    .is_empty()
            {
                return Err(Failure::new("automatic_result_recovery"));
            }
            if journal
                .root
                .join("decisions.json")
                .try_exists()
                .map_err(io)?
            {
                journal.decisions = journal.read_decisions()?;
            } else {
                journal.save_decisions(&BTreeMap::new())?;
            }
            persist(
                &journal.root.join("identity.json"),
                &serde_json::json!({"schema":1,"owner":owner}),
            )?;
        }
        journal.reload()?;
        Ok(journal)
    }
    fn read(&self, path: &Path) -> Result<Receipt> {
        let value = read_value(path, MAX_RECEIPT_BYTES)?;
        let envelope: Envelope = serde_json::from_value(value.clone()).map_err(io)?;
        if envelope.schema != 1
            || envelope.sha256 != digest(&envelope.receipt)?
            || serde_json::to_value(&envelope).map_err(io)? != value
        {
            return Err(Failure::new("automatic_result_recovery"));
        }
        envelope.receipt.validate(&self.owner)?;
        if path.file_name().and_then(|n| n.to_str())
            != Some(format!("{}.json", envelope.receipt.request.request_id).as_str())
        {
            return Err(Failure::new("automatic_result_recovery"));
        }
        Ok(envelope.receipt)
    }
    fn decision_key(&self, player: &str, session: &str, attempt: &str) -> Result<String> {
        digest(&(&self.owner, player, session, attempt))
    }
    fn save_decisions(&self, decisions: &BTreeMap<String, Decision>) -> Result<()> {
        self.save_guards(decisions, &self.orphan_attempts)
    }
    fn save_guards(
        &self,
        decisions: &BTreeMap<String, Decision>,
        orphan_attempts: &BTreeMap<String, (String, String)>,
    ) -> Result<()> {
        let envelope = DecisionEnvelope {
            schema: 1,
            owner: self.owner.clone(),
            sha256: digest(&(decisions, orphan_attempts))?,
            decisions: decisions.clone(),
            orphan_attempts: orphan_attempts.clone(),
        };
        if decisions.len() + orphan_attempts.len() > MAX_DECISIONS
            || serde_json::to_vec(&envelope).map_err(io)?.len() as u64 > MAX_DECISION_BYTES
        {
            return Err(Failure::new("automatic_result_full"));
        }
        persist(&self.root.join("decisions.json"), &envelope)
    }
    fn read_decisions(&mut self) -> Result<BTreeMap<String, Decision>> {
        let value = read_value(&self.root.join("decisions.json"), MAX_DECISION_BYTES)?;
        let envelope: DecisionEnvelope = serde_json::from_value(value.clone()).map_err(io)?;
        if envelope.schema != 1
            || envelope.owner != self.owner
            || envelope.decisions.len() + envelope.orphan_attempts.len() > MAX_DECISIONS
            || envelope.sha256 != digest(&(&envelope.decisions, &envelope.orphan_attempts))?
            || serde_json::to_value(&envelope).map_err(io)? != value
        {
            return Err(Failure::new("automatic_result_recovery"));
        }
        for (key, decision) in &envelope.decisions {
            if !decision.valid()
                || *key
                    != self.decision_key(&decision.player, &decision.session, &decision.attempt)?
            {
                return Err(Failure::new("automatic_result_recovery"));
            }
        }
        for (key, (session, attempt)) in &envelope.orphan_attempts {
            if !valid_id(session)
                || !valid_id(attempt)
                || *key != digest(&(&self.owner, session, attempt))?
            {
                return Err(Failure::new("automatic_result_recovery"));
            }
        }
        self.orphan_attempts = envelope.orphan_attempts;
        Ok(envelope.decisions)
    }
    pub fn known_attempt_evidence(&self, id: &str, session: &str, attempt: &str) -> bool {
        self.records
            .iter()
            .any(|r| r.evidence_id == id && r.session == session && r.attempt == attempt)
            || self
                .decisions
                .values()
                .any(|r| r.evidence_id == id && r.session == session && r.attempt == attempt)
    }
    pub fn block_orphan_attempt(&mut self, session: &str, attempt: &str) -> Result<()> {
        if !valid_id(session) || !valid_id(attempt) {
            return Err(Failure::new("automatic_result_recovery"));
        }
        let key = digest(&(&self.owner, session, attempt))?;
        if self.orphan_attempts.contains_key(&key) {
            return Ok(());
        }
        let mut orphans = self.orphan_attempts.clone();
        orphans.insert(key, (session.into(), attempt.into()));
        // Retain an account-wide block, not a fabricated replacement request.
        self.save_guards(&self.decisions, &orphans)?;
        self.orphan_attempts = orphans;
        Ok(())
    }
    fn ensure_decision(&mut self, receipt: &Receipt) -> Result<()> {
        let key = self.decision_key(&receipt.player, &receipt.session, &receipt.attempt)?;
        let decision = Decision::from_receipt(receipt)?;
        if let Some(old) = self.decisions.get(&key) {
            if old == &decision {
                return Ok(());
            }
            let immutable = old.player == decision.player
                && old.session == decision.session
                && old.attempt == decision.attempt
                && old.evidence_id == decision.evidence_id
                && old.request_id == decision.request_id
                && old.fingerprint == decision.fingerprint;
            let forward = matches!(
                (old.state, decision.state),
                (
                    State::Prepared,
                    State::Accepted | State::Completed | State::Rejected
                ) | (State::Accepted, State::Completed)
            );
            if !immutable
                || !forward
                || old
                    .accepted_at
                    .is_some_and(|at| Some(at) != decision.accepted_at)
            {
                return Err(Failure::new("automatic_result_recovery"));
            }
        }
        let mut decisions = self.decisions.clone();
        decisions.insert(key, decision);
        self.save_decisions(&decisions)?;
        self.decisions = decisions;
        Ok(())
    }
    fn validate_layout(&self) -> Result<staging::Budget> {
        let identity = read_value(&self.root.join("identity.json"), 512)?;
        if identity != serde_json::json!({"schema":1,"owner":self.owner}) {
            return Err(Failure::new("automatic_result_recovery"));
        }
        self.validate_root_layout()
    }
    fn validate_root_layout(&self) -> Result<staging::Budget> {
        let mut residue = staging::Budget::default();
        let mut published = 0;
        for (index, entry) in fs::read_dir(&self.root).map_err(io)?.enumerate() {
            let entry = entry.map_err(io)?;
            if index >= 5 + staging::MAX_LEGACY {
                return Err(Failure::new("automatic_result_recovery"));
            }
            if staging::classify(&entry, MAX_DECISION_BYTES, &mut residue)? {
                continue;
            }
            published += 1;
            if published > 4
                || !["pending", "completed", "identity.json", "decisions.json"]
                    .iter()
                    .any(|n| entry.file_name() == *n)
            {
                return Err(Failure::new("automatic_result_recovery"));
            }
        }
        Ok(residue)
    }
    fn published_paths(
        &self,
        directory: &Path,
        residue: &mut staging::Budget,
    ) -> Result<Vec<PathBuf>> {
        let mut paths = Vec::new();
        for entry in fs::read_dir(directory).map_err(io)? {
            let entry = entry.map_err(io)?;
            if staging::classify(&entry, MAX_RECEIPT_BYTES, residue)? {
                continue;
            }
            paths.push(entry.path());
        }
        Ok(paths)
    }
    fn save(&self, directory: &Path, receipt: &Receipt) -> Result<()> {
        receipt.validate(&self.owner)?;
        let envelope = Envelope {
            schema: 1,
            sha256: digest(receipt)?,
            receipt: receipt.clone(),
        };
        if serde_json::to_vec(&envelope).map_err(io)?.len() as u64 > MAX_RECEIPT_BYTES {
            return Err(Failure::new("automatic_result_recovery"));
        }
        persist(
            &directory.join(format!("{}.json", receipt.request.request_id)),
            &envelope,
        )
    }
    fn reload(&mut self) -> Result<()> {
        let mut residue = self.validate_layout()?;
        self.decisions = self.read_decisions()?;
        let mut records: BTreeMap<String, Receipt> = BTreeMap::new();
        for directory in [&self.pending, &self.completed] {
            for path in self.published_paths(directory, &mut residue)? {
                let receipt = self.read(&path)?;
                if directory == &self.completed && receipt.pending() {
                    return Err(Failure::new("automatic_result_recovery"));
                }
                if let Some(old) =
                    records.insert(receipt.request.request_id.clone(), receipt.clone())
                {
                    if old != receipt {
                        return Err(Failure::new("automatic_result_recovery"));
                    }
                }
            }
        }
        let mut attempts = std::collections::BTreeSet::new();
        for guard in self
            .decisions
            .values()
            .filter(|d| matches!(d.state, State::Prepared | State::Accepted))
        {
            if !records.contains_key(&guard.request_id) {
                return Err(Failure::new("automatic_result_recovery"));
            }
        }
        for receipt in records.values() {
            if !attempts.insert(self.decision_key(
                &receipt.player,
                &receipt.session,
                &receipt.attempt,
            )?) {
                return Err(Failure::new("automatic_result_recovery"));
            }
            self.ensure_decision(receipt)?;
        }
        // Exact terminal copies are durable before releasing an unresolved entry.
        // Interrupted finalization never permits a fresh request for that attempt.
        for receipt in records.values().filter(|r| !r.pending()) {
            self.ensure_decision(receipt)?;
            let path = self
                .pending
                .join(format!("{}.json", receipt.request.request_id));
            if !path.try_exists().map_err(io)? {
                continue;
            }
            let completed = self
                .completed
                .join(format!("{}.json", receipt.request.request_id));
            if !completed.try_exists().map_err(io)? {
                self.save(&self.completed, receipt)?;
            }
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(io(e)),
            }
        }
        self.records = records.into_values().collect();
        Ok(())
    }
    pub fn next(&mut self, player: &str) -> Result<Option<Receipt>> {
        self.reload()?;
        Ok(self
            .records
            .iter()
            .find(|r| r.player == player && r.pending())
            .cloned())
    }
    pub fn seen_attempt(&self, player: &str, session: &str, attempt: &str) -> bool {
        self.records
            .iter()
            .any(|r| r.player == player && r.session == session && r.attempt == attempt)
            || self
                .decisions
                .values()
                .any(|r| r.player == player && r.session == session && r.attempt == attempt)
            || self
                .orphan_attempts
                .values()
                .any(|(s, a)| s == session && a == attempt)
    }
    pub fn pending_evidence(&self, id: &str) -> bool {
        self.records
            .iter()
            .any(|r| r.evidence_id == id && r.pending())
            || self.decisions.values().any(|r| {
                r.evidence_id == id && matches!(r.state, State::Prepared | State::Accepted)
            })
    }
    pub fn resolved(&self) -> impl Iterator<Item = &Receipt> {
        self.records.iter().filter(|r| !r.pending())
    }
    pub fn can_remove_evidence(&mut self, id: &str) -> Result<()> {
        self.reload()?;
        if self.pending_evidence(id) {
            return Err(Failure::new("evidence_busy"));
        }
        Ok(())
    }
    pub fn remove_resolved_evidence(&mut self, ids: &[String]) -> Result<()> {
        self.reload()?;
        if self
            .records
            .iter()
            .any(|r| ids.contains(&r.evidence_id) && r.pending())
        {
            return Err(Failure::new("automatic_result_pending"));
        }
        for receipt in self.records.iter().filter(|r| ids.contains(&r.evidence_id)) {
            match fs::remove_file(
                self.completed
                    .join(format!("{}.json", receipt.request.request_id)),
            ) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(io(e)),
            }
        }
        self.records.retain(|r| !ids.contains(&r.evidence_id));
        Ok(())
    }
    pub fn summary(&self, context: Option<&CaptureContext>) -> Option<Value> {
        let matches = |player: &str, session: &str, attempt: &str| {
            context.is_none_or(|c| {
                c.player_id == player
                    && c.session_id == session
                    && c.attempt_id.as_deref() == Some(attempt)
            })
        };
        if let Some(r) = self.records.iter().find(|r| r.pending()).or_else(|| {
            self.records
                .iter()
                .filter(|r| matches(&r.player, &r.session, &r.attempt))
                .max_by_key(|r| r.applied_at.or(r.accepted_at).unwrap_or(0))
        }) {
            return Some(
                serde_json::json!({"sessionId":r.session,"state":match r.state{State::Prepared=>"pending",State::Accepted=>"accepted",State::Completed=>"completed",State::Rejected=>"manual"}}),
            );
        }
        self.decisions.values().find(|r|matches(&r.player,&r.session,&r.attempt)).map(|r|serde_json::json!({"sessionId":r.session,"state":if r.state==State::Completed {"completed"}else{"manual"}}))
            .or_else(|| context.filter(|c|self.orphan_attempts.values().any(|(s,a)|s==&c.session_id && Some(a.as_str())==c.attempt_id.as_deref())).map(|c|serde_json::json!({"sessionId":c.session_id,"state":"manual"})))
    }
    pub fn prepare(&mut self, receipt: Receipt) -> Result<Receipt> {
        self.reload()?;
        receipt.validate(&self.owner)?;
        if let Some(old) = self.records.iter().find(|r| {
            r.player == receipt.player
                && r.session == receipt.session
                && r.attempt == receipt.attempt
        }) {
            return if old.same_request(&receipt) {
                Ok(old.clone())
            } else {
                Err(Failure::new("automatic_result_pending"))
            };
        }
        if self.seen_attempt(&receipt.player, &receipt.session, &receipt.attempt) {
            return Err(Failure::new("automatic_result_pending"));
        }
        if self.decisions.len() + self.orphan_attempts.len() >= MAX_DECISIONS {
            return Err(Failure::new("automatic_result_full"));
        }
        self.save(&self.pending, &receipt)?;
        self.ensure_decision(&receipt)?;
        self.records.push(receipt.clone());
        Ok(receipt)
    }
    pub fn response(&mut self, original: &Receipt, status: u16, body: &Value) -> Result<Receipt> {
        self.reload()?;
        let mut saved = self
            .records
            .iter()
            .find(|r| r.request.request_id == original.request.request_id)
            .filter(|r| r.same_request(original))
            .cloned()
            .ok_or_else(|| Failure::new("automatic_result_recovery"))?;
        if !saved.pending() {
            return Ok(saved);
        }
        let time = |key: &str| body[key].as_u64().filter(|t| *t <= SAFE_INTEGER);
        if status == 200
            && body["ok"] == true
            && body["requestId"] == saved.request.request_id
            && body["revision"] == 0
            && time("acceptedAt").is_some()
            && time("appliedAt").is_some()
            && time("appliedAt") >= time("acceptedAt")
            && saved
                .accepted_at
                .is_none_or(|at| Some(at) == time("acceptedAt"))
        {
            saved.state = State::Completed;
            saved.accepted_at = time("acceptedAt");
            saved.applied_at = time("appliedAt");
        } else if status == 503
            && body["accepted"] == true
            && body["requestId"] == saved.request.request_id
            && time("acceptedAt").is_some()
            && saved
                .accepted_at
                .is_none_or(|at| Some(at) == time("acceptedAt"))
        {
            saved.state = State::Accepted;
            saved.accepted_at = time("acceptedAt");
        } else if matches!(status, 400 | 403 | 409 | 413 | 422)
            && saved.accepted_at.is_none()
            && body.as_object().is_some_and(|o| {
                o.len() == 1
                    && o.get("error").and_then(Value::as_str).is_some_and(|error| {
                        !error.is_empty()
                            && error.len() <= 1024
                            && !error.chars().any(char::is_control)
                    })
            })
        {
            saved.state = State::Rejected;
            saved.rejected_status = Some(status);
        } else {
            return Err(Failure::new("automatic_result_pending"));
        }
        self.save(&self.pending, &saved)?;
        self.ensure_decision(&saved)?;
        if !saved.pending() {
            self.save(&self.completed, &saved)?;
            fs::remove_file(
                self.pending
                    .join(format!("{}.json", saved.request.request_id)),
            )
            .map_err(io)?;
        }
        if let Some(old) = self
            .records
            .iter_mut()
            .find(|r| r.request.request_id == saved.request.request_id)
        {
            *old = saved.clone();
        }
        Ok(saved)
    }
}

#[derive(Clone)]
pub(super) enum Work {
    Retry(Box<Receipt>),
    New {
        evidence_id: String,
        pending: Box<super::game::PendingOutcome>,
    },
}
#[derive(Clone)]
pub(super) struct Plan {
    pub scope: String,
    pub work: Work,
}
#[derive(Clone)]
pub(super) struct Authority {
    pub owner: String,
    pub player: String,
    pub generation: u64,
    pub scope: String,
}
pub(super) struct Preparation {
    pub evidence_id: String,
    pub pending: super::game::PendingOutcome,
    pub fresh: super::model::CaptureContext,
    pub revision: u64,
}

pub(super) trait Transport: super::upload::Transport {
    fn report(
        &self,
        path: &str,
        request: &AutomaticRequest,
    ) -> impl std::future::Future<Output = Result<super::http::Response>> + Send;
}
impl Transport for super::http::Lease {
    async fn report(
        &self,
        path: &str,
        request: &AutomaticRequest,
    ) -> Result<super::http::Response> {
        self.send_raw(
            reqwest::Method::POST,
            path,
            Some(serde_json::to_value(request).map_err(io)?),
            None,
        )
        .await
    }
}

/// At most one POST per admitted existing supervisor step. A retry never refreshes
/// or replaces any request fence/evidence, even after an accepted/unknown response.
pub(super) async fn run(
    actor: super::actor::Actor,
    transport: &impl Transport,
    owner: String,
    player: String,
    generation: u64,
) -> Result<()> {
    transport.current()?;
    let current_owner = owner.clone();
    let current_player = player.clone();
    let Some(plan) = actor
        .call(move |r| r.report_plan(&current_owner, &current_player, generation))
        .await?
    else {
        return Ok(());
    };
    let authority = Authority {
        owner: owner.clone(),
        player: player.clone(),
        generation,
        scope: plan.scope.clone(),
    };
    let receipt = match plan.work.clone() {
        Work::Retry(receipt) => *receipt,
        Work::New {
            evidence_id,
            pending,
        } => {
            let session = pending
                .record
                .association
                .as_ref()
                .ok_or_else(|| Failure::new("automatic_result_recovery"))?
                .session
                .clone();
            let fresh = transport.context(&session).await;
            let prepared = async {
                let fresh = fresh?;
                let match_id = fresh
                    .match_id
                    .as_deref()
                    .ok_or_else(|| Failure::new("association_changed"))?;
                let changes = transport
                    .send(
                        reqwest::Method::GET,
                        &format!("/api/match/{match_id}/changes"),
                        None,
                        None,
                    )
                    .await?;
                let revision = changes["revision"]
                    .as_u64()
                    .filter(|r| *r <= SAFE_INTEGER)
                    .ok_or_else(|| Failure::new("automatic_result_pending"))?;
                let roster = changes["roster"]
                    .as_array()
                    .ok_or_else(|| Failure::new("automatic_result_pending"))?;
                if changes["version"].as_u64() != Some(fresh.session_version)
                    || changes["phase"] != "active"
                    || changes["hostId"] != player
                    || changes.get("pending") != Some(&Value::Null)
                    || roster.len() != fresh.slots.len()
                    || fresh.slots.iter().any(|p| {
                        roster
                            .iter()
                            .filter(|id| id.as_str() == Some(p.player_id.as_str()))
                            .count()
                            != 1
                    })
                {
                    return Err(Failure::new("automatic_result_pending"));
                }
                let authority = authority.clone();
                let evidence_id = evidence_id.clone();
                actor
                    .call(move |r| {
                        r.prepare_report(
                            &authority,
                            Preparation {
                                evidence_id,
                                pending: *pending,
                                fresh,
                                revision,
                            },
                        )
                    })
                    .await
            }
            .await;
            match prepared {
                Ok(Some(receipt)) => receipt,
                result => {
                    let authority = authority.clone();
                    let _ = actor
                        .call(move |r| r.release_report_candidate(&authority, &evidence_id))
                        .await;
                    return result.map(|_| ());
                }
            }
        }
    };
    transport.current()?;
    let response = transport
        .report(
            &format!(
                "/api/games/{}/attempts/{}/report",
                receipt.session, receipt.attempt
            ),
            &receipt.request,
        )
        .await?;
    transport.current()?;
    actor
        .call(move |r| r.report_response(&authority, &receipt, response.status, &response.body))
        .await
}

#[cfg(test)]
#[path = "automatic_report_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "automatic_report_integration_tests.rs"]
mod integration_tests;
