use super::*;
use serde_json::json;

fn receipt() -> Receipt {
    Receipt{owner:"account-a".into(),player:"player-a".into(),session:"session-a".into(),attempt:"attempt-a".into(),evidence_id:"a".repeat(64),request:serde_json::from_value(json!({"requestId":"b".repeat(64),"expectedVersion":12,"expectedRevision":3,"attemptRevision":1,"slots":[{"slot":0,"playerId":"player-a","gameTeam":0},{"slot":1,"playerId":"player-b","gameTeam":1}],"evidence":{"source":"native-host","stream":"42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sequence":3,"observedAt":1000,"outcome":{"type":"victory","victoryType":"science","winner":{"team":0}}}})).unwrap(),state:State::Prepared,accepted_at:None,applied_at:None,rejected_status:None}
}
#[test]
fn accepted_and_unknown_retries_keep_the_complete_original_request_across_restart() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let original = receipt();
    let request = serde_json::to_vec(&original.request).unwrap();
    journal.prepare(original.clone()).unwrap();
    // A lost response leaves the prepared request durable, not a fresh set of fences.
    drop(journal);
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let recovered = journal.next("player-a").unwrap().unwrap();
    assert_eq!(serde_json::to_vec(&recovered.request).unwrap(), request);
    let accepted=journal.response(&recovered,503,&json!({"accepted":true,"requestId":recovered.request.request_id,"acceptedAt":1200,"error":"synthetic pending"})).unwrap();
    assert_eq!(accepted.state, State::Accepted);
    drop(journal);
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let retry = journal.next("player-a").unwrap().unwrap();
    assert_eq!(serde_json::to_vec(&retry.request).unwrap(), request);
    let mut replacement = original.clone();
    replacement.request.expected_version = 99;
    replacement.request.expected_revision = 77;
    replacement.request.request_id = "c".repeat(64);
    assert_eq!(
        journal.prepare(replacement).unwrap_err().code,
        "automatic_result_pending"
    );
    assert!(journal
        .response(&retry, 409, &json!({"error":"synthetic conflict"}))
        .is_err());
    assert_eq!(
        journal.next("player-a").unwrap().unwrap().state,
        State::Accepted
    );
    let completed=journal.response(&retry,200,&json!({"ok":true,"requestId":retry.request.request_id,"acceptedAt":1200,"appliedAt":1400,"revision":0,"idempotent":true})).unwrap();
    assert_eq!(completed.state, State::Completed);
    assert_eq!(serde_json::to_vec(&completed.request).unwrap(), request);
    assert!(journal.next("player-a").unwrap().is_none());
    assert!(journal.seen_attempt("player-a", "session-a", "attempt-a"));
    assert!(fs::read_dir(&journal.pending).unwrap().next().is_none());
}
#[test]
fn mismatched_or_malformed_receipts_never_acknowledge_an_uncertain_request() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let original = journal.prepare(receipt()).unwrap();
    for (status, body) in [
        (403, Value::Null),
        (409, json!({"message":"synthetic gateway failure"})),
        (
            413,
            json!({"error":"synthetic gateway failure","unknown":true}),
        ),
        (
            200,
            json!({"ok":true,"requestId":"other","acceptedAt":1000,"appliedAt":1200,"revision":0}),
        ),
        (
            200,
            json!({"ok":true,"requestId":original.request.request_id,"acceptedAt":1000,"appliedAt":1200,"revision":1}),
        ),
        (
            503,
            json!({"accepted":true,"requestId":"other","acceptedAt":1000}),
        ),
        (503, json!({"error":"synthetic unavailable"})),
        (
            400,
            json!({"accepted":true,"requestId":original.request.request_id}),
        ),
    ] {
        assert!(journal.response(&original, status, &body).is_err());
        assert_eq!(journal.next("player-a").unwrap().unwrap(), original);
    }
    assert!(journal.next("player-b").unwrap().is_none());
    assert!(Journal::open("account-b", temp.path()).is_err());
}
#[test]
fn definitive_rejection_is_terminal_for_that_attempt_without_creating_a_replacement() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let original = journal.prepare(receipt()).unwrap();
    let rejected = journal
        .response(
            &original,
            422,
            &json!({"error":"synthetic manual result required"}),
        )
        .unwrap();
    assert_eq!(rejected.state, State::Rejected);
    assert!(journal.next("player-a").unwrap().is_none());
    let mut replacement = original;
    replacement.request.request_id = "c".repeat(64);
    assert!(journal.prepare(replacement).is_err());
    assert_eq!(journal.summary(None).unwrap()["state"], "manual");
}
#[test]
fn failed_persistence_corruption_and_unknown_files_are_preserved_without_replacing_requests() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let held = temp.path().join("held");
    fs::rename(&journal.pending, &held).unwrap();
    fs::write(&journal.pending, b"blocked").unwrap();
    assert!(journal.prepare(receipt()).is_err());
    assert!(journal.records.is_empty());
    fs::remove_file(&journal.pending).unwrap();
    fs::rename(held, &journal.pending).unwrap();
    let original = journal.prepare(receipt()).unwrap();
    let path = journal
        .pending
        .join(format!("{}.json", original.request.request_id));
    fs::write(&path, b"corrupt original").unwrap();
    assert!(journal.next("player-a").is_err());
    assert_eq!(fs::read(&path).unwrap(), b"corrupt original");
    fs::write(journal.pending.join("unknown.json"), b"unknown original").unwrap();
    assert!(Journal::open("account-a", temp.path()).is_err());
    assert_eq!(
        fs::read(journal.pending.join("unknown.json")).unwrap(),
        b"unknown original"
    );
}
#[test]
fn interrupted_terminal_finalization_releases_only_an_exact_durable_terminal_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let mut original = journal.prepare(receipt()).unwrap();
    original.state = State::Completed;
    original.accepted_at = Some(1100);
    original.applied_at = Some(1200);
    journal.save(&journal.pending, &original).unwrap();
    drop(journal);
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    assert!(journal.next("player-a").unwrap().is_none());
    assert_eq!(journal.resolved().next().unwrap(), &original);
    assert!(fs::read_dir(journal.pending).unwrap().next().is_none());
}
#[test]
fn finished_results_never_stop_a_new_one() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    for i in 0..70 {
        let mut next = receipt();
        next.request.request_id = format!("{i:064x}");
        next.attempt = format!("attempt-{i}");
        let mut saved = journal.prepare(next).unwrap();
        saved.state = State::Completed;
        saved.accepted_at = Some(1100);
        saved.applied_at = Some(1200);
        journal.save(&journal.pending, &saved).unwrap();
        drop(journal);
        journal = Journal::open("account-a", temp.path()).unwrap();
    }
    fs::write(temp.path().join("pending").join(staging::NAME), b"partial").unwrap();
    kept_residue(&temp.path().join("pending"), b"partial legacy write");
    let mut extra = receipt();
    extra.request.request_id = "f".repeat(64);
    extra.attempt = "extra-attempt".into();
    journal.prepare(extra).unwrap();
    drop(journal);
    let journal = Journal::open("account-a", temp.path()).unwrap();
    assert_eq!(journal.records.len(), 71);
    assert_eq!(journal.records.iter().filter(|r| r.pending()).count(), 1);
}

