use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct Config {
    pub game_dir: Option<PathBuf>,
    /// Application-owned cache, not the game folder. No downloads happen during construction.
    pub cache_dir: PathBuf,
    /// Additional Steam installation/library roots. Discovery is read-only and never selects one.
    pub steam_roots: Vec<PathBuf>,
    pub release_cache_ttl: Duration,
}
impl Config {
    pub fn new(cache_dir: PathBuf) -> Self {
        Self {
            game_dir: None,
            cache_dir,
            steam_roots: Vec::new(),
            release_cache_ttl: Duration::from_secs(900),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Detect,
    Inspect,
    SelectGame,
    CheckRelease,
    Download,
    Install,
    Update,
    Remove,
    Recover,
    ClearCache,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallRequest {
    /// SHA-256 of the exact signed manifest returned by check_release(). Never a filesystem path.
    pub release_id: String,
    pub acknowledge_unverified_originals: bool,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InstallationState {
    Unmanaged,
    Installed,
    RepairRequired,
    RecoveryRequired,
}
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FileState {
    Missing,
    Unmanaged,
    Installed,
    RecordedOriginal,
    Changed,
}
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UpdateAvailability {
    Unknown,
    Current,
    Available,
    OlderRelease,
    RepairRequired,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledFile {
    pub name: String,
    pub state: FileState,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installation {
    pub game_dir: PathBuf,
    pub state: InstallationState,
    /// Better Game DLLs copied into the game by hand. CivUp doesn't manage these files.
    pub installed_by_hand: bool,
    pub custom_build: bool,
    /// Custom builds can report their own version independently of the ownership record.
    pub installed_version: Option<String>,
    pub recorded_version: Option<String>,
    pub originals_verified: Option<bool>,
    pub recovery_pending: bool,
    pub files: Vec<InstalledFile>,
    pub update: UpdateAvailability,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseFile {
    pub name: String,
    pub destination: String,
    pub size: u64,
    pub sha256: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    pub id: String,
    pub version: String,
    pub lobby_version: Option<String>,
    pub source_commit: Option<String>,
    pub checked_at_unix_ms: u64,
    pub from_cache: bool,
    pub downloaded: bool,
    pub files: Vec<ReleaseFile>,
    /// The signed release format does not declare supported game builds today.
    pub game_compatibility_verified: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationOutcome {
    pub operation: Operation,
    /// The operation completed even if the following read-only inspection failed.
    pub installation: Option<Installation>,
    pub inspection_error: Option<crate::ComponentError>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameCandidate {
    pub game_dir: PathBuf,
    pub steam_library: PathBuf,
}
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveryIssueCode {
    UnreadableSteamMetadata,
    InvalidSteamMetadata,
    UnsupportedGameLayout,
    TooManyLibraries,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryIssue {
    pub code: DiscoveryIssueCode,
    pub steam_library: PathBuf,
}
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detection {
    pub candidates: Vec<GameCandidate>,
    pub issues: Vec<DiscoveryIssue>,
}
