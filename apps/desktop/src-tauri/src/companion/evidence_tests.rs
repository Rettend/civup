use super::*;
use serde_json::json;

const STREAM: &str = "42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn record(seq: u64) -> BridgeRecord {
    serde_json::from_value(json!({
        "protocol": 1, "stream": STREAM, "seq": seq, "observed_at_ms": 1000,
        "context": 2, "phase": "game", "revision": 4,
        "association": {"client": "synthetic-client", "session": "session-a", "attempt": "attempt-a", "context": 2},
        "kind": "observation", "observation": {"context": 2, "event": "victory", "team": 0}
    })).unwrap()
}

fn pending(record: &BridgeRecord) -> PendingOutcome {
    PendingOutcome {
        key: format!("synthetic-outcome-{}", record.seq),
        account_id: "account-a".into(),
        attempt_id: "attempt-a".into(),
        attempt_revision: 3,
        slots: vec![],
        settings_revision: 2,
        received_at_ms: 9999,
        record: record.clone(),
    }
}

fn retained(stream: &str) -> RetainedBridgeStream {
    RetainedBridgeStream {
        stream: stream.into(),
        cursor_offset: 100,
        seen_bytes: 120,
        last_sequence: 65,
        skipping_oversized_line: false,
        inbox_records: 0,
        completed_commands: 0,
        pending_command_seq: None,
        pending_ambiguous: false,
        selected: false,
    }
}

fn ended(archive: &mut Evidence) -> String {
    let id = archive
        .preserve_stream(&retained(STREAM), &BridgeQuality::default())
        .unwrap();
    archive.mark_forget_pending(&id).unwrap();
    // Simulates caller's successful native forget; archive never probes a game.
    archive.mark_ended(&id).unwrap();
    id
}

#[test]
fn sixty_five_typed_outcomes_survive_replay_and_restart_without_repinning() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("owner-a-executable-a/evidence");
    let mut archive = Evidence::open(directory.clone()).unwrap();
    for seq in 1..=65 {
        let record = record(seq);
        let saved = archive
            .preserve_observation(&record, &Some(pending(&record)), 2000 + seq)
            .unwrap()
            .unwrap();
        assert_eq!(saved.received_at_ms, 2000 + seq);
    }
    let metadata = archive.list().unwrap();
    assert_eq!(metadata.len(), 1);
    assert_eq!(metadata[0].observations, 65);
    assert_eq!(metadata[0].typed_outcomes, 65);
    let id = metadata[0].id.clone();
    let before = fs::read(archive.path(&id).unwrap()).unwrap();
    drop(archive);
    let mut archive = Evidence::open(directory).unwrap();
    let record = record(65);
    let mut new_pin = pending(&record);
    new_pin.attempt_revision = 99;
    let saved = archive
        .preserve_observation(&record, &Some(new_pin), 50000)
        .unwrap()
        .unwrap();
    assert_eq!(saved.received_at_ms, 2065);
    assert_eq!(saved.attempt_revision, 3);
    assert_eq!(archive.outcomes(&id).unwrap().len(), 65);
    assert_eq!(fs::read(archive.path(&id).unwrap()).unwrap(), before);
    assert_eq!(archive.stream(&id).unwrap(), STREAM);
    let metadata = serde_json::to_string(&archive.list().unwrap()).unwrap();
    for private in [
        STREAM,
        "account-a",
        "attempt-a",
        "synthetic-client",
        "victory",
    ] {
        assert!(!metadata.contains(private));
    }
}

#[test]
fn unmatched_and_unassociated_envelopes_survive_without_later_match_binding() {
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    let mut orphan = record(1);
    orphan.association = None;
    assert!(archive
        .preserve_observation(&orphan, &None, 2000)
        .unwrap()
        .is_none());
    assert!(archive
        .preserve_observation(&orphan, &Some(pending(&orphan)), 3000)
        .unwrap()
        .is_none());
    let entry = archive.list().unwrap().remove(0);
    let (saved, _, _) = archive.read(&entry.id).unwrap();
    assert_eq!(saved.observations[&1].record, orphan);
    assert_eq!(saved.observations[&1].received_at_ms, 2000);
    assert_eq!(entry.typed_outcomes, 0);
}