#[test]
fn long_scoped_paths_preserve_atomic_request_publication_and_restart() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("a".repeat(100)).join("b".repeat(100));
    fs::create_dir_all(&root).unwrap();
    let mut journal = Journal::open("account-a", &root).unwrap();
    let original = journal.prepare(receipt()).unwrap();
    drop(journal);
    let mut journal = Journal::open("account-a", &root).unwrap();
    assert_eq!(journal.next("player-a").unwrap().unwrap(), original);
}

#[test]
fn resolved_history_cleanup_reuses_capacity_without_touching_pending_report_evidence() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let first = journal.prepare(receipt()).unwrap();
    let rejected = journal
        .response(&first, 409, &json!({"error":"synthetic conflict"}))
        .unwrap();
    let mut second = receipt();
    second.request.request_id = "c".repeat(64);
    second.attempt = "attempt-b".into();
    second.evidence_id = "d".repeat(64);
    let pending = journal.prepare(second).unwrap();
    assert!(journal
        .remove_resolved_evidence(&[rejected.evidence_id.clone(), pending.evidence_id.clone()])
        .is_err());
    assert_eq!(journal.records.len(), 2);
    journal
        .remove_resolved_evidence(&[rejected.evidence_id])
        .unwrap();
    assert!(journal.seen_attempt("player-a", "session-a", "attempt-a"));
    assert_eq!(journal.records.len(), 1);
    assert_eq!(journal.next("player-a").unwrap().unwrap(), pending);
}

#[test]
fn removed_guard_metadata_is_not_interpreted_as_a_fresh_empty_result_store() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let original = journal.prepare(receipt()).unwrap();
    journal
        .response(&original, 409, &json!({"error":"synthetic conflict"}))
        .unwrap();
    journal
        .remove_resolved_evidence(&[original.evidence_id])
        .unwrap();
    assert!(journal.records.is_empty());
    fs::remove_file(journal.root.join("decisions.json")).unwrap();
    assert!(Journal::open("account-a", temp.path()).is_err());
    assert!(journal.root.join("identity.json").exists());
}

