use super::*;
use crate::companion::receipt_store::Receipts;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryAction {
    Resume,
    Stop,
    Preserve,
    RemoveLocal,
}

pub async fn recovery_items(
    lease: &impl Transport,
    roots: &[PathBuf; 2],
    include_matches: bool,
) -> Result<Value> {
    let mut account = None;
    let mut items = Vec::new();
    for (index, root) in roots.iter().enumerate() {
        if index == 0 && !include_matches {
            continue;
        }
        let store = Receipts::open(root)?;
        for (id, path) in store.paths()? {
            if account.is_none() {
                account = Some(identity(lease).await?);
            }
            let (owner, player) = account.as_ref().unwrap();
            if let Some(bundle) = read_bundle(&path)? {
                if bundle.owner()? != (owner.as_str(), player.as_str()) {
                    continue;
                }
                let state = if bundle.local_reconciled {
                    "completed"
                } else if let Some(disposition) = &bundle.disposition {
                    match disposition {
                        Disposition::Stopped => "stopped",
                        Disposition::PreservedUnknown => "unknown",
                    }
                } else if bundle.server_completed {
                    "reconciling"
                } else if bundle.init_terminal {
                    "closed"
                } else if bundle.init_uncertain
                    && bundle.init.is_none()
                    && bundle.upload_id.is_none()
                {
                    "unknown"
                } else if bundle.paused {
                    "paused"
                } else {
                    "pending"
                };
                items.push(json!({"id":format!("{index}-{id}"),"kind":if bundle.context.is_some(){"match"}else{"external"},"sessionId":bundle.context.as_ref().map(|c|&c.session_id),"state":state,"bytes":if path.join("bundle.zip").exists(){bundle.bytes}else{0},"retained":path.join("bundle.zip").exists(),
                    "canResume":bundle.unresolved() && !bundle.init_terminal && (!bundle.server_completed || bundle.artifact_id.is_some()) && (bundle.server_completed || bundle.init.is_some() || !bundle.init_uncertain || bundle.upload_id.is_some()),
                    "canStop":bundle.unresolved(),"canPreserve":bundle.unresolved(),"canRemove":!bundle.unresolved()}));
            } else {
                let prepared = preparation(&path)?;
                if prepared["owner"] != *owner || prepared["player"] != *player {
                    continue;
                }
                let disposed = prepared["disposed"] == true;
                items.push(json!({"id":format!("{index}-{id}"),"kind":if index==0{"match"}else{"external"},"sessionId":prepared["context"]["sessionId"],"state":if disposed{"stopped"}else{"preparing"},"bytes":0,"retained":path.join("bundle.zip").exists(),"canResume":false,"canStop":!disposed,"canPreserve":!disposed,"canRemove":disposed}));
            }
        }
    }
    lease.current()?;
    Ok(json!(items))
}
fn preparation(path: &Path) -> Result<Value> {
    super::super::model::load(&path.join("prepare.json"), 64 * 1024)
        .ok_or_else(|| Failure::new("upload_recovery_required"))
}
fn selected(roots: &[PathBuf; 2], id: &str) -> Result<PathBuf> {
    let (index, id) = id
        .split_once('-')
        .ok_or_else(|| Failure::new("upload_recovery_required"))?;
    let root = match index {
        "0" => &roots[0],
        "1" => &roots[1],
        _ => return Err(Failure::new("upload_recovery_required")),
    };
    Receipts::open(root)?.path(id)
}

