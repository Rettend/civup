use super::{
    actor::Actor,
    model::{persist, CaptureContext, Failure, Result},
};
use civup_native::{ExportLease, Upload};
use serde::{de::IntoDeserializer, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const ZIP_LIMIT: u64 = 512 * 1024 * 1024;
const ZIP_SAVES: usize = 512;
/// Room for the ZIP's own records and the quality file.
const ZIP_OVERHEAD: u64 = 1024 * 1024;
const PART_BYTES: u64 = 80 * 1024 * 1024;
const CHUNK: usize = 64 * 1024;
const CAPTURE_VERSION: &str = "civup-native-1";

type Analyzer = fn(&Path, &Path, &str, &CaptureContext) -> Result<Vec<u8>>;
pub(super) trait Transport: Sync {
    fn before_details(
        &self,
        _tickets: &[Upload],
    ) -> impl std::future::Future<Output = Result<()>> + Send {
        std::future::ready(self.current())
    }
    fn analyzer(&self) -> Option<Analyzer> {
        Some(super::analysis::analyze_ranked)
    }
    fn current(&self) -> Result<()>;
    /// Capture the reserved credential generation, not a fresh account or a body
    /// owner. Run the check inside the recorder job after it leaves the queue.
    fn queued_credentials(&self) -> impl FnOnce() -> Result<()> + Send + 'static;
    fn context(
        &self,
        session: &str,
    ) -> impl std::future::Future<Output = Result<CaptureContext>> + Send;
    fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        stream: Option<(reqwest::Body, u64)>,
    ) -> impl std::future::Future<Output = Result<Value>> + Send;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    part_number: u32,
    etag: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub state: String,
    pub sent_bytes: u64,
    pub total_bytes: u64,
    pub code: Option<String>,
    pub external_game_id: Option<String>,
    pub operation_id: Option<String>,
    pub receipt_id: Option<String>,
    /// The match whose upload this describes.
    pub session_id: Option<String>,
}
impl Default for Progress {
    fn default() -> Self {
        Self {
            state: "idle".into(),
            sent_bytes: 0,
            total_bytes: 0,
            code: None,
            external_game_id: None,
            operation_id: None,
            receipt_id: None,
            session_id: None,
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Bundle {
    schema_version: u8,
    pub(super) context: Option<CaptureContext>,
    pub(super) external: Option<ExternalContribution>,
    pub(super) tickets: Vec<Value>,
    pub(super) sha256: String,
    pub(super) bytes: u64,
    pub(super) upload_id: Option<String>,
    artifact_id: Option<String>,
    #[serde(default)]
    init: Option<InitRequest>,
    #[serde(default)]
    init_terminal: bool,
    #[serde(default)]
    init_uncertain: bool,
    parts: Vec<Part>,
    #[serde(default, alias = "completed")]
    server_completed: bool,
    #[serde(default)]
    local_reconciled: bool,
    #[serde(default)]
    paused: bool,
    #[serde(default)]
    disposition: Option<Disposition>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Disposition {
    Stopped,
    PreservedUnknown,
}
impl Bundle {
    pub(super) fn paused(&self) -> bool {
        self.paused
    }
    pub(super) fn stop(&mut self) {
        self.disposition = Some(Disposition::Stopped);
        self.paused = true;
    }
    pub(super) fn disposed(&self) -> bool {
        self.disposition.is_some()
    }
    pub(super) fn finished(&self) -> bool {
        self.local_reconciled
    }
    pub(super) fn unresolved(&self) -> bool {
        !self.local_reconciled && self.disposition.is_none()
    }
    pub(super) fn needs_zip(&self) -> bool {
        !self.server_completed && !self.disposed()
    }
    pub(super) fn owner(&self) -> Result<(&str, &str)> {
        if let Some(c) = &self.context {
            Ok((
                c.account_id
                    .as_deref()
                    .ok_or_else(|| Failure::new("upload_recovery_required"))?,
                &c.player_id,
            ))
        } else if let Some(e) = &self.external {
            Ok((&e.account_id, &e.player_id))
        } else {
            Err(Failure::new("upload_recovery_required"))
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InitRequest {
    request_id: String,
    file_name: String,
    file_size_bytes: u64,
    content_type: String,
}
impl InitRequest {
    fn new(bytes: u64) -> Result<Self> {
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|e| Failure::diagnostic("storage_failed", e))?;
        random[6] = (random[6] & 0x0f) | 0x40;
        random[8] = (random[8] & 0x3f) | 0x80;
        let hex = random
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        Ok(Self {
            request_id: format!(
                "{}-{}-{}-{}-{}",
                &hex[..8],
                &hex[8..12],
                &hex[12..16],
                &hex[16..20],
                &hex[20..]
            ),
            file_name: "recording.zip".into(),
            file_size_bytes: bytes,
            content_type: "application/zip".into(),
        })
    }
    fn valid(&self, bytes: u64) -> bool {
        !self.request_id.is_empty()
            && self.request_id.len() <= 100
            && self
                .request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
            && self.file_name == "recording.zip"
            && self.file_size_bytes == bytes
            && self.content_type == "application/zip"
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExternalContribution {
    archive_kind: String,
    game_id: String,
    pub(super) account_id: String,
    pub(super) player_id: String,
    completion: String,
    publication: String,
    upload_mode: String,
}
enum Target {
    Canonical {
        context: CaptureContext,
        tickets: Vec<Upload>,
    },
    External(ExternalContribution),
}
impl Target {
    async fn validate(
        &self,
        actor: &Actor,
        lease: &impl Transport,
        expected: u64,
    ) -> Result<Option<CaptureContext>> {
        check(&actor.epoch, expected)?;
        lease.current()?;
        match self {
            Self::Canonical { context, tickets } => {
                let fresh = refresh(lease, context).await?;
                validate(actor, lease, &fresh, tickets, expected).await?;
                Ok(Some(fresh))
            }
            Self::External(intent) => {
                verify_owner(lease, &intent.account_id, &intent.player_id).await?;
                Ok(None)
            }
        }
    }
    async fn finish(&self, actor: &Actor, lease: &impl Transport, expected: u64) -> Result<()> {
        match self {
            Self::Canonical { context, tickets } => {
                finish(actor, lease, context, tickets, expected).await
            }
            Self::External(intent) => {
                check(&actor.epoch, expected)?;
                verify_owner(lease, &intent.account_id, &intent.player_id).await
            }
        }
    }
}
// Serde adapter for the capture crate's native-only ticket, not a webview input type.
#[derive(Deserialize)]
#[serde(remote = "Upload")]
struct UploadSerde {
    id: i64,
    sha256: String,
    bytes: u64,
    session: String,
    attempt: String,
    revision: u64,
    idempotency_key: String,
    failures: u32,
    kind: String,
}
struct BoundedFile {
    file: File,
    max: u64,
}
impl Write for BoundedFile {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self
            .file
            .stream_position()?
            .saturating_add(buf.len() as u64)
            > self.max
        {
            return Err(std::io::Error::other("archive exceeds upload bound"));
        }
        self.file.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}
impl Seek for BoundedFile {
    fn seek(&mut self, position: SeekFrom) -> std::io::Result<u64> {
        self.file.seek(position)
    }
}
fn check(epoch: &AtomicU64, expected: u64) -> Result<()> {
    if epoch.load(Ordering::Acquire) == expected {
        Ok(())
    } else {
        Err(Failure::new("upload_cancelled"))
    }
}
type Inputs = Vec<(Upload, ExportLease)>;
/// A save bigger than this can't be read.
const MAX_SAVE_BYTES: u64 = 64 * 1024 * 1024;

/// The saves that go into one ZIP, by position, from each file and its size, oldest first. One
/// too big to be read stays out. When the rest don't all fit, the newest save of each turn goes,
/// spread evenly from the first to the last.
pub(super) fn thin(
    saves: &[(&File, u64)],
    max_count: usize,
    max_bytes: u64,
) -> Result<std::collections::HashSet<usize>> {
    let fitting: Vec<usize> = (0..saves.len())
        .filter(|&index| saves[index].1 <= MAX_SAVE_BYTES)
        .collect();
    if fitting.is_empty() && !saves.is_empty() {
        return Err(Failure::new("upload_limit"));
    }
    let bytes: u64 = fitting.iter().map(|&index| saves[index].1).sum();
    if fitting.len() <= max_count && bytes <= max_bytes {
        return Ok(fitting.into_iter().collect());
    }
    // The later save of a turn replaces the earlier one.
    let mut turns = std::collections::BTreeMap::new();
    for &index in &fitting {
        let mut header = Vec::new();
        let mut reader = saves[index].0;
        Read::take(reader, 64 * 1024)
            .read_to_end(&mut header)
            .and_then(|_| reader.rewind())
            .map_err(|e| Failure::diagnostic("recording_missing", e))?;
        if let Some(turn) = super::save_header::parse(&header).and_then(|header| header.turn) {
            turns.insert(turn, index);
        }
    }
    let mut chosen: Vec<usize> = turns.into_values().collect();
    if chosen.is_empty() {
        chosen = fitting;
    }
    let mut count = chosen.len().min(max_count);
    loop {
        let picked: std::collections::HashSet<usize> = (0..count)
            .map(|i| {
                let last = chosen.len() - 1;
                chosen[if count == 1 {
                    last
                } else {
                    i * last / (count - 1)
                }]
            })
            .collect();
        let bytes: u64 = picked.iter().map(|&index| saves[index].1).sum();
        // The first and the last always stay.
        if count <= 2 || bytes <= max_bytes {
            return Ok(picked);
        }
        count -= 1;
    }
}

/// Thins a match that is too big for one upload. Returns what goes in the ZIP and what stays
/// behind. Queue order is save order.
fn fit(inputs: Inputs, max_count: usize, max_bytes: u64) -> Result<(Inputs, Vec<Upload>)> {
    let (saves, others): (Vec<usize>, Vec<usize>) =
        (0..inputs.len()).partition(|&index| inputs[index].0.kind == "save");
    let other_bytes: u64 = others.iter().map(|&index| inputs[index].0.bytes).sum();
    let files = saves
        .iter()
        .map(|&index| Ok((inputs[index].1.file()?, inputs[index].0.bytes)))
        .collect::<Result<Vec<_>>>()?;
    let picked: std::collections::HashSet<usize> = thin(
        &files,
        max_count.saturating_sub(others.len()),
        max_bytes.saturating_sub(other_bytes),
    )?
    .into_iter()
    .map(|position| saves[position])
    .collect();
    let (mut kept, mut left) = (vec![], vec![]);
    for (index, input) in inputs.into_iter().enumerate() {
        if input.0.kind != "save" || picked.contains(&index) {
            kept.push(input);
        } else {
            left.push(input.0);
        }
    }
    Ok((kept, left))
}
fn build(
    root: &Path,
    context: CaptureContext,
    inputs: Inputs,
    logs: Vec<(String, File, u64)>,
    quality: Value,
    epoch: &AtomicU64,
    expected: u64,
) -> Result<Bundle> {
    fs::create_dir_all(root).map_err(|e| Failure::diagnostic("storage_failed", e))?;
    let (stage, file) = super::receipt_store::ZipStage::create(root)?;
    let mut zip = zip::ZipWriter::new(BoundedFile {
        file,
        max: ZIP_LIMIT,
    });
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let mut buffer = [0; CHUNK];
    let mut tickets = Vec::new();
    for (ticket, lease) in inputs {
        check(epoch, expected)?;
        let mut input = lease.file()?;
        let extension = if ticket.kind == "save" {
            "Civ6Save"
        } else {
            "jsonl"
        };
        let saved_at = u32::try_from(lease.artifact().captured_at_ms / 1000).ok();
        let capture_options = super::analysis::zip_options_at(saved_at)?;
        zip.start_file(
            format!("captures/{}.{}", ticket.sha256, extension),
            capture_options,
        )
        .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        let mut hash = Sha256::new();
        let mut bytes = 0u64;
        loop {
            check(epoch, expected)?;
            let n = input
                .read(&mut buffer)
                .map_err(|e| Failure::diagnostic("recording_missing", e))?;
            if n == 0 {
                break;
            }
            bytes += n as u64;
            if bytes > ticket.bytes {
                return Err(Failure::new("recording_changed"));
            }
            hash.update(&buffer[..n]);
            zip.write_all(&buffer[..n])
                .map_err(|e| Failure::diagnostic("upload_limit", e))?;
        }
        if bytes != ticket.bytes || format!("{:x}", hash.finalize()) != ticket.sha256 {
            return Err(Failure::new("recording_changed"));
        }
        tickets.push(
            serde_json::to_value(ticket).map_err(|e| Failure::diagnostic("bundle_failed", e))?,
        );
    }
    for (name, mut input, len) in logs {
        check(epoch, expected)?;
        zip.start_file(name, options)
            .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        let mut remaining = len;
        while remaining > 0 {
            check(epoch, expected)?;
            let n = input
                .read(&mut buffer[..remaining.min(CHUNK as u64) as usize])
                .map_err(|e| Failure::diagnostic("recording_missing", e))?;
            if n == 0 {
                return Err(Failure::new("recording_changed"));
            }
            zip.write_all(&buffer[..n])
                .map_err(|e| Failure::diagnostic("upload_limit", e))?;
            remaining -= n as u64;
        }
    }
    zip.start_file("quality.json", options)
        .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
    // Coverage is deliberately unknown: stable files are not proof of every turn or valid parsing.
    serde_json::to_writer(&mut zip, &json!({"schemaVersion":1,"captureVersion":1,"coverage":"unknown",
        "wholeGame":"retained-associated-captures","silentlyDownsampled":false,"parserVersion":null,"quality":quality,"captures":tickets}))
        .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
    let mut file = zip
        .finish()
        .map_err(|e| Failure::diagnostic("bundle_failed", e))?
        .file;
    file.sync_all()
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    let bytes = file
        .metadata()
        .map_err(|e| Failure::diagnostic("storage_failed", e))?
        .len();
    file.rewind()
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    let mut hash = Sha256::new();
    loop {
        check(epoch, expected)?;
        let n = file
            .read(&mut buffer)
            .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    let sha256 = format!("{:x}", hash.finalize());
    // This name is app-generated; neither a webview nor a manifest supplies a path.
    drop(file);
    stage.publish(root)?;
    Ok(Bundle {
        schema_version: 1,
        context: Some(context),
        external: None,
        tickets,
        sha256,
        bytes,
        upload_id: None,
        artifact_id: None,
        init: Some(InitRequest::new(bytes)?),
        init_terminal: false,
        init_uncertain: false,
        parts: vec![],
        server_completed: false,
        local_reconciled: false,
        paused: false,
        disposition: None,
    })
}
async fn save(root: &Path, bundle: &Bundle) -> Result<()> {
    persist(&root.join("upload.json"), bundle)
}
pub async fn run(
    actor: Actor,
    lease: impl Transport,
    session: String,
    root: PathBuf,
    expected: u64,
    progress: Arc<std::sync::Mutex<Progress>>,
    operation: Option<super::components::Busy>,
) -> Result<()> {
    lease.current()?;
    let context = lease.context(&session).await?;
    if context.phase.as_deref() != Some("reported") {
        return Err(Failure::new("game_not_completed"));
    }
    check(&actor.epoch, expected)?;
    let journal = super::receipt_store::Receipts::open(&root)?;
    let root = journal.canonical(&context)?;
    run_pinned(actor, lease, context, root, expected, progress, operation).await
}
fn details_received(response: &Value, attempt: &str) -> bool {
    response["artifactId"].as_str() == Some(attempt)
        && matches!(
            response["status"].as_str(),
            Some("stored" | "confirmed" | "retained" | "mismatch")
        )
}

fn check_details(payload: &[u8]) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Package {
        version: u8,
        #[serde(rename = "report")]
        _report: serde::de::IgnoredAny,
        #[serde(rename = "samples")]
        _samples: serde::de::IgnoredAny,
        first: String,
        logs: Vec<Log>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Log {
        name: String,
        #[serde(rename = "text")]
        _text: String,
    }
    let mut input = flate2::bufread::GzDecoder::new(payload).take(96 * 1024 * 1024);
    let parsed: Package = serde_json::from_reader(std::io::BufReader::new(&mut input))
        .map_err(|_| Failure::new("bundle_incomplete"))?;
    if input.limit() == 0
        || !input.into_inner().into_inner().is_empty()
        || parsed.version != 1
        || parsed.first.is_empty()
        || parsed.logs.iter().any(|entry| {
            !matches!(
                entry.name.as_str(),
                "CombatLog.csv"
                    | "AI_MayhemTracker.csv"
                    | "City_BuildQueue.csv"
                    | "DiplomacyDeals.log"
            )
        })
    {
        return Err(Failure::new("bundle_incomplete"));
    }
    Ok(())
}

async fn run_pinned(
    actor: Actor,
    lease: impl Transport,
    context: CaptureContext,
    root: PathBuf,
    expected: u64,
    progress: Arc<std::sync::Mutex<Progress>>,
    operation: Option<super::components::Busy>,
) -> Result<()> {
    set_receipt(&progress, &root);
    let mut previous = read_bundle(&root)?;
    if let Some(bundle) = &mut previous {
        bundle.paused = false;
        save(&root, bundle).await?;
    }
    if let Some(mut bundle) = previous.as_ref().filter(|b| b.server_completed).cloned() {
        if bundle.artifact_id.is_none() {
            return Err(Failure::new("upload_completed_unlinked"));
        }
        let tickets = bundle
            .tickets
            .iter()
            .map(|v| {
                UploadSerde::deserialize(v.clone().into_deserializer())
                    .map_err(|e| Failure::diagnostic("upload_recovery_required", e))
            })
            .collect::<Result<Vec<_>>>()?;
        finish(&actor, &lease, &context, &tickets, expected).await?;
        lease.current()?;
        bundle.local_reconciled = true;
        archive_receipt(&root, &bundle)?;
        return Ok(());
    }
    let (mut bundle, tickets) = if let Some(bundle) = previous.filter(|b| !b.server_completed) {
        if bundle.schema_version != 1
            || !bundle
                .context
                .as_ref()
                .is_some_and(|c| c.same_attempt(&context))
            || bundle.bytes > ZIP_LIMIT
            || bundle.bytes == 0
            || bundle.sha256.len() != 64
            || bundle.parts.len() > 7
            || (bundle.init_uncertain && bundle.init.is_none())
        {
            return Err(Failure::new("upload_recovery_required"));
        }
        // Resume the immutable batch, even if more captures arrived since it was prepared.
        // A later replacement ZIP takes a fresh complete snapshot including these DONE rows.
        let tickets = bundle
            .tickets
            .iter()
            .map(|v| {
                UploadSerde::deserialize(v.clone().into_deserializer())
                    .map_err(|e| Failure::diagnostic("upload_recovery_required", e))
            })
            .collect::<Result<Vec<_>>>()?;
        validate(&actor, &lease, &context, &tickets, expected).await?;
        // A restart never trusts the ZIP name/size alone. Rehash bounded chunks before resuming.
        let path = root.join("bundle.zip");
        let hash = bundle.sha256.clone();
        let size = bundle.bytes;
        let epoch = actor.epoch.clone();
        let guard = operation.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            verify_bundle(&path, &hash, size, &epoch, expected)
        })
        .await
        .map_err(|e| Failure::diagnostic("bundle_failed", e))??;
        (bundle, tickets)
    } else {
        let selected = context.clone();
        let credentials = lease.queued_credentials();
        let (inputs, logs, quality) = actor
            .call(move |r| {
                credentials()?;
                check(&r.epoch, expected)?;
                let inputs = r.bundle_inputs(&selected)?;
                let logs = r.log_inputs(&selected)?;
                let mut quality = r.quality()?;
                quality["civLogs"] = r.log_summary(&selected);
                Ok((inputs, logs, quality))
            })
            .await?;
        // Only an unreferenced app-owned staging file is removed, never a captured source/blob.
        match fs::remove_file(root.join("bundle.zip")) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(Failure::diagnostic("storage_failed", e)),
        }
        let dir = root.clone();
        let ctx = context.clone();
        let epoch = actor.epoch.clone();
        let guard = operation.clone();
        let (bundle, tickets, left) = tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            let log_bytes: u64 = logs.iter().map(|(_, _, bytes)| bytes).sum();
            let room = ZIP_LIMIT.saturating_sub(log_bytes + ZIP_OVERHEAD);
            let (inputs, left) = fit(inputs, ZIP_SAVES, room)?;
            let tickets: Vec<_> = inputs.iter().map(|(ticket, _)| ticket.clone()).collect();
            let mut quality = quality;
            if !left.is_empty() {
                quality["savesLeftOut"] = json!(left.len());
            }
            build(&dir, ctx, inputs, logs, quality, &epoch, expected)
                .map(|bundle| (bundle, tickets, left))
        })
        .await
        .map_err(|e| Failure::diagnostic("bundle_failed", e))??;
        // Saves left out count as sent, or they would wait to be uploaded for good.
        if !left.is_empty() {
            finish(&actor, &lease, &context, &left, expected).await?;
        }
        save(&root, &bundle).await?;
        (bundle, tickets)
    };
    if let Some(analyze) = lease.analyzer() {
        if bundle.upload_id.is_some() || bundle.init_uncertain || bundle.init_terminal {
            return Err(Failure::new("upload_recovery_required"));
        }
        let path = root.join("bundle.zip");
        let id = bundle.sha256.clone();
        let recording = actor.call(|r| Ok(r.root.clone())).await?;
        let capture = context.clone();
        let guard = operation.clone();
        let payload = tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            let payload = analyze(&path, &recording, &id, &capture)?;
            check_details(&payload)?;
            Ok::<_, Failure>(payload)
        })
        .await
        .map_err(|e| Failure::diagnostic("bundle_failed", e))??;
        let fresh = refresh(&lease, &context).await?;
        validate(&actor, &lease, &fresh, &tickets, expected).await?;
        check(&actor.epoch, expected)?;
        let attempt = fresh
            .attempt_id
            .as_deref()
            .ok_or_else(|| Failure::new("association_required"))?;
        let session = fresh.session_id.clone();
        let asked = attempt.to_owned();
        let id = bundle.sha256.clone();
        let ending = actor
            .call(move |r| {
                let last = super::analysis::last_turn(&r.root, &id);
                Ok(last.and_then(|turn| r.match_ending(&session, &asked, turn)))
            })
            .await?
            .map_or_else(String::new, |ending| format!("?ending={ending}"));
        let path = format!(
            "/api/games/{}/attempts/{attempt}/analysis",
            fresh.session_id
        );
        if fresh.phase.as_deref() != Some("reported") {
            return Err(Failure::new("game_not_completed"));
        }
        lease.before_details(&tickets).await?;
        check(&actor.epoch, expected)?;
        let bytes = payload.len() as u64;
        if let Ok(mut p) = progress.lock() {
            p.total_bytes = bytes;
            p.state = "uploading".into()
        }
        actor.notify();
        let response = lease
            .send(
                reqwest::Method::POST,
                &format!("{path}{ending}"),
                None,
                Some((payload.into(), bytes)),
            )
            .await?;
        if !details_received(&response, attempt) {
            return Err(Failure::new("upload_interrupted"));
        }
        check(&actor.epoch, expected)?;
        bundle.artifact_id = Some(attempt.to_owned());
        bundle.server_completed = true;
        save(&root, &bundle).await?;
        finish(&actor, &lease, &context, &tickets, expected).await?;
        lease.current()?;
        bundle.local_reconciled = true;
        if let Ok(mut p) = progress.lock() {
            p.sent_bytes = bytes
        }
        return archive_receipt(&root, &bundle);
    }
    // Only the legacy transport fixtures exercise multipart match uploads.
    if !cfg!(test) {
        return Err(Failure::new("bundle_incomplete"));
    }
    let target = Target::Canonical { context, tickets };
    transfer(
        &actor,
        &lease,
        &root,
        expected,
        &progress,
        &mut bundle,
        &target,
    )
    .await
}
async fn transfer(
    actor: &Actor,
    lease: &impl Transport,
    root: &Path,
    expected: u64,
    progress: &Arc<std::sync::Mutex<Progress>>,
    bundle: &mut Bundle,
    target: &Target,
) -> Result<()> {
    target.validate(actor, lease, expected).await?;
    if let Ok(mut p) = progress.lock() {
        p.total_bytes = bundle.bytes;
        p.state = "uploading".into();
    }
    actor.notify();
    let mut already_uploaded = false;
    if bundle.init_terminal {
        return Err(Failure::new("upload_recovery_required"));
    }
    if bundle.init.is_some() || bundle.upload_id.is_none() {
        if bundle.init.is_none() && bundle.init_uncertain {
            return Err(Failure::new("upload_recovery_required"));
        }
        if bundle.init.is_none() {
            bundle.init = Some(InitRequest::new(bundle.bytes)?);
        }
        bundle.init_uncertain = true;
        save(root, bundle).await?;
        let init = bundle.init.as_ref().unwrap();
        let request_id = init.request_id.clone();
        let body =
            serde_json::to_value(init).map_err(|e| Failure::diagnostic("storage_failed", e))?;
        let mut response = Value::Null;
        for retry in 0..3 {
            target.validate(actor, lease, expected).await?;
            response = lease
                .send(
                    reqwest::Method::POST,
                    "/api/uploads/autosaves/init",
                    Some(body.clone()),
                    None,
                )
                .await?;
            if !matches!(
                response["status"].as_str(),
                Some("initializing" | "completing" | "cleanup_pending" | "cleaning")
            ) {
                break;
            }
            if retry == 2 {
                return Err(Failure::new("upload_interrupted"));
            }
            tokio::time::sleep(std::time::Duration::from_secs(2 << retry)).await;
        }
        if response["ok"] != true
            || response["requestId"] != request_id
            || response["partSizeBytes"].as_u64() != Some(PART_BYTES)
        {
            return Err(Failure::new("upload_recovery_required"));
        }
        match response["status"].as_str() {
            Some("pending_upload") => {}
            Some("uploaded")
                if bundle.artifact_id.is_some()
                    && bundle.parts.len() as u64 == bundle.bytes.div_ceil(PART_BYTES) =>
            {
                already_uploaded = true;
            }
            Some("closed" | "deleted") => {
                bundle.init_terminal = true;
                save(root, bundle).await?;
                return Err(Failure::new("upload_recovery_required"));
            }
            // An unregistered completed receipt must never acquire publication consent.
            _ => return Err(Failure::new("upload_recovery_required")),
        }
        let id = response["id"]
            .as_str()
            .filter(|v| super::model::valid_id(v))
            .ok_or_else(|| Failure::new("request_failed"))?;
        if bundle.upload_id.as_ref().is_some_and(|saved| saved != id) {
            return Err(Failure::new("upload_recovery_required"));
        }
        bundle.upload_id = Some(id.into());
        bundle.init_uncertain = false;
        save(root, bundle).await?;
    }
    let upload = bundle.upload_id.clone().unwrap();
    if bundle.artifact_id.is_none() {
        let fresh = target.validate(actor, lease, expected).await?;
        let (path, payload, publication) = match target {
            Target::Canonical { .. } => {
                let fresh = fresh.ok_or_else(|| Failure::new("association_required"))?;
                (
                    format!(
                        "/api/games/{}/attempts/{}/uploads",
                        fresh.session_id,
                        fresh.attempt_id.as_deref().unwrap()
                    ),
                    json!({"expectedVersion":fresh.session_version,"uploadId":upload,"sha256":bundle.sha256,"captureVersion":CAPTURE_VERSION}),
                    "public-after-match",
                )
            }
            Target::External(intent) => (
                format!("/api/external-games/{}/uploads", intent.game_id),
                json!({"uploadId":upload,"sha256":bundle.sha256,"captureVersion":CAPTURE_VERSION}),
                "public-after-verification",
            ),
        };
        let response = lease
            .send(reqwest::Method::POST, &path, Some(payload), None)
            .await?;
        if response
            .get("publication")
            .is_some_and(|p| p != publication)
            || (response["publication"] != publication && response["idempotent"] != true)
        {
            return Err(Failure::new("request_failed"));
        }
        bundle.artifact_id = Some(
            response["artifactId"]
                .as_str()
                .filter(|v| super::model::valid_id(v))
                .ok_or_else(|| Failure::new("request_failed"))?
                .into(),
        );
        save(root, bundle).await?;
    }
    let count = bundle.bytes.div_ceil(PART_BYTES) as u32;
    if already_uploaded && (1..=count).any(|n| !bundle.parts.iter().any(|p| p.part_number == n)) {
        return Err(Failure::new("upload_recovery_required"));
    }
    for number in 1..=count {
        if bundle.parts.iter().any(|p| p.part_number == number) {
            continue;
        }
        target.validate(actor, lease, expected).await?;
        let offset = u64::from(number - 1) * PART_BYTES;
        let length = (bundle.bytes - offset).min(PART_BYTES);
        // ReaderStream has one 64 KiB buffer; no ZIP or 80 MiB part Vec is allocated.
        let mut file = tokio::fs::File::open(root.join("bundle.zip"))
            .await
            .map_err(|e| Failure::diagnostic("recording_missing", e))?;
        file.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        let stream = tokio_util::io::ReaderStream::with_capacity(file.take(length), CHUNK);
        let response = lease
            .send(
                reqwest::Method::PUT,
                &format!("/api/uploads/autosaves/{upload}/parts/{number}"),
                None,
                Some((reqwest::Body::wrap_stream(stream), length)),
            )
            .await?;
        check(&actor.epoch, expected)?;
        let part = acknowledged_part(&response, number)?;
        bundle.parts.push(part);
        bundle.parts.sort_by_key(|p| p.part_number);
        save(root, bundle).await?;
        if let Ok(mut p) = progress.lock() {
            p.sent_bytes = (u64::from(number) * PART_BYTES).min(bundle.bytes);
        }
        actor.notify();
    }
    target.validate(actor, lease, expected).await?;
    let response = lease
        .send(
            reqwest::Method::POST,
            &format!("/api/uploads/autosaves/{upload}/complete"),
            Some(json!({"parts":bundle.parts})),
            None,
        )
        .await?;
    if response["ok"] != true
        || response["id"].as_str() != Some(upload.as_str())
        || response["size"].as_u64() != Some(bundle.bytes)
    {
        return Err(Failure::new("upload_interrupted"));
    }
    check(&actor.epoch, expected)?;
    bundle.server_completed = true;
    save(root, bundle).await?;
    target.finish(actor, lease, expected).await?;
    lease.current()?;
    bundle.local_reconciled = true;
    archive_receipt(root, bundle)?;
    Ok(())
}
pub(super) fn read_bundle(root: &Path) -> Result<Option<Bundle>> {
    let path = root.join("upload.json");
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(Failure::diagnostic("storage_failed", e)),
    };
    let mut bytes = Vec::new();
    file.take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    if bytes.len() > 1024 * 1024 {
        return Err(Failure::new("upload_recovery_required"));
    }
    let bundle: Bundle = serde_json::from_slice(&bytes)
        .map_err(|e| Failure::diagnostic("upload_recovery_required", e))?;
    validate_bundle(bundle).map(Some)
}
pub(super) fn validate_bundle(bundle: Bundle) -> Result<Bundle> {
    if bundle.schema_version != 1
        || (bundle.local_reconciled && !bundle.server_completed)
        || (bundle.context.is_some() == bundle.external.is_some())
        || bundle.tickets.len() > ZIP_SAVES
        || bundle.parts.len() > 7
        || bundle.bytes == 0
        || bundle.bytes > ZIP_LIMIT
        || bundle
            .init
            .as_ref()
            .is_some_and(|init| !init.valid(bundle.bytes))
        || bundle.sha256.len() != 64
        || !bundle
            .sha256
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(Failure::new("upload_recovery_required"));
    }
    let count = bundle.bytes.div_ceil(PART_BYTES) as u32;
    if bundle.parts.iter().enumerate().any(|(index, part)| {
        part.part_number == 0
            || part.part_number > count
            || part.etag.is_empty()
            || part.etag.len() > 256
            || part.etag.chars().any(char::is_control)
            || bundle.parts[..index]
                .iter()
                .any(|old| old.part_number == part.part_number)
    }) {
        return Err(Failure::new("upload_recovery_required"));
    }
    Ok(bundle)
}
fn archive_receipt(root: &Path, bundle: &Bundle) -> Result<()> {
    if !bundle.server_completed || !bundle.local_reconciled {
        return Err(Failure::new("upload_recovery_required"));
    }
    // Record the finished state first, so an interrupted removal is completed on the next open.
    persist(&root.join("upload.json"), bundle)?;
    let base = root
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| Failure::new("upload_recovery_required"))?;
    if let Err(error) = super::receipt_store::Receipts::read_only(base).discard_local(root, None) {
        eprintln!("[companion:receipt] {error:?}");
    }
    Ok(())
}
pub(super) async fn identity(lease: &impl Transport) -> Result<(String, String)> {
    let response = lease
        .send(reqwest::Method::GET, "/api/account/session", None, None)
        .await?;
    let user = &response["user"];
    let owner = user["accountId"]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 128)
        .ok_or_else(|| Failure::new("sign_in_required"))?;
    let player = user["playerId"]
        .as_str()
        .filter(|v| super::model::valid_id(v))
        .ok_or_else(|| Failure::new("sign_in_required"))?;
    Ok((owner.into(), player.into()))
}
async fn verify_owner(lease: &impl Transport, owner: &str, player: &str) -> Result<()> {
    let current = identity(lease).await?;
    if current.0 != owner || current.1 != player {
        return Err(Failure::new("account_changed"));
    }
    Ok(())
}