#[test]
fn a_lost_ack_followed_by_an_html_error_keeps_the_original_uncertain_request() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open("account-a", temp.path()).unwrap();
    let original = journal.prepare(receipt()).unwrap();
    for status in [
        reqwest::StatusCode::FORBIDDEN,
        reqwest::StatusCode::CONFLICT,
        reqwest::StatusCode::PAYLOAD_TOO_LARGE,
    ] {
        let response = crate::companion::http::decode_response(
            status,
            b"<html>synthetic gateway error</html>",
        )
        .unwrap();
        assert!(journal
            .response(&original, response.status, &response.body)
            .is_err());
        assert_eq!(journal.next("player-a").unwrap().unwrap(), original);
        assert!(journal.pending_evidence(&original.evidence_id));
    }
}

#[test]
fn an_account_wide_pending_guard_blocks_replacement_when_its_full_original_request_is_missing() {
    let temp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open_account("account-a", &temp.path().join("bridge")).unwrap();
    let original = journal.prepare(receipt()).unwrap();
    fs::remove_file(
        journal
            .pending
            .join(format!("{}.json", original.request.request_id)),
    )
    .unwrap();
    assert!(journal.next("player-a").is_err());
    let mut replacement = original.clone();
    replacement.request.request_id = "c".repeat(64);
    assert!(journal.prepare(replacement).is_err());
    assert!(journal.pending_evidence(&original.evidence_id));
    assert!(Journal::open_account("account-a", &temp.path().join("bridge")).is_err());
}
#[test]
fn resetting_the_account_result_directory_does_not_reset_its_owner_anchor() {
    let temp = tempfile::tempdir().unwrap();
    let bridge = temp.path().join("bridge");
    let mut journal = Journal::open_account("account-a", &bridge).unwrap();
    let original = journal.prepare(receipt()).unwrap();
    journal
        .response(&original, 409, &json!({"error":"synthetic conflict"}))
        .unwrap();
    journal
        .remove_resolved_evidence(&[original.evidence_id])
        .unwrap();
    fs::remove_file(journal.root.join("identity.json")).unwrap();
    fs::remove_file(journal.root.join("decisions.json")).unwrap();
    fs::remove_dir(&journal.pending).unwrap();
    fs::remove_dir(&journal.completed).unwrap();
    fs::remove_dir(&journal.root).unwrap();
    assert!(Journal::open_account("account-a", &bridge).is_err());
}

// keep() closes the writer without TempPath cleanup, matching process-exit residue
// rather than relying on an unwinding destructor to exercise recovery.
fn kept_residue(directory: &Path, bytes: &[u8]) -> PathBuf {
    use std::io::Write;
    let mut file = tempfile::NamedTempFile::new_in(directory).unwrap();
    file.write_all(bytes).unwrap();
    file.as_file().sync_all().unwrap();
    let (file, path) = file.keep().unwrap();
    drop(file);
    path
}

#[test]
fn crash_residue_never_overrides_prepared_or_accepted_originals_and_guards() {
    for accepted in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let mut journal = Journal::open("account-a", temp.path()).unwrap();
        let original = journal.prepare(receipt()).unwrap();
        let old_guard = fs::read(temp.path().join("decisions.json")).unwrap();
        let prepared = fs::read(
            journal
                .pending
                .join(format!("{}.json", original.request.request_id)),
        )
        .unwrap();
        let mut expected = original.clone();
        if accepted {
            // Crash between publishing an Accepted original and its matching guard.
            expected.state = State::Accepted;
            expected.accepted_at = Some(1200);
            journal.save(&journal.pending, &expected).unwrap();
        }
        let wire = serde_json::to_vec(&expected.request).unwrap();
        kept_residue(&journal.root, &old_guard);
        kept_residue(&journal.pending, &prepared);
        kept_residue(&journal.completed, b"{partial terminal write");
        fs::write(
            journal.root.join(staging::NAME),
            b"{partial decisions write",
        )
        .unwrap();
        fs::write(journal.pending.join(staging::NAME), &prepared).unwrap();
        fs::write(
            journal.completed.join(staging::NAME),
            b"{partial receipt write",
        )
        .unwrap();
        drop(journal);
        let mut journal = Journal::open("account-a", temp.path()).unwrap();
        let recovered = journal.next("player-a").unwrap().unwrap();
        assert_eq!(recovered, expected);
        assert_eq!(serde_json::to_vec(&recovered.request).unwrap(), wire);
        assert_eq!(journal.records.len(), 1);
        let mut replacement = original;
        replacement.request.request_id = "c".repeat(64);
        assert!(journal.prepare(replacement).is_err());
        drop(journal);
        assert_eq!(
            Journal::open("account-a", temp.path())
                .unwrap()
                .next("player-a")
                .unwrap()
                .unwrap(),
            expected
        );
    }
}