#[test]
fn conflict_and_entry_and_byte_quotas_refuse_without_mutating_saved_evidence() {
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    archive
        .preserve_observation(&record(1), &None, 2000)
        .unwrap();
    let id = archive.list().unwrap()[0].id.clone();
    let path = archive.path(&id).unwrap();
    let before = fs::read(&path).unwrap();
    let mut conflict = record(1);
    conflict.revision += 1;
    assert_eq!(
        archive
            .preserve_observation(&conflict, &None, 3000)
            .unwrap_err()
            .code,
        "evidence_conflict"
    );
    archive.max_entries = 2;
    assert_eq!(
        archive
            .preserve_observation(&record(2), &None, 3000)
            .unwrap_err()
            .code,
        "storage_full"
    );
    archive.max_entries = MAX_ENTRIES;
    archive.max_bytes = before.len() as u64 + 1;
    assert_eq!(
        archive
            .preserve_observation(&record(2), &None, 3000)
            .unwrap_err()
            .code,
        "storage_full"
    );
    assert_eq!(fs::read(path).unwrap(), before);
    assert_eq!(fs::read_dir(&archive.directory).unwrap().count(), 1);
}

#[test]
fn preserving_stream_b_and_listing_cached_inventory_do_not_read_stream_a() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("evidence");
    let mut archive = Evidence::open(directory.clone()).unwrap();
    archive
        .preserve_observation(&record(1), &None, 2000)
        .unwrap();
    let id_a = archive.id(STREAM);
    let path_a = archive.path(&id_a).unwrap();
    let held_a = temp.path().join("unchanged-stream-a.json");
    let original_a = fs::read(&path_a).unwrap();
    // Make A wholly unavailable at its source path, without changing its contents.
    // Any reread/stat/directory rescan to validate A would fail these operations.
    fs::rename(&path_a, &held_a).unwrap();
    let mut record_b = record(1);
    record_b.stream = "43-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into();
    archive
        .preserve_observation(&record_b, &Some(pending(&record_b)), 3000)
        .unwrap();
    let id_b = archive.id(&record_b.stream);
    record_b.seq = 2;
    archive
        .preserve_observation(&record_b, &None, 4000)
        .unwrap();
    assert_eq!(archive.list().unwrap().len(), 2);
    assert_eq!(archive.outcomes(&id_b).unwrap().len(), 1);
    assert_eq!(archive.inventory.entries[&id_a].sha256, digest(&original_a));
    fs::rename(&held_a, &path_a).unwrap();
    drop(archive);
    let archive = Evidence::open(directory).unwrap();
    assert_eq!(archive.list().unwrap().len(), 2);
    assert_eq!(fs::read(path_a).unwrap(), original_a);
}

#[test]
fn failed_no_clobber_save_never_updates_cached_entries_counts_or_expected_hashes() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("evidence");
    let mut archive = Evidence::open(directory.clone()).unwrap();
    archive
        .preserve_observation(&record(1), &None, 2000)
        .unwrap();
    let id_a = archive.id(STREAM);
    let bytes = archive.inventory.bytes;
    let items = archive.inventory.items;
    let sha256 = archive.inventory.entries[&id_a].sha256.clone();
    let mut record_b = record(1);
    record_b.stream = "43-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".into();
    let id_b = archive.id(&record_b.stream);
    let orphan = archive.path(&id_b).unwrap();
    fs::write(&orphan, b"unrecognized evidence must not be replaced").unwrap();
    assert!(archive
        .preserve_observation(&record_b, &None, 3000)
        .is_err());
    assert_eq!(archive.inventory.bytes, bytes);
    assert_eq!(archive.inventory.items, items);
    assert_eq!(archive.inventory.entries[&id_a].sha256, sha256);
    assert!(!archive.inventory.entries.contains_key(&id_b));
    assert_eq!(archive.list().unwrap().len(), 1);
    assert_eq!(
        fs::read(&orphan).unwrap(),
        b"unrecognized evidence must not be replaced"
    );
    assert!(Evidence::open(directory).is_err());
}

#[test]
fn admission_reserves_space_for_final_metadata_cleanup_and_capacity_reuse() {
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    archive.max_bytes = 32 * 1024;
    let mut full = false;
    for seq in 1..=256 {
        match archive.preserve_observation(&record(seq), &None, 2000) {
            Ok(_) => {}
            Err(error) => {
                assert_eq!(error.code, "storage_full");
                full = true;
                break;
            }
        }
    }
    assert!(full);
    assert!(archive.list().unwrap()[0].observations > 0);
    let id = ended(&mut archive);
    archive.remove(&id).unwrap();
    archive
        .preserve_observation(&record(999), &None, 3000)
        .unwrap();
    assert_eq!(archive.list().unwrap()[0].observations, 1);
}

