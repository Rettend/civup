use crate::Operation;
use bgd_updater::managed;
use serde::Serialize;
use std::fmt;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    Busy,
    UnsupportedPlatform,
    InvalidConfiguration,
    GamePathRequired,
    InvalidGamePath,
    InspectionFailed,
    ConsentRequired,
    AlreadyManaged,
    NotManaged,
    RecoveryRequired,
    GameRunning,
    ProcessCheckFailed,
    PermissionDenied,
    InstallationChanged,
    InstallationInvalid,
    FileAccessFailed,
    ReleaseCheckFailed,
    ReleaseDownloadFailed,
    ReleaseCheckRequired,
    ReleaseSelectionChanged,
    DowngradeBlocked,
    CacheUnavailable,
    Internal,
}
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorDetails {
    pub recovery_required: bool,
    pub acknowledgement_required: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentError {
    pub code: ErrorCode,
    pub operation: Operation,
    pub message: &'static str,
    pub details: ErrorDetails,
    /// Local diagnostics only. It is deliberately excluded from the UI/IPC serialization.
    #[serde(skip)]
    diagnostic: Option<String>,
}
impl ComponentError {
    pub(crate) fn new(code: ErrorCode, operation: Operation) -> Self {
        use ErrorCode::*;
        let message = match code {
            Busy => "Another DLL operation is in progress.",
            UnsupportedPlatform => "BGE installation is available only on Windows (x64).",
            InvalidConfiguration => "The DLL manager is not ready.",
            GamePathRequired => "Choose the Civilization VI folder first.",
            InvalidGamePath => "Choose the Civilization VI folder with Gathering Storm installed.",
            InspectionFailed => "Could not read the BGE installation files.",
            ConsentRequired => "Confirm that CivUp may keep the BGE files already in this game folder before installing.",
            AlreadyManaged => "BGE is already managed here. Choose Update instead.",
            NotManaged => "No managed BGE installation was found in this game folder.",
            RecoveryRequired => "Recover the interrupted DLL operation before continuing. Keep its recovery files.",
            GameRunning => "Close Civilization VI before changing its DLLs.",
            ProcessCheckFailed => "Could not check whether Civilization VI is closed.",
            PermissionDenied if matches!(operation, Operation::Inspect | Operation::SelectGame) => "CivUp does not have permission to read this game folder.",
            PermissionDenied => "CivUp does not have permission to change files in this game folder.",
            InstallationChanged => "The DLLs or their original backups changed. Preserve these files before repairing the game.",
            InstallationInvalid => "The DLL installation files could not be verified. Preserve them before repairing the game.",
            FileAccessFailed => "Could not access the DLL installation files.",
            ReleaseCheckFailed => "Could not check the latest BGE version.",
            ReleaseDownloadFailed => "The BGE files could not be downloaded and verified.",
            ReleaseCheckRequired => "Check for BGE updates before continuing.",
            ReleaseSelectionChanged => "The selected BGE version changed. Check for updates and choose it again.",
            DowngradeBlocked => "The selected BGE version is older than the installed version.",
            CacheUnavailable => "Could not prepare or clear the DLL download folder.",
            Internal => "The DLL operation could not be completed.",
        };
        Self {
            code,
            operation,
            message,
            details: ErrorDetails {
                recovery_required: code == RecoveryRequired,
                acknowledgement_required: code == ConsentRequired,
            },
            diagnostic: None,
        }
    }
    pub(crate) fn with_diagnostic(mut self, diagnostic: impl fmt::Display) -> Self {
        self.diagnostic = Some(diagnostic.to_string());
        self
    }
    pub fn diagnostic(&self) -> Option<&str> {
        self.diagnostic.as_deref()
    }
    pub(crate) fn installer(operation: Operation, error: managed::Error) -> Self {
        let code = match &error {
            managed::Error::Busy => ErrorCode::Busy,
            managed::Error::GameRunning => ErrorCode::GameRunning,
            managed::Error::ProcessCheck => ErrorCode::ProcessCheckFailed,
            managed::Error::Io(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                ErrorCode::PermissionDenied
            }
            managed::Error::Io(_) => ErrorCode::FileAccessFailed,
            managed::Error::Invalid(_) => ErrorCode::InstallationInvalid,
            managed::Error::Conflict(_) => ErrorCode::InstallationChanged,
            managed::Error::RecoveryRequired(_) => ErrorCode::RecoveryRequired,
        };
        Self::new(code, operation).with_diagnostic(error)
    }
}
impl fmt::Display for ComponentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}
impl std::error::Error for ComponentError {}
pub type Result<T> = std::result::Result<T, ComponentError>;
