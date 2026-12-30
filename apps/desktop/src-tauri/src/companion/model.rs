use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub type Result<T> = std::result::Result<T, Failure>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub code: String,
    /// The turns whose files are damaged.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub turns: Vec<u32>,
}
impl Failure {
    pub fn new(code: &str) -> Self {
        Self {
            code: code.into(),
            turns: Vec::new(),
        }
    }
    pub fn diagnostic(code: &str, error: impl std::fmt::Debug) -> Self {
        eprintln!("[companion:{code}] {error:?}");
        Self::new(code)
    }
}
impl From<civup_native::Error> for Failure {
    fn from(error: civup_native::Error) -> Self {
        let code = match error {
            civup_native::Error::StorageFull => "storage_full",
            civup_native::Error::NotAuthorized => "association_required",
            civup_native::Error::NotFound => "recording_missing",
            civup_native::Error::AlreadyOpen => "archive_busy",
            civup_native::Error::ExportWhileRecording => "stop_recording",
            civup_native::Error::ExportCancelled => "export_cancelled",
            civup_native::Error::ExportSourceChanged => "save_damaged",
            civup_native::Error::ArchiveNotReady => "archive_not_ready",
            civup_native::Error::InUse => "recorder_busy",
            _ => "recording_failed",
        };
        Self::diagnostic(code, error)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Preferences {
    #[serde(default = "enabled")]
    pub record: bool,
    /// Loaded from the server's own file, so this one is never read back.
    #[serde(default = "enabled")]
    pub auto_upload: bool,
    #[serde(default = "default_retention")]
    pub retention_days: u16,
    #[serde(default)]
    pub save_folders: Vec<std::path::PathBuf>,
    #[serde(default)]
    pub save_folders_cleared: bool,
    #[serde(default)]
    pub forgotten_folders: Vec<PathBuf>,
    pub game_folder: Option<std::path::PathBuf>,
    #[serde(default = "enabled")]
    pub bge_auto: bool,
    #[serde(default = "enabled")]
    pub bridge_enabled: bool,
    #[serde(default)]
    pub bridge_dx12: bool,
    /// Opens the pace window by itself during a game.
    /// Loaded from its own file: older versions wrote it as on without anyone choosing that.
    #[serde(default)]
    pub overlay: bool,
}
fn enabled() -> bool {
    true
}
fn default_retention() -> u16 {
    30
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            record: enabled(),
            auto_upload: enabled(),
            retention_days: 30,
            save_folders: vec![],
            save_folders_cleared: false,
            forgotten_folders: vec![],
            game_folder: None,
            bge_auto: enabled(),
            bridge_enabled: enabled(),
            bridge_dx12: false,
            overlay: false,
        }
    }
}

