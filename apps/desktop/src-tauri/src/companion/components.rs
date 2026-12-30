use super::model::{Failure, Result};
use civup_components::{ComponentError, ComponentManager, ErrorCode, InstallRequest, Installation};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

#[derive(Clone)]
pub struct Busy {
    _guard: Arc<BusyGuard>,
}
struct BusyGuard {
    _admission: Option<super::lifecycle::Admission>,
    busy: Arc<AtomicBool>,
}
impl Busy {
    #[cfg(test)]
    pub fn enter(busy: &Arc<AtomicBool>) -> Result<Self> {
        Self::enter_inner(busy)
    }
    pub fn admitted(
        busy: &Arc<AtomicBool>,
        lifecycle: &Arc<super::lifecycle::Lifecycle>,
    ) -> Result<Self> {
        let admission = lifecycle.enter()?;
        busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| Failure::new("component_busy"))?;
        Ok(Self {
            _guard: Arc::new(BusyGuard {
                busy: busy.clone(),
                _admission: Some(admission),
            }),
        })
    }
    /// Checks run in the background, so an action waits for the one before it instead of failing.
    pub async fn wait(
        busy: &Arc<AtomicBool>,
        lifecycle: &Arc<super::lifecycle::Lifecycle>,
    ) -> Result<Self> {
        for _ in 0..600 {
            match Self::admitted(busy, lifecycle) {
                Err(error) if error.code == "component_busy" => {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                result => return result,
            }
        }
        Self::admitted(busy, lifecycle)
    }
    #[cfg(test)]
    fn enter_inner(busy: &Arc<AtomicBool>) -> Result<Self> {
        busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| Failure::new("component_busy"))?;
        Ok(Self {
            _guard: Arc::new(BusyGuard {
                busy: busy.clone(),
                _admission: None,
            }),
        })
    }
}
impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.busy.store(false, Ordering::Release);
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Detect,
    Inspect,
    Check,
    CachedCheck,
    Automatic,
    Replace {
        release_id: String,
        game_dir: std::path::PathBuf,
    },
    Download {
        release_id: String,
    },
    Install {
        release_id: String,
        acknowledge_unverified_originals: bool,
    },
    Update {
        release_id: String,
    },
    Remove,
    Recover,
}
fn error(error: ComponentError) -> Failure {
    // Never send the upstream English message or diagnostic strings to the webview.
    eprintln!(
        "[companion:component] {:?} {:?}",
        error.code,
        error.diagnostic()
    );
    Failure::new(&format!(
        "component_{}",
        serde_json::to_value(error.code)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| "internal".into())
    ))
}
pub fn perform(
    manager: &ComponentManager,
    action: Action,
    allowed: impl FnMut() -> bool,
) -> Result<Value> {
    let value = match action {
        Action::Detect => {
            let detection = manager.detect().map_err(error)?;
            match detection.candidates.as_slice() {
                [only] => {
                    let installation = manager
                        .set_game_path(Some(only.game_dir.clone()))
                        .map_err(error)?;
                    json!({"detection":detection,"installation":installation})
                }
                _ => json!({"detection":detection}),
            }
        }
        Action::Inspect => json!({"installation":inspect(manager).map_err(error)?}),
        Action::Check | Action::CachedCheck => {
            json!({"release":manager.check_release(matches!(action, Action::Check)).map_err(error)?,"installation":inspect(manager).ok()})
        }
        Action::Automatic => manager
            .automatic_update(allowed)
            .map_err(error)?
            .map_or(Value::Null, outcome),
        Action::Replace {
            release_id,
            game_dir,
        } => {
            if manager.inspect().map_err(error)?.game_dir != game_dir {
                return Err(Failure::new("component_release_selection_changed"));
            }
            outcome(
                manager
                    .replace_custom(&release_id, allowed)
                    .map_err(error)?,
            )
        }
        Action::Download { release_id } => {
            json!({"release":manager.download_release(&release_id).map_err(error)?})
        }
        Action::Install {
            release_id,
            acknowledge_unverified_originals,
        } => outcome(
            manager
                .install(InstallRequest {
                    release_id,
                    acknowledge_unverified_originals,
                })
                .map_err(error)?,
        ),
        Action::Update { release_id } => {
            outcome(manager.update_if(&release_id, allowed).map_err(error)?)
        }
        Action::Remove => outcome(manager.remove().map_err(error)?),
        Action::Recover => outcome(manager.recover().map_err(error)?),
    };
    Ok(value)
}
/// Uses the Steam installation when no folder is chosen yet or the chosen one is gone.
fn inspect(manager: &ComponentManager) -> std::result::Result<Installation, ComponentError> {
    let failed = match manager.inspect() {
        Err(e)
            if matches!(
                e.code,
                ErrorCode::GamePathRequired | ErrorCode::InvalidGamePath
            ) =>
        {
            e
        }
        result => return result,
    };
    match manager.detect()?.candidates.as_slice() {
        [only] => manager
            .set_game_path(Some(only.game_dir.clone()))?
            .ok_or(failed),
        _ => Err(failed),
    }
}
fn outcome(outcome: civup_components::MutationOutcome) -> Value {
    let inspection_error = outcome.inspection_error.map(error);
    json!({"completed":true,"installation":outcome.installation,"inspectionError":inspection_error})
}
pub fn select(manager: &ComponentManager, path: std::path::PathBuf) -> Result<Value> {
    Ok(json!({"installation":manager.set_game_path(Some(path)).map_err(error)?}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn busy_is_shared_and_released_on_failure() {
        let state = Arc::new(AtomicBool::new(false));
        let operation = Busy::enter(&state).unwrap();
        let worker = operation.clone();
        assert!(Busy::enter(&state).is_err());
        drop(operation);
        assert!(Busy::enter(&state).is_err());
        drop(worker);
        assert!(Busy::enter(&state).is_ok());
    }
}