#[cfg(windows)]
#[test]
fn failed_atomic_replacement_keeps_old_file_and_retry_persists_new_record() {
    use std::os::windows::fs::OpenOptionsExt;
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    archive
        .preserve_observation(&record(1), &None, 2000)
        .unwrap();
    let id = archive.list().unwrap()[0].id.clone();
    let path = archive.path(&id).unwrap();
    let before = fs::read(&path).unwrap();
    let cached_bytes = archive.inventory.bytes;
    let cached_items = archive.inventory.items;
    let expected_hash = archive.inventory.entries[&id].sha256.clone();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&path)
        .unwrap();
    assert!(archive
        .preserve_observation(&record(2), &None, 3000)
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(archive.inventory.bytes, cached_bytes);
    assert_eq!(archive.inventory.items, cached_items);
    assert_eq!(archive.inventory.entries[&id].sha256, expected_hash);
    assert_eq!(archive.list().unwrap()[0].observations, 1);
    drop(held);
    archive
        .preserve_observation(&record(2), &None, 3000)
        .unwrap();
    assert_eq!(archive.list().unwrap()[0].observations, 2);
}

#[test]
fn legacy_corrupt_orphan_and_wrong_scope_files_are_never_overwritten() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("evidence");
    fs::create_dir(&directory).unwrap();
    let legacy = directory.join("observations.json");
    fs::write(&legacy, b"private legacy evidence").unwrap();
    assert!(Evidence::open(directory.clone()).is_err());
    assert_eq!(fs::read(&legacy).unwrap(), b"private legacy evidence");
    // Remove only this test's fixture, not an archive recovery operation.
    fs::remove_file(legacy).unwrap();
    let mut archive = Evidence::open(directory.clone()).unwrap();
    archive
        .preserve_observation(&record(1), &None, 2000)
        .unwrap();
    let id = archive.list().unwrap()[0].id.clone();
    let path = archive.path(&id).unwrap();
    let original = fs::read(&path).unwrap();
    let other = temp.path().join("other-owner/evidence");
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join(format!("{id}.json")), &original).unwrap();
    assert!(Evidence::open(other).is_err());
    let mut corrupt: Value = serde_json::from_slice(&original).unwrap();
    corrupt["payload"]["stream"] = json!("43-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    let corrupt = serde_json::to_vec(&corrupt).unwrap();
    fs::write(&path, &corrupt).unwrap();
    assert!(archive
        .preserve_observation(&record(2), &None, 3000)
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), corrupt);
    fs::write(&path, &original).unwrap();
    let orphan = directory.join(".pending-interrupted");
    fs::write(&orphan, b"partial private evidence").unwrap();
    let archive = Evidence::open(directory).unwrap();
    assert!(!orphan.exists());
    assert_eq!(archive.list().unwrap().len(), 1);
    assert_eq!(fs::read(&path).unwrap(), original);
}

#[test]
fn records_from_before_a_field_was_added_still_open_but_unknown_fields_do_not() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("evidence");
    let mut archive = Evidence::open(directory.clone()).unwrap();
    let mut first = serde_json::to_value(record(1)).unwrap();
    first["observation"]["snapshot"] = json!({
        "host": true, "editable": true, "in_session": true, "game_state": null, "local_player": 0,
        "host_player": 0, "transport": null, "join_code": null, "turn": null, "paused": null,
        "settings": [], "truncated": false, "definitions": [], "slots": [{
            "slot": 0, "network_id": null, "team": 0, "leader": null, "civilization": null,
            "human": true, "status": null, "connected": null, "ready": null
        }]
    });
    let first: BridgeRecord = serde_json::from_value(first).unwrap();
    archive.preserve_observation(&first, &None, 2000).unwrap();
    let id = archive.list().unwrap()[0].id.clone();
    let path = archive.path(&id).unwrap();
    drop(archive);

    let rewrite = |change: &dyn Fn(&mut serde_json::Map<String, Value>)| {
        let mut envelope: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let slot = envelope["payload"]["observations"]["1"]["record"]["observation"]["snapshot"]
            ["slots"][0]
            .as_object_mut()
            .unwrap();
        change(slot);
        envelope["sha256"] = json!(digest(&serde_json::to_vec(&envelope["payload"]).unwrap()));
        fs::write(&path, serde_json::to_vec(&envelope).unwrap()).unwrap();
    };
    rewrite(&|slot| assert!(slot.remove("moving_to").is_some()));
    let mut archive = Evidence::open(directory.clone()).unwrap();
    archive
        .preserve_observation(&record(2), &None, 3000)
        .unwrap();
    assert_eq!(archive.list().unwrap()[0].observations, 2);
    drop(archive);

    rewrite(&|slot| assert!(slot.insert("later".into(), json!(1)).is_none()));
    assert!(Evidence::open(directory).is_err());
}