#[test]
fn complete_stages_cannot_replace_missing_or_corrupt_published_authority() {
    for target in ["request", "decisions", "identity", "corrupt-request"] {
        let temp = tempfile::tempdir().unwrap();
        let bridge = temp.path().join("bridge");
        let mut journal = Journal::open_account("account-a", &bridge).unwrap();
        let original = journal.prepare(receipt()).unwrap();
        let path = match target {
            "decisions" => journal.root.join("decisions.json"),
            "identity" => journal.root.join("identity.json"),
            _ => journal
                .pending
                .join(format!("{}.json", original.request.request_id)),
        };
        let bytes = fs::read(&path).unwrap();
        kept_residue(path.parent().unwrap(), &bytes);
        fs::write(path.parent().unwrap().join(staging::NAME), &bytes).unwrap();
        if target == "corrupt-request" {
            fs::write(&path, b"corrupt").unwrap();
        } else {
            fs::remove_file(&path).unwrap();
        }
        assert!(Journal::open_account("account-a", &bridge).is_err());
        let mut replacement = original;
        replacement.request.request_id = "c".repeat(64);
        assert!(journal.prepare(replacement).is_err());
        assert!(!journal
            .pending
            .join(format!("{}.json", "c".repeat(64)))
            .exists());
    }
}

#[test]
fn initialization_and_owner_anchor_use_only_their_exact_bounded_stage() {
    let temp = tempfile::tempdir().unwrap();
    let bridge = temp.path().join("bridge");
    let hash = format!("{:x}", Sha256::digest(b"account-a"));
    let root = bridge.join(format!("results-{hash}"));
    fs::create_dir_all(&root).unwrap();
    let root_stage = root.join(staging::NAME);
    fs::write(&root_stage, b"{partial first identity").unwrap();
    let anchor_stage = temp.path().join(format!(".result-owner-{hash}.stage"));
    fs::write(&anchor_stage, b"{partial first anchor").unwrap();
    // Generic temporary files in the shared parent are not this journal's namespace.
    let unrelated = kept_residue(temp.path(), b"unrelated parent data");
    Journal::open_account("account-a", &bridge).unwrap();
    assert_eq!(fs::read(unrelated).unwrap(), b"unrelated parent data");
    assert!(!anchor_stage.exists());
    fs::write(&anchor_stage, b"bounded stale anchor").unwrap();
    Journal::open_account("account-a", &bridge).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&anchor_stage)
        .unwrap()
        .set_len(513)
        .unwrap();
    assert!(Journal::open_account("account-a", &bridge).is_err());
    assert_eq!(fs::metadata(&anchor_stage).unwrap().len(), 513);
}

#[test]
fn residue_limits_and_exact_names_fail_closed_without_deleting_entries() {
    for kind in ["count", "bytes", "oversized", "unknown", "directory"] {
        let temp = tempfile::tempdir().unwrap();
        let journal = Journal::open("account-a", temp.path()).unwrap();
        let path = match kind {
            "count" => {
                for _ in 0..staging::MAX_LEGACY {
                    kept_residue(&journal.root, b"");
                }
                kept_residue(&journal.pending, b"")
            }
            "bytes" => {
                for _ in 0..2 {
                    let p = kept_residue(&journal.root, b"");
                    fs::OpenOptions::new()
                        .write(true)
                        .open(p)
                        .unwrap()
                        .set_len(MAX_DECISION_BYTES)
                        .unwrap();
                }
                kept_residue(&journal.pending, b"x")
            }
            "oversized" => {
                let p = journal.pending.join(staging::NAME);
                fs::File::create(&p)
                    .unwrap()
                    .set_len(MAX_RECEIPT_BYTES + 1)
                    .unwrap();
                p
            }
            "directory" => {
                let p = journal.root.join(staging::NAME);
                fs::create_dir(&p).unwrap();
                p
            }
            _ => {
                let p = journal.root.join(".tmp1234567");
                fs::write(&p, b"unknown").unwrap();
                p
            }
        };
        assert!(Journal::open("account-a", temp.path()).is_err(), "{kind}");
        assert!(path.exists());
    }
}