pub fn autosave_candidates(documents: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    [
        "Sid Meier's Civilization VI",
        "Sid Meier's Civilization VI (Epic)",
    ]
    .into_iter()
    .flat_map(move |game| {
        let saves = documents.join("My Games").join(game).join("Saves");
        ["Multi", "Single"].map(|mode| saves.join(mode).join("auto"))
    })
}
impl Preferences {
    pub fn validate(&self) -> Result<()> {
        if self.save_folders.len() > 8
            || !(1..=365).contains(&self.retention_days)
            || self
                .save_folders
                .iter()
                .map(|p| p.as_os_str().len())
                .sum::<usize>()
                > 16 * 1024
        {
            return Err(Failure::new("invalid_preferences"));
        }
        if serde_json::to_vec(self).map_or(true, |v| v.len() > 32 * 1024) {
            return Err(Failure::new("invalid_preferences"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureContext {
    pub schema_version: u32,
    pub status: String,
    pub account_id: Option<String>,
    pub player_id: String,
    pub session_id: String,
    pub match_id: Option<String>,
    pub attempt_id: Option<String>,
    pub revision: Option<u64>,
    pub session_version: u64,
    pub settings_revision: Option<u64>,
    pub expires_at: u64,
    pub phase: Option<String>,
    pub publication: Option<String>,
    #[serde(default)]
    pub slots: Vec<CaptureSlot>,
    pub settings: Option<serde_json::Value>,
    pub save_window: Option<SaveWindow>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SaveWindow {
    pub after: u64,
    pub before: Option<u64>,
}

impl SaveWindow {
    pub fn end(&self, now: u64) -> u64 {
        self.before.unwrap_or(now).min(now)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSlot {
    pub slot: u8,
    pub player_id: String,
    pub team: Option<i32>,
    /// The player's drafted leader. Older servers send none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leader: Option<String>,
}
// A seat is the same seat whether or not it was saved with its leader.
impl PartialEq for CaptureSlot {
    fn eq(&self, other: &Self) -> bool {
        (self.slot, &self.player_id, self.team) == (other.slot, &other.player_id, other.team)
    }
}
impl Eq for CaptureSlot {}
impl CaptureContext {
    pub fn validate(&self, session: &str, owner: &str, player: &str, now: u64) -> Result<()> {
        if self.schema_version != 1
            || self.status != "associated"
            || self.account_id.as_deref() != Some(owner)
            || self.player_id != player
            || self.session_id != session
            || !valid_id(session)
            || !self.attempt_id.as_deref().is_some_and(valid_id)
            || !self.match_id.as_deref().is_some_and(valid_id)
            || self.revision.is_none()
            || self.settings_revision.is_none()
            || self.publication.as_deref() != Some("public-after-match")
            || !matches!(self.phase.as_deref(), Some("active" | "reported"))
            || self.expires_at <= now
            || self.expires_at > now.saturating_add(125_000)
        {
            return Err(Failure::new("association_required"));
        }
        Ok(())
    }
    pub fn association(&self) -> Result<civup_native::ServerAssociation> {
        let association = civup_native::ServerAssociation::from_authenticated_server(
            self.account_id
                .clone()
                .ok_or_else(|| Failure::new("association_required"))?,
            self.session_id.clone(),
            self.attempt_id
                .clone()
                .ok_or_else(|| Failure::new("association_required"))?,
            self.revision
                .ok_or_else(|| Failure::new("association_required"))?,
            self.expires_at,
        )?;
        let association = association.on(&crate::account::server_key());
        Ok(match &self.save_window {
            Some(window) => association.starting_after(window.after),
            None => association,
        })
    }
    pub fn same_attempt(&self, other: &Self) -> bool {
        self.account_id == other.account_id
            && self.player_id == other.player_id
            && self.session_id == other.session_id
            && self.match_id == other.match_id
            && self.attempt_id == other.attempt_id
            && self.revision == other.revision
            && self.settings_revision == other.settings_revision
    }
}
pub fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
}
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}
pub fn persist(path: &Path, value: &impl Serialize) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| Failure::new("storage_failed"))?;
    fs::create_dir_all(parent).map_err(|e| Failure::diagnostic("storage_failed", e))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    serde_json::to_writer(&mut file, value)
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    file.flush()
        .and_then(|_| file.as_file().sync_all())
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    file.persist(path)
        .map_err(|e| Failure::diagnostic("storage_failed", e))?;
    Ok(())
}
pub fn load<T: serde::de::DeserializeOwned>(path: &Path, maximum: u64) -> Option<T> {
    let file = fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(maximum + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > maximum {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}
pub fn recorder_identity(path: &Path) -> Result<String> {
    if let Some(id) = load::<String>(path, 256).filter(|id| {
        id.len() == 42
            && id.starts_with("companion-")
            && id.bytes().skip(10).all(|b| b.is_ascii_hexdigit())
    }) {
        return Ok(id);
    }
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| Failure::diagnostic("recording_failed", e))?;
    let id = format!(
        "companion-{}",
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    );
    persist(path, &id)?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unset_recording_preferences_are_enabled_and_explicit_off_is_preserved() {
        let defaults: Preferences = serde_json::from_str("{}").unwrap();
        assert!(defaults.record && defaults.auto_upload && defaults.bge_auto);
        let saved: Preferences =
            serde_json::from_str(r#"{"record":false,"autoUpload":false,"bgeAuto":false}"#).unwrap();
        assert!(!saved.record && !saved.auto_upload && !saved.bge_auto);
    }

    #[test]
    fn discovers_both_game_modes_under_redirected_documents() {
        let redirected = Path::new("OneDrive").join("Documents");
        let folders = autosave_candidates(&redirected).collect::<Vec<_>>();
        assert_eq!(folders.len(), 4);
        for pair in folders.chunks_exact(2) {
            assert!(pair
                .iter()
                .all(|p| p.starts_with(redirected.join("My Games"))));
            assert!(pair[0].ends_with("Saves/Multi/auto"));
            assert!(pair[1].ends_with("Saves/Single/auto"));
        }
    }

    #[test]
    fn association_requires_current_authenticated_canonical_attempt() {
        let context: CaptureContext = serde_json::from_value(serde_json::json!({
            "schemaVersion":1,"status":"associated","accountId":"account-a","playerId":"player-a",
            "sessionId":"session-a","matchId":"match-a","attemptId":"attempt-a","revision":3,
            "sessionVersion":8,"settingsRevision":2,"expiresAt":121000,"phase":"active","publication":"public-after-match"
        })).unwrap();
        assert!(context
            .validate("session-a", "account-a", "player-a", 1000)
            .is_ok());
        for (session, owner, player, now) in [
            ("session-b", "account-a", "player-a", 1000),
            ("session-a", "account-b", "player-a", 1000),
            ("session-a", "account-a", "player-b", 1000),
            ("session-a", "account-a", "player-a", 121000),
        ] {
            assert!(context.validate(session, owner, player, now).is_err());
        }
        let mut missing = context.clone();
        missing.attempt_id = None;
        assert!(missing
            .validate("session-a", "account-a", "player-a", 1000)
            .is_err());
        let mut changed = context.clone();
        changed.settings_revision = Some(4);
        assert!(!context.same_attempt(&changed));
    }
}