#[test]
fn export_is_send_cancellable_no_clobber_and_verifies_source_hash() {
    fn assert_send<T: Send>() {}
    assert_send::<EvidenceExport>();
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    for seq in 1..=256 {
        archive
            .preserve_observation(&record(seq), &None, 2000)
            .unwrap();
    }
    let id = archive.list().unwrap()[0].id.clone();
    let source = fs::read(archive.path(&id).unwrap()).unwrap();
    assert!(source.len() > CHUNK);
    let destination = temp.path().join("export.json");
    let mut checks = 0;
    assert_eq!(
        archive
            .export(&id)
            .unwrap()
            .copy_to(&destination, || {
                checks += 1;
                checks >= 3
            })
            .unwrap_err()
            .code,
        "evidence_cancelled"
    );
    assert!(!destination.exists());
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    fs::write(&destination, b"existing destination").unwrap();
    assert!(archive
        .export(&id)
        .unwrap()
        .copy_to(&destination, || false)
        .is_err());
    assert_eq!(fs::read(&destination).unwrap(), b"existing destination");
    let destination = temp.path().join("new-export.json");
    let mut snapshot = archive.export(&id).unwrap();
    snapshot.sha256 = "0".repeat(64);
    assert_eq!(
        snapshot.copy_to(&destination, || false).unwrap_err().code,
        "evidence_conflict"
    );
    assert!(!destination.exists());
    let mut snapshot = archive.export(&id).unwrap();
    snapshot.bytes -= 1;
    assert_eq!(
        snapshot.copy_to(&destination, || false).unwrap_err().code,
        "evidence_conflict"
    );
    assert!(!destination.exists());
    archive
        .export(&id)
        .unwrap()
        .copy_to(&destination, || false)
        .unwrap();
    assert_eq!(fs::read(destination).unwrap(), source);
}

#[test]
fn open_export_snapshot_is_not_redirected_by_a_later_atomic_archive_update() {
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    archive
        .preserve_observation(&record(1), &None, 2000)
        .unwrap();
    let id = archive.list().unwrap()[0].id.clone();
    let original = fs::read(archive.path(&id).unwrap()).unwrap();
    let snapshot = archive.export(&id).unwrap();
    archive
        .preserve_observation(&record(2), &None, 3000)
        .unwrap();
    let destination = temp.path().join("original-snapshot.json");
    snapshot.copy_to(&destination, || false).unwrap();
    assert_eq!(fs::read(destination).unwrap(), original);
    assert_eq!(archive.list().unwrap()[0].observations, 2);
}

#[test]
fn export_uses_cached_digest_and_rejects_tampered_source_on_copy_without_adopting_it() {
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    archive
        .preserve_observation(&record(1), &Some(pending(&record(1))), 2000)
        .unwrap();
    let id = archive.id(STREAM);
    let path = archive.path(&id).unwrap();
    let original = fs::read(&path).unwrap();
    let mut changed = original.clone();
    let revision = b"\"revision\":4";
    let start = changed
        .windows(revision.len())
        .position(|bytes| bytes == revision)
        .unwrap();
    changed[start + revision.len() - 1] = b'5';
    assert_ne!(changed, original);
    fs::write(&path, &changed).unwrap();
    // Authorization only opens a no-follow regular handle and checks cached size;
    // the copy worker, not the actor, validates the ORIGINAL cached digest.
    let snapshot = archive.export(&id).unwrap();
    assert_eq!(snapshot.sha256, digest(&original));
    let destination = temp.path().join("tampered-export.json");
    assert_eq!(
        snapshot.copy_to(&destination, || false).unwrap_err().code,
        "evidence_conflict"
    );
    assert!(!destination.exists());
    assert!(archive.outcomes(&id).is_err());
    assert!(archive
        .preserve_observation(&record(2), &None, 3000)
        .is_err());
    assert_eq!(archive.inventory.entries[&id].sha256, digest(&original));
    assert_eq!(archive.list().unwrap()[0].observations, 1);
    assert_eq!(fs::read(&path).unwrap(), changed);
    changed.push(b' ');
    fs::write(&path, changed).unwrap();
    assert!(archive.export(&id).is_err());
}