#[cfg(test)]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManualDraft {
    command_key: String,
    account_id: String,
    player_id: String,
    intent: Option<ExternalContribution>,
}

// Only native file-picker paths enter here. External targets never enter CaptureStore's upload queue.
#[cfg(test)]
pub async fn manual_start(
    actor: Actor,
    lease: impl Transport,
    paths: Vec<PathBuf>,
    root: PathBuf,
    expected: u64,
    progress: Arc<std::sync::Mutex<Progress>>,
    operation: Option<super::components::Busy>,
) -> Result<()> {
    check(&actor.epoch, expected)?;
    lease.current()?;
    if paths.is_empty() || paths.len() > 512 {
        return Err(Failure::new("bundle_incomplete"));
    }
    let (account_id, player_id) = identity(&lease).await?;
    let journal = super::receipt_store::Receipts::open(&root)?;
    let root = journal.manual(&account_id, &player_id, true)?;
    set_receipt(&progress, &root);
    let existing = super::model::load::<ManualDraft>(&root.join("manual-intent.json"), 64 * 1024);
    let mut draft = if let Some(draft) = existing {
        if draft.account_id != account_id || draft.player_id != player_id {
            return Err(Failure::new("account_changed"));
        }
        draft
    } else {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).map_err(|e| Failure::diagnostic("storage_failed", e))?;
        ManualDraft {
            command_key: format!(
                "manual-{}",
                bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
            ),
            account_id,
            player_id,
            intent: None,
        }
    };
    persist(&root.join("manual-intent.json"), &draft)?;
    if draft.intent.is_none() {
        let response = lease
            .send(
                reqwest::Method::POST,
                "/api/external-games",
                Some(json!({"action":"upload-finished-game","commandKey":draft.command_key})),
                None,
            )
            .await?;
        let intent: ExternalContribution = serde_json::from_value(response)
            .map_err(|e| Failure::diagnostic("request_failed", e))?;
        verify_intent(&intent, &draft.account_id, &draft.player_id)?;
        draft.intent = Some(intent);
        persist(&root.join("manual-intent.json"), &draft)?;
    }
    let intent = draft
        .intent
        .clone()
        .ok_or_else(|| Failure::new("request_failed"))?;
    verify_intent(&intent, &draft.account_id, &draft.player_id)?;
    let dir = root.clone();
    let epoch = actor.epoch.clone();
    let guard = operation.clone();
    let target = intent.clone();
    let mut bundle = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        match fs::remove_file(dir.join("bundle.zip")) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(Failure::diagnostic("storage_failed", e)),
        }
        manual_bundle(&dir, paths, target, &epoch, expected)
    })
    .await
    .map_err(|e| Failure::diagnostic("bundle_failed", e))??;
    save(&root, &bundle).await?;
    if let Ok(mut p) = progress.lock() {
        p.external_game_id = Some(intent.game_id.clone());
    }
    transfer(
        &actor,
        &lease,
        &root,
        expected,
        &progress,
        &mut bundle,
        &Target::External(intent),
    )
    .await?;
    let _ = fs::remove_file(root.join("manual-intent.json"));
    Ok(())
}
pub async fn manual_resume(
    actor: Actor,
    lease: impl Transport,
    root: PathBuf,
    expected: u64,
    progress: Arc<std::sync::Mutex<Progress>>,
    operation: Option<super::components::Busy>,
) -> Result<()> {
    let (owner, player) = identity(&lease).await?;
    let journal = super::receipt_store::Receipts::open(&root)?;
    let root = journal.manual(&owner, &player, false)?;
    manual_resume_pinned(actor, lease, root, expected, progress, operation).await
}
async fn manual_resume_pinned(
    actor: Actor,
    lease: impl Transport,
    root: PathBuf,
    expected: u64,
    progress: Arc<std::sync::Mutex<Progress>>,
    operation: Option<super::components::Busy>,
) -> Result<()> {
    set_receipt(&progress, &root);
    let mut bundle = read_bundle(&root)?.ok_or_else(|| Failure::new("manual_select_again"))?;
    let intent = bundle
        .external
        .clone()
        .ok_or_else(|| Failure::new("upload_recovery_required"))?;
    verify_intent(&intent, &intent.account_id, &intent.player_id)?;
    verify_owner(&lease, &intent.account_id, &intent.player_id).await?;
    check(&actor.epoch, expected)?;
    if bundle.context.is_some()
        || !bundle.tickets.is_empty()
        || (bundle.init_uncertain && bundle.init.is_none())
    {
        return Err(Failure::new("upload_recovery_required"));
    }
    if let Ok(mut p) = progress.lock() {
        p.external_game_id = Some(intent.game_id.clone());
    }
    if !bundle.server_completed {
        let path = root.join("bundle.zip");
        let sha = bundle.sha256.clone();
        let bytes = bundle.bytes;
        let epoch = actor.epoch.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = operation;
            verify_bundle(&path, &sha, bytes, &epoch, expected)
        })
        .await
        .map_err(|e| Failure::diagnostic("bundle_failed", e))??;
        transfer(
            &actor,
            &lease,
            &root,
            expected,
            &progress,
            &mut bundle,
            &Target::External(intent),
        )
        .await?;
    } else {
        if bundle.artifact_id.is_none() {
            return Err(Failure::new("upload_completed_unlinked"));
        }
        bundle.local_reconciled = true;
        archive_receipt(&root, &bundle)?;
    }
    let _ = fs::remove_file(root.join("manual-intent.json"));
    Ok(())
}
fn verify_intent(intent: &ExternalContribution, owner: &str, player: &str) -> Result<()> {
    if intent.archive_kind != "external"
        || intent.account_id != owner
        || intent.player_id != player
        || !super::model::valid_id(&intent.game_id)
        || intent.completion != "uploader-attested"
        || intent.publication != "public-after-verification"
        || intent.upload_mode != "manual-only"
    {
        return Err(Failure::new("account_changed"));
    }
    Ok(())
}
#[cfg(test)]
fn manual_bundle(
    root: &Path,
    paths: Vec<PathBuf>,
    intent: ExternalContribution,
    epoch: &AtomicU64,
    expected: u64,
) -> Result<Bundle> {
    fs::create_dir_all(root).map_err(|e| Failure::diagnostic("storage_failed", e))?;
    let (stage, file) = super::receipt_store::ZipStage::create(root)?;
    let mut zip = zip::ZipWriter::new(BoundedFile {
        file,
        max: ZIP_LIMIT,
    });
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let mut buffer = [0; CHUNK];
    let mut captures = vec![];
    let mut total = 0u64;
    for (index, path) in paths.into_iter().enumerate() {
        check(epoch, expected)?;
        if !path
            .extension()
            .is_some_and(|e| e.to_string_lossy().eq_ignore_ascii_case("Civ6Save"))
        {
            return Err(Failure::new("recording_missing"));
        }
        let mut options_open = fs::OpenOptions::new();
        options_open.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options_open.custom_flags(0x00200000);
        }
        let mut file = options_open
            .open(path)
            .map_err(|e| Failure::diagnostic("recording_missing", e))?;
        let before = file
            .metadata()
            .map_err(|e| Failure::diagnostic("recording_missing", e))?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if before.file_attributes() & 0x400 != 0 {
                return Err(Failure::new("recording_missing"));
            }
        }
        if !before.is_file() || before.len() == 0 {
            return Err(Failure::new("recording_missing"));
        }
        total = total.saturating_add(before.len());
        if total > ZIP_LIMIT {
            return Err(Failure::new("upload_limit"));
        }
        let name = format!("saves/{index:04}.Civ6Save");
        zip.start_file(&name, options)
            .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        let mut hash = Sha256::new();
        let mut read = 0u64;
        loop {
            check(epoch, expected)?;
            let n = file
                .read(&mut buffer)
                .map_err(|e| Failure::diagnostic("recording_missing", e))?;
            if n == 0 {
                break;
            }
            read += n as u64;
            if read > before.len() {
                return Err(Failure::new("recording_changed"));
            }
            hash.update(&buffer[..n]);
            zip.write_all(&buffer[..n])
                .map_err(|e| Failure::diagnostic("upload_limit", e))?;
        }
        let after = file
            .metadata()
            .map_err(|e| Failure::diagnostic("recording_missing", e))?;
        if read != before.len()
            || before.len() != after.len()
            || before.modified().ok() != after.modified().ok()
        {
            return Err(Failure::new("recording_changed"));
        }
        captures.push(json!({"file":name,"sha256":format!("{:x}",hash.finalize()),"bytes":read}));
    }
    zip.start_file("quality.json", options)
        .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
    serde_json::to_writer(&mut zip,&json!({"schemaVersion":1,"source":"manual-selection","coverage":"unknown","semanticValidation":"unavailable","silentlyDownsampled":false,"captures":captures}))
        .map_err(|e|Failure::diagnostic("bundle_failed",e))?;
    let mut file = zip
        .finish()
        .map_err(|e| Failure::diagnostic("bundle_failed", e))?
        .file;
    file.sync_all()
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    let bytes = file
        .metadata()
        .map_err(|e| Failure::diagnostic("storage_failed", e))?
        .len();
    file.rewind()
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    let mut hash = Sha256::new();
    loop {
        check(epoch, expected)?;
        let n = file
            .read(&mut buffer)
            .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    let sha256 = format!("{:x}", hash.finalize());
    drop(file);
    stage.publish(root)?;
    Ok(Bundle {
        schema_version: 1,
        context: None,
        external: Some(intent),
        tickets: vec![],
        sha256,
        bytes,
        upload_id: None,
        artifact_id: None,
        init: Some(InitRequest::new(bytes)?),
        init_terminal: false,
        init_uncertain: false,
        parts: vec![],
        server_completed: false,
        local_reconciled: false,
        paused: false,
        disposition: None,
    })
}
fn acknowledged_part(response: &Value, number: u32) -> Result<Part> {
    let etag = response["etag"]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 256 && !v.chars().any(char::is_control));
    if response["ok"] != true
        || response["partNumber"].as_u64() != Some(u64::from(number))
        || etag.is_none()
    {
        return Err(Failure::new("upload_interrupted"));
    }
    Ok(Part {
        part_number: number,
        etag: etag.unwrap().into(),
    })
}
fn verify_bundle(
    path: &Path,
    hash: &str,
    size: u64,
    epoch: &AtomicU64,
    expected: u64,
) -> Result<()> {
    let mut file = File::open(path).map_err(|e| Failure::diagnostic("recording_missing", e))?;
    if file
        .metadata()
        .map_err(|e| Failure::diagnostic("recording_missing", e))?
        .len()
        != size
    {
        return Err(Failure::new("recording_changed"));
    }
    let mut buffer = [0; CHUNK];
    let mut digest = Sha256::new();
    loop {
        check(epoch, expected)?;
        let n = file
            .read(&mut buffer)
            .map_err(|e| Failure::diagnostic("bundle_failed", e))?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
    }
    if format!("{:x}", digest.finalize()) != hash {
        return Err(Failure::new("recording_changed"));
    }
    Ok(())
}
async fn refresh(lease: &impl Transport, context: &CaptureContext) -> Result<CaptureContext> {
    let fresh = lease.context(&context.session_id).await?;
    if !fresh.same_attempt(context) {
        return Err(Failure::new("association_changed"));
    }
    Ok(fresh)
}
async fn validate(
    actor: &Actor,
    lease: &impl Transport,
    context: &CaptureContext,
    tickets: &[Upload],
    expected: u64,
) -> Result<()> {
    check(&actor.epoch, expected)?;
    let context = context.clone();
    let tickets = tickets.to_vec();
    let credentials = lease.queued_credentials();
    actor
        .call(move |r| {
            credentials()?;
            check(&r.epoch, expected)?;
            r.validate_tickets(&tickets, &context)
        })
        .await
}
async fn finish(
    actor: &Actor,
    lease: &impl Transport,
    context: &CaptureContext,
    tickets: &[Upload],
    expected: u64,
) -> Result<()> {
    lease.current()?;
    let fresh = refresh(lease, context).await?;
    let tickets = tickets.to_vec();
    let credentials = lease.queued_credentials();
    actor
        .call(move |r| {
            credentials()?;
            check(&r.epoch, expected)?;
            r.finish(&tickets, &fresh)
        })
        .await
}