pub async fn recover(
    actor: Actor,
    lease: impl Transport,
    roots: [PathBuf; 2],
    request: (String, RecoveryAction),
    expected: u64,
    progress: Arc<std::sync::Mutex<Progress>>,
    operation: Option<super::super::components::Busy>,
) -> Result<()> {
    let (id, action) = request;
    let (owner, player) = identity(&lease).await?;
    check(&actor.epoch, expected)?;
    lease.current()?;
    let path = selected(&roots, &id)?;
    set_receipt(&progress, &path);
    let Some(mut bundle) = read_bundle(&path)? else {
        let mut prepared = preparation(&path)?;
        if prepared["owner"] != owner || prepared["player"] != player {
            return Err(Failure::new("account_changed"));
        }
        if matches!(action, RecoveryAction::Resume) {
            return Err(Failure::new("manual_select_again"));
        }
        let context = if prepared["context"].is_null() {
            None
        } else {
            Some(
                serde_json::from_value::<CaptureContext>(prepared["context"].clone())
                    .map_err(|_| Failure::new("upload_recovery_required"))?,
            )
        };
        let base = path
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| Failure::new("upload_recovery_required"))?;
        if matches!(action, RecoveryAction::RemoveLocal) && prepared["disposed"] != true {
            return Err(Failure::new("upload_stop_first"));
        }
        if let Some(context) = &context {
            Receipts::open(base)?.hold(context)?;
        }
        if matches!(action, RecoveryAction::RemoveLocal) {
            Receipts::open(base)?.discard_local(&path, None)?;
        } else {
            prepared["disposed"] = json!(true);
            persist(&path.join("prepare.json"), &prepared)?;
        }
        set_state(&progress, "stopped");
        return Ok(());
    };
    if bundle.owner()? != (owner.as_str(), player.as_str()) {
        return Err(Failure::new("account_changed"));
    }
    if let (Ok(mut progress), Some(context)) = (progress.lock(), &bundle.context) {
        progress.session_id = Some(context.session_id.clone());
    }
    if matches!(action, RecoveryAction::RemoveLocal) {
        if bundle.unresolved() {
            return Err(Failure::new("upload_stop_first"));
        }
        // Only app-owned local bytes are removed. Published server contributions are never deleted.
        let base = path
            .parent()
            .and_then(Path::parent)
            .ok_or_else(|| Failure::new("upload_recovery_required"))?;
        Receipts::open(base)?.discard_local(
            &path,
            bundle.context.as_ref().filter(|_| !bundle.local_reconciled),
        )?;
        set_state(&progress, "removed");
        return Ok(());
    }
    if matches!(action, RecoveryAction::Preserve) {
        // Explicit owner disposition, not a claim that an unknown server operation was aborted.
        bundle.disposition = Some(Disposition::PreservedUnknown);
        bundle.paused = true;
        save(&path, &bundle).await?;
        set_state(&progress, "preserved");
        return Ok(());
    }
    if matches!(action, RecoveryAction::Resume) {
        if bundle.disposition.is_some() || bundle.init_terminal {
            return Err(Failure::new("upload_start_new"));
        }
        bundle.paused = false;
        save(&path, &bundle).await?;
        if let Some(original) = &bundle.context {
            let context = refresh(&lease, original).await?;
            return run_pinned(actor, lease, context, path, expected, progress, operation).await;
        }
        return manual_resume_pinned(actor, lease, path, expected, progress, operation).await;
    }
    // Persist the stop intent before any request. A busy/lost abort must not let
    // the supervisor resume this operation behind the owner's back.
    bundle.paused = true;
    save(&path, &bundle).await?;
    if lease.analyzer().is_some()
        && bundle.context.is_some()
        && bundle.upload_id.is_none()
        && !bundle.init_uncertain
        && !bundle.server_completed
    {
        bundle.disposition = Some(Disposition::Stopped);
        save(&path, &bundle).await?;
        set_state(&progress, "stopped");
        return Ok(());
    }
    // Stop always recovers the original init receipt first, using immutable metadata.
    if !bundle.server_completed {
        if let Some(init) = bundle.init.clone() {
            bundle.init_uncertain = true;
            save(&path, &bundle).await?;
            let body = serde_json::to_value(&init)
                .map_err(|e| Failure::diagnostic("storage_failed", e))?;
            let mut response = Value::Null;
            for retry in 0..3 {
                check(&actor.epoch, expected)?;
                response = lease
                    .send(
                        reqwest::Method::POST,
                        "/api/uploads/autosaves/init",
                        Some(body.clone()),
                        None,
                    )
                    .await?;
                if response["ok"] != true
                    || response["requestId"] != init.request_id
                    || response["partSizeBytes"].as_u64() != Some(PART_BYTES)
                {
                    return Err(Failure::new("upload_recovery_required"));
                }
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
            let upload = response["id"]
                .as_str()
                .filter(|id| super::super::model::valid_id(id))
                .ok_or_else(|| Failure::new("upload_recovery_required"))?;
            if bundle
                .upload_id
                .as_ref()
                .is_some_and(|saved| saved != upload)
            {
                return Err(Failure::new("upload_recovery_required"));
            }
            bundle.upload_id = Some(upload.into());
            bundle.init_uncertain = false;
            match response["status"].as_str() {
                Some("closed" | "deleted") => {
                    bundle.init_terminal = true;
                }
                Some("uploaded") => {
                    bundle.server_completed = true;
                }
                Some("pending_upload") => {}
                _ => return Err(Failure::new("upload_interrupted")),
            }
            save(&path, &bundle).await?;
        }
        if !bundle.server_completed && !bundle.init_terminal {
            let upload = bundle
                .upload_id
                .as_deref()
                .ok_or_else(|| Failure::new("upload_unknown_status"))?;
            check(&actor.epoch, expected)?;
            let response = lease
                .send(
                    reqwest::Method::POST,
                    &format!("/api/uploads/autosaves/{upload}/abort"),
                    None,
                    None,
                )
                .await?;
            if response["ok"] != true {
                return Err(Failure::new("upload_interrupted"));
            }
            if response["completed"] == true {
                bundle.server_completed = true;
            } else if response["aborted"] == true {
                bundle.init_terminal = true;
            } else {
                return Err(Failure::new("upload_interrupted"));
            }
            save(&path, &bundle).await?;
        }
    }
    if bundle.server_completed {
        // A completion response is never treated as abort permission or publication consent.
        if bundle.artifact_id.is_none() {
            return Err(Failure::new("upload_completed_unlinked"));
        }
        let target = target(&bundle)?;
        target.finish(&actor, &lease, expected).await?;
        lease.current()?;
        bundle.local_reconciled = true;
        archive_receipt(&path, &bundle)?;
        set_state(&progress, "completed");
        return Ok(());
    }
    bundle.disposition = Some(Disposition::Stopped);
    bundle.paused = true;
    save(&path, &bundle).await?;
    set_state(&progress, "stopped");
    Ok(())
}
fn target(bundle: &Bundle) -> Result<Target> {
    if let Some(context) = &bundle.context {
        let tickets = bundle
            .tickets
            .iter()
            .map(|v| {
                UploadSerde::deserialize(v.clone().into_deserializer())
                    .map_err(|e| Failure::diagnostic("upload_recovery_required", e))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Target::Canonical {
            context: context.clone(),
            tickets,
        })
    } else {
        Ok(Target::External(
            bundle
                .external
                .clone()
                .ok_or_else(|| Failure::new("upload_recovery_required"))?,
        ))
    }
}
fn set_state(progress: &Arc<std::sync::Mutex<Progress>>, state: &str) {
    if let Ok(mut p) = progress.lock() {
        p.state = state.into();
    }
}

pub fn pause_receipt(root: &Path, id: &str) -> Result<()> {
    let path = Receipts::open(root)?.path(id)?;
    if let Some(mut bundle) = read_bundle(&path)? {
        if bundle.unresolved() {
            bundle.paused = true;
            persist(&path.join("upload.json"), &bundle)?;
        }
    } else {
        let mut prepared = preparation(&path)?;
        prepared["paused"] = json!(true);
        persist(&path.join("prepare.json"), &prepared)?;
    }
    Ok(())
}