#[cfg(windows)]
#[test]
fn windows_export_source_handle_denies_in_place_writers() {
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    archive
        .preserve_observation(&record(1), &None, 2000)
        .unwrap();
    let id = archive.id(STREAM);
    let snapshot = archive.export(&id).unwrap();
    let path = archive.path(&id).unwrap();
    assert!(fs::OpenOptions::new().write(true).open(&path).is_err());
    drop(snapshot);
    assert!(fs::OpenOptions::new().write(true).open(path).is_ok());
}

#[test]
fn cleanup_intent_survives_restart_and_remove_requires_ended_unpinned_and_no_receipts() {
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("owner-a/evidence");
    let mut archive = Evidence::open(directory.clone()).unwrap();
    archive
        .preserve_observation(&record(1), &None, 2000)
        .unwrap();
    let id = archive.list().unwrap()[0].id.clone();
    assert!(archive.remove(&id).is_err());
    assert!(archive.mark_ended(&id).is_err());
    assert!(archive.mark_forget_pending(&id).is_err());
    for blocker in 0..4 {
        let mut metadata = retained(STREAM);
        match blocker {
            0 => metadata.inbox_records = 1,
            1 => metadata.completed_commands = 1,
            2 => metadata.pending_command_seq = Some(2),
            _ => metadata.pending_ambiguous = true,
        }
        archive
            .preserve_stream(&metadata, &BridgeQuality::default())
            .unwrap();
        assert!(archive.mark_forget_pending(&id).is_err());
    }
    archive
        .preserve_stream(&retained(STREAM), &BridgeQuality::default())
        .unwrap();
    archive.mark_forget_pending(&id).unwrap();
    drop(archive);
    let mut archive = Evidence::open(directory).unwrap();
    assert_eq!(
        archive.list().unwrap()[0].state,
        EvidenceState::ForgetPending
    );
    assert!(archive.remove(&id).is_err());
    archive.mark_ended(&id).unwrap();
    archive.set_report_pin(&id, true).unwrap();
    assert!(archive.remove(&id).is_err());
    archive.set_report_pin(&id, false).unwrap();
    let receipts = archive.reports_directory();
    fs::create_dir(&receipts).unwrap();
    let receipt = receipts.join("uncertain.json");
    fs::write(&receipt, b"corrupt unresolved receipt").unwrap();
    assert!(archive.remove(&id).is_err());
    assert!(receipt.exists());
    fs::remove_file(receipt).unwrap();
    let owner_reports = archive.directory.parent().unwrap().join("reports");
    fs::create_dir(&owner_reports).unwrap();
    let owner_receipt = owner_reports.join("accepted.json");
    fs::write(&owner_receipt, b"unresolved accepted receipt").unwrap();
    assert!(archive.remove(&id).is_err());
    assert!(owner_receipt.exists());
    fs::remove_file(owner_receipt).unwrap();
    let snapshot = archive.export(&id).unwrap();
    archive.remove(&id).unwrap();
    assert!(archive.list().unwrap().is_empty());
    snapshot
        .copy_to(&temp.path().join("after-removal.json"), || false)
        .unwrap();
}

#[test]
fn more_than_128_streams_and_quality_and_unknown_tail_survive_cleanup() {
    let temp = tempfile::tempdir().unwrap();
    let mut archive = Evidence::open(temp.path().join("evidence")).unwrap();
    for pid in 1..=130 {
        let stream = format!("{pid}-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        archive
            .preserve_stream(&retained(&stream), &BridgeQuality::default())
            .unwrap();
    }
    assert_eq!(archive.list().unwrap().len(), 130);
    let quality = BridgeQuality {
        sequence_gaps: 3,
        unread_bytes_lost: 20,
        ..BridgeQuality::default()
    };
    let id = archive
        .preserve_stream(&retained(STREAM), &quality)
        .unwrap();
    assert!(archive
        .preserve_stream(&retained(STREAM), &BridgeQuality::default())
        .is_err());
    archive.mark_forget_pending(&id).unwrap();
    archive.mark_ended(&id).unwrap();
    let metadata = archive
        .list()
        .unwrap()
        .into_iter()
        .find(|entry| entry.id == id)
        .unwrap();
    assert_eq!(metadata.known_unread_bytes, Some(20));
    assert!(!metadata.journal_tail_complete);
    let (body, _, _) = archive.read(&id).unwrap();
    assert_eq!(body.quality.unwrap(), quality);
    archive.remove(&id).unwrap();
    assert_eq!(archive.list().unwrap().len(), 129);
    let id = ended(&mut archive);
    archive.remove(&id).unwrap();
}