fn set_receipt(progress: &Arc<std::sync::Mutex<Progress>>, root: &Path) {
    if let Ok(mut progress) = progress.lock() {
        progress.receipt_id = root.file_name().and_then(|v| v.to_str()).map(str::to_owned);
    }
}
#[path = "upload_recovery.rs"]
mod recovery;
pub(super) use recovery::{pause_receipt, recover, recovery_items, RecoveryAction};

pub async fn automatic_run(
    actor: Actor,
    lease: impl Transport,
    session: String,
    root: PathBuf,
    expected: u64,
    progress: Arc<std::sync::Mutex<Progress>>,
    operation: Option<super::components::Busy>,
) -> Result<()> {
    lease.current()?;
    let context = lease.context(&session).await?;
    let current = context.clone();
    if !actor.call(move |r| Ok(r.upload_ready(&current))).await? {
        return Err(Failure::new("game_not_completed"));
    }
    check(&actor.epoch, expected)?;
    let root = super::receipt_store::Receipts::open(&root)?.canonical_automatic(&context)?;
    run_pinned(actor, lease, context, root, expected, progress, operation).await
}

pub fn storage_summary(root: &Path) -> (u64, bool, bool) {
    let mut bytes = 0u64;
    let mut incomplete = false;
    let mut pending = root.join("upload.json").exists() || root.join("manual-intent.json").exists();
    for name in [
        "upload.json",
        "bundle.zip",
        "manual-intent.json",
        "last-completed.json",
    ] {
        if let Ok(meta) = root.join(name).metadata() {
            bytes = bytes.saturating_add(meta.len());
        }
    }
    let paths = match super::receipt_store::Receipts::read_only(root).paths() {
        Ok(paths) => paths,
        Err(_) => return (bytes, true, true),
    };
    for (_, path) in paths {
        for name in [
            "upload.json",
            "bundle.zip",
            "prepare.json",
            "manual-intent.json",
        ] {
            match path.join(name).metadata() {
                Ok(meta) => bytes = bytes.saturating_add(meta.len()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => incomplete = true,
            }
        }
        match read_bundle(&path) {
            Ok(Some(bundle)) => pending |= bundle.unresolved(),
            Ok(None) => {
                pending |= !super::model::load::<Value>(&path.join("prepare.json"), 64 * 1024)
                    .is_some_and(|p| p["disposed"] == true)
            }
            Err(_) => {
                pending = true;
                incomplete = true;
            }
        }
    }
    (bytes, incomplete, pending)
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn details_package(extra: Value) -> Vec<u8> {
        let mut data = json!({"version":1,"report":{},"samples":[],"first":"YQ==","logs":[]});
        for (key, value) in extra.as_object().unwrap() {
            data[key] = value.clone();
        }
        let mut zip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        serde_json::to_writer(&mut zip, &data).unwrap();
        zip.finish().unwrap()
    }

    #[test]
    fn game_details_finish_for_every_acknowledged_outcome_of_this_attempt() {
        for status in ["stored", "confirmed", "retained", "mismatch"] {
            let response = json!({"artifactId":"attempt-a","status":status});
            assert!(details_received(&response, "attempt-a"));
            assert!(!details_received(&response, "attempt-b"));
        }
        assert!(!details_received(
            &json!({"artifactId":"attempt-a","status":"pending"}),
            "attempt-a"
        ));
    }

    #[test]
    fn game_details_accept_missing_logs_and_reject_extra_saves_or_logs() {
        let valid = details_package(json!({}));
        check_details(&valid).unwrap();
        assert!(check_details(&[valid.clone(), valid].concat()).is_err());
        for name in [
            "CombatLog.csv",
            "AI_MayhemTracker.csv",
            "City_BuildQueue.csv",
            "DiplomacyDeals.log",
        ] {
            check_details(&details_package(
                json!({"logs":[{"name":name,"text":"data"}]}),
            ))
            .unwrap();
        }
        for extra in [
            json!({"last":"Yg=="}),
            json!({"first":""}),
            json!({"logs":[{"name":"Player_Stats.csv","text":"data"}]}),
        ] {
            assert!(check_details(&details_package(extra)).is_err());
        }
    }

    #[test]
    fn acknowledgement_is_for_exact_part_and_success_only() {
        assert!(acknowledged_part(&json!({"ok":true,"partNumber":2,"etag":"accepted"}), 2).is_ok());
        for value in [
            json!({"ok":false,"partNumber":2,"etag":"accepted"}),
            json!({"ok":true,"partNumber":1,"etag":"accepted"}),
            json!({"ok":true,"partNumber":2,"etag":""}),
        ] {
            assert!(acknowledged_part(&value, 2).is_err());
        }
    }
    #[test]
    fn a_match_too_big_for_one_upload_keeps_the_newest_save_of_each_turn_spread_evenly() {
        let temp = tempfile::tempdir().unwrap();
        // Turn 1 was saved twice, and the last entry is a log rather than a save.
        let turns = [1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0];
        let config = civup_native::Config {
            server: "test".into(),
            ..Default::default()
        };
        let root = temp.path().join("store");
        let mut store = civup_native::CaptureStore::open(root, config).unwrap();
        let hashes = turns.map(|turn| {
            let header = super::super::save_header::tests::header_at(turn, &[]);
            store.import_save(&header, 1000).unwrap()
        });
        let inputs = || {
            turns
                .iter()
                .enumerate()
                .map(|(id, &turn)| {
                    let ticket = Upload {
                        id: id as i64,
                        sha256: String::new(),
                        bytes: 1000,
                        session: String::new(),
                        attempt: String::new(),
                        revision: 1,
                        idempotency_key: String::new(),
                        failures: 0,
                        kind: if turn == 0 { "combat_journal" } else { "save" }.into(),
                    };
                    (ticket, store.open_export(&hashes[id]).unwrap())
                })
                .collect::<Inputs>()
        };
        let kept = |count, bytes| {
            let (kept, left) = fit(inputs(), count, bytes).unwrap();
            assert_eq!(kept.len() + left.len(), turns.len());
            kept.iter().map(|(t, _)| t.id).collect::<Vec<_>>()
        };
        assert_eq!(kept(11, 11_000), (0..11).collect::<Vec<_>>());
        assert_eq!(kept(10, 11_000), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        assert_eq!(kept(6, 11_000), [1, 3, 5, 7, 9, 10]);
        assert_eq!(kept(11, 4_500), [1, 5, 9, 10]);
        assert_eq!(kept(11, 1), [1, 9, 10]);
        // A save too big to be read stays out instead of taking a place.
        let mut big = inputs();
        big[9].0.bytes = MAX_SAVE_BYTES + 1;
        let (kept, left) = fit(big, 11, u64::MAX).unwrap();
        assert_eq!((kept.len(), left[0].id), (10, 9));
        let mut big = inputs();
        big.iter_mut().for_each(|i| i.0.bytes = MAX_SAVE_BYTES + 1);
        assert_eq!(fit(big, 11, u64::MAX).err().unwrap().code, "upload_limit");
    }
    #[test]
    fn zip_bound_and_cancel_do_not_silently_downsample() {
        let temp = tempfile::tempfile().unwrap();
        let mut bounded = BoundedFile { file: temp, max: 8 };
        bounded.write_all(&[0; 8]).unwrap();
        assert!(bounded.write_all(&[1]).is_err());
        let epoch = AtomicU64::new(4);
        assert!(check(&epoch, 3).is_err());
        assert!(check(&epoch, 4).is_ok());
    }
}

#[cfg(test)]
#[path = "upload_tests.rs"]
mod integration_tests;
