use super::*;
use std::fs::{self, OpenOptions};
use std::io::Write;
use tempfile::TempDir;

const FIXTURE: &str = include_str!("../tests/fixtures/telemetry-v1.jsonl");
/// Long after anything a test captures.
const LATER: u64 = 100_000_000;
const HOUR: u64 = 3_600_000;
fn config(t: &TempDir) -> Config {
    let saves = t.path().join("saves");
    let journals = t.path().join("journals");
    fs::create_dir_all(&saves).unwrap();
    fs::create_dir_all(&journals).unwrap();
    Config {
        save_directories: vec![saves],
        journal_directories: vec![journals],
        stable_for_ms: 1,
        ..Default::default()
    }
}
fn open(t: &TempDir, config: Config) -> CaptureStore {
    CaptureStore::open(t.path().join("archive"), config).unwrap()
}
fn pump(s: &mut CaptureStore, start: u64, passes: usize) -> Vec<StepReport> {
    (0..passes)
        .map(|i| {
            s.scan_step(start + i as u64 * 10, Budget::default())
                .unwrap()
        })
        .collect()
}
fn auth() -> ServerAssociation {
    ServerAssociation::from_authenticated_server(
        "account-fixture".into(),
        "session-fixture".into(),
        "attempt-fixture".into(),
        7,
        1_000_000,
    )
    .unwrap()
}

#[test]
fn late_association_queues_only_saves_written_between_the_draft_and_result() {
    let temp = TempDir::new().unwrap();
    let mut config = config(&temp);
    config.auto_upload = true;
    for (name, modified) in [("before", 90), ("during", 120), ("after", 150)] {
        let path = config.save_directories[0].join(format!("{name}.Civ6Save"));
        fs::write(&path, name).unwrap();
        let time = std::time::UNIX_EPOCH + std::time::Duration::from_millis(modified);
        OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(time))
            .unwrap();
    }
    let mut store = open(&temp, config.clone());
    store.start();
    pump(&mut store, 200, 8);
    drop(store);
    let mut store = open(&temp, config);
    let association = auth().starting_after(100);
    assert_eq!(
        store.recent_unlinked_saves(100, 140).unwrap(),
        vec![(crate::store::digest(b"during"), 120)]
    );
    let during = vec![crate::store::digest(b"during")];
    assert_eq!(
        store.attempt_saves(&association, 140).unwrap(),
        vec![(during[0].clone(), 120, None)]
    );
    store.sort_uploads(&association, 300, &during, &[]).unwrap();
    store.sort_uploads(&association, 300, &during, &[]).unwrap();
    let queued = store.eligible_uploads(&association, 300, 10).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].sha256, crate::store::digest(b"during"));
    assert_eq!(store.list("", 10).unwrap().len(), 3);
    assert!(store.recent_unlinked_saves(100, 140).unwrap().is_empty());
    store.sort_uploads(&association, 300, &[], &during).unwrap();
    assert!(store
        .eligible_uploads(&association, 300, 10)
        .unwrap()
        .is_empty());
    assert_eq!(store.recent_unlinked_saves(100, 140).unwrap().len(), 1);
}

#[test]
fn opt_in_lock_and_stable_save_capture_are_local_only() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let save = c.save_directories[0].join("Auto.Civ6Save");
    fs::write(&save, b"synthetic save").unwrap();
    let mut s = open(&t, c.clone());
    assert!(matches!(
        s.scan_step(0, Budget::default()),
        Err(Error::NotRecording)
    ));
    assert!(matches!(
        CaptureStore::open(t.path().join("archive"), c),
        Err(Error::AlreadyOpen)
    ));
    s.start();
    let r = s.scan_step(0, Budget::default()).unwrap();
    assert_eq!(r.saves_added, 0);
    pump(&mut s, 10, 8);
    assert_eq!(s.status().unwrap().artifacts, 1);
    assert_eq!(
        fs::read(save).unwrap(),
        b"synthetic save",
        "never modify source saves"
    );
    assert_eq!(s.status().unwrap().pending_uploads, 0);
    let a = s.list("", 20).unwrap().remove(0);
    s.export(&a.sha256, &t.path().join("selected-export"))
        .unwrap();
    assert_eq!(
        fs::read(t.path().join("selected-export")).unwrap(),
        b"synthetic save"
    );
}

#[test]
fn interrupted_copy_restarts_without_publishing_a_partial_blob() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    fs::write(
        c.save_directories[0].join("Auto.Civ6Save"),
        vec![7; 800_000],
    )
    .unwrap();
    let mut s = open(&t, c.clone());
    s.start();
    for now in 0..10 {
        s.scan_step(
            now * 10,
            Budget {
                bytes: 16384,
                ..Default::default()
            },
        )
        .unwrap();
    }
    assert_eq!(s.status().unwrap().artifacts, 0);
    assert!(s.status().unwrap().pending_copies > 0);
    drop(s);
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 100, 20);
    assert_eq!(s.status().unwrap().artifacts, 1);
    assert_eq!(s.list("", 20).unwrap()[0].bytes, 800_000);
}

#[test]
fn save_changes_restart_debounce_and_copies_are_content_deduplicated() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let save = c.save_directories[0].join("Auto.Civ6Save");
    let mut s = open(&t, c.clone());
    s.start();
    fs::write(&save, b"first").unwrap();
    s.scan_step(0, Budget::default()).unwrap();
    fs::write(&save, b"second version").unwrap();
    pump(&mut s, 10, 8);
    fs::write(
        c.save_directories[0].join("Other.Civ6Save"),
        b"second version",
    )
    .unwrap();
    pump(&mut s, 100, 10);
    assert_eq!(s.status().unwrap().artifacts, 1);
}

#[test]
fn archive_retention_and_upload_retries_survive_restart() {
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    c.auto_upload = true;
    let mut s = open(&t, c.clone());
    s.associate(Some(auth()));
    s.start();
    pump(&mut s, 0, 3); // Establish a local-only baseline before new save versions.
    fs::write(c.save_directories[0].join("Auto.Civ6Save"), b"fixture").unwrap();
    pump(&mut s, 30, 7);
    let first = s.eligible_uploads(&auth(), 101, 10).unwrap().remove(0);
    s.finish_upload(&first, &auth(), 101, false).unwrap();
    assert!(s.eligible_uploads(&auth(), 102, 10).unwrap().is_empty());
    drop(s);
    let mut s = open(&t, c);
    let retry = s.eligible_uploads(&auth(), 5000, 10).unwrap().remove(0);
    assert_eq!(first.idempotency_key, retry.idempotency_key);
    assert_eq!(retry.failures, 1);
    s.finish_upload(&retry, &auth(), 5000, true).unwrap();
    assert_eq!(s.status().unwrap().pending_uploads, 0);
    assert_eq!(age(&mut s, 10_000, &Keep::default()), 1);
    assert_eq!(s.status().unwrap().archive_bytes, 0);
}

#[test]
fn practice_capture_is_not_retroactively_auto_uploaded() {
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    c.auto_upload = true;
    fs::write(c.save_directories[0].join("Practice.Civ6Save"), b"practice").unwrap();
    let mut s = open(&t, c);
    s.start();
    s.scan_step(0, Budget::default()).unwrap();
    s.associate(Some(auth()));
    pump(&mut s, 10, 10);
    assert_eq!(s.status().unwrap().artifacts, 1);
    assert_eq!(s.status().unwrap().pending_uploads, 0);
    let hash = s.list("", 1).unwrap()[0].sha256.clone();
    s.queue_manual_upload(&hash, &auth(), 100).unwrap();
    s.queue_manual_upload(&hash, &auth(), 100).unwrap();
    assert_eq!(s.status().unwrap().pending_uploads, 1);
}

#[test]
fn journal_offsets_partial_lines_gaps_and_restart_are_transactional() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let file = c.journal_directories[0].join("fixture.jsonl");
    let split = FIXTURE.len() - 5;
    fs::write(&file, &FIXTURE.as_bytes()[..split]).unwrap();
    let mut s = open(&t, c.clone());
    s.start();
    let reports = pump(&mut s, 0, 4);
    assert_eq!(
        reports
            .iter()
            .map(|r| r.journal_records_added)
            .sum::<usize>(),
        3
    );
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::SequenceGap)));
    drop(s);
    OpenOptions::new()
        .append(true)
        .open(file)
        .unwrap()
        .write_all(&FIXTURE.as_bytes()[split..])
        .unwrap();
    let mut s = open(&t, c);
    s.start();
    let reports = pump(&mut s, 100, 5);
    assert_eq!(
        reports
            .iter()
            .map(|r| r.journal_records_added)
            .sum::<usize>(),
        1
    );
    s.stop();
    s.export_journal("fixture", &t.path().join("observations-export"))
        .unwrap();
    let data = fs::read_to_string(t.path().join("observations-export")).unwrap();
    let rows: Vec<serde_json::Value> = data
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let original: Vec<serde_json::Value> = FIXTURE
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        rows[1..],
        original,
        "preserve attribution, unsupported applied HP and raw wall evidence"
    );
}

#[test]
fn rotation_truncation_duplicates_and_other_observers_do_not_add_totals() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let file = c.journal_directories[0].join("fixture.jsonl");
    fs::write(&file, FIXTURE).unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 4);
    fs::write(&file, FIXTURE.lines().next().unwrap().to_owned() + "\n").unwrap();
    let reports = pump(&mut s, 100, 4);
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::JournalReset)));
    fs::write(
        file.with_file_name("observer.jsonl"),
        FIXTURE.replace("\"fixture\"", "\"other-observer\""),
    )
    .unwrap();
    pump(&mut s, 200, 6);
    let status = s.journal_status().unwrap();
    assert_eq!(status["streams"].as_array().unwrap().len(), 2);
    assert_eq!(status["applied_damage"], "unavailable");
    assert_eq!(status["reload_lineage"], "unassociated");
    assert!(matches!(
        s.export_journal("fixture", &t.path().join("live-export")),
        Err(Error::ExportWhileRecording)
    ));
}

#[test]
fn every_pass_is_bounded_even_for_huge_or_oversized_untrusted_journals() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let file = c.journal_directories[0].join("oversize.jsonl");
    let f = fs::File::create(&file).unwrap();
    f.set_len(256 * 1024 * 1024).unwrap();
    drop(f);
    let mut s = open(&t, c);
    s.start();
    let budget = Budget {
        entries: 4,
        bytes: 16384,
        lines: 2,
    };
    let began = std::time::Instant::now();
    let mut total = 0;
    for i in 0..100 {
        let r = s.scan_step(i * 10, budget).unwrap();
        assert!(r.entries_checked <= budget.entries);
        assert!(r.bytes_read <= budget.bytes);
        assert!(r.lines_read <= budget.lines);
        total += r.bytes_read;
    }
    eprintln!(
        "bounded sparse-journal benchmark: 100 steps, {total} bytes, {:?}",
        began.elapsed()
    );
    assert!(
        total < 2 * 1024 * 1024,
        "must not reread the entire large file each tick"
    );
}

#[test]
fn producer_loss_unsupported_coverage_and_invalid_authority_are_explicit() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let file = c.journal_directories[0].join("fixture.jsonl");
    let extra = "{\"protocol\":1,\"stream\":\"fixture\",\"kind\":\"status\",\"issued\":7,\"queue_dropped\":2,\"rejected\":0,\"write_errors\":1,\"last_written\":5,\"state\":\"failed\"}\n";
    fs::write(file, FIXTURE.to_owned() + extra + "{\"protocol\":99}\n").unwrap();
    let mut s = open(&t, c);
    s.start();
    let reports = pump(&mut s, 0, 5);
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::ProducerLoss)));
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::JournalInvalid)));
    let fake = FIXTURE
        .lines()
        .next()
        .unwrap()
        .replace("\"session\":null", "\"session\":\"forged\"");
    assert!(crate::journal::sanitize(fake.as_bytes()).is_err());
    let fake_damage = FIXTURE
        .lines()
        .nth(1)
        .unwrap()
        .replace("\"applied_hp\":null", "\"applied_hp\":20");
    assert!(crate::journal::sanitize(fake_damage.as_bytes()).is_err());
}

#[test]
fn archive_bounds_orphans_and_no_clobber_export_are_visible() {
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    c.max_archive_bytes = 10;
    c.max_save_bytes = 10;
    fs::write(c.save_directories[0].join("First.Civ6Save"), b"first").unwrap();
    let mut s = open(&t, c.clone());
    s.start();
    pump(&mut s, 0, 8);
    fs::write(c.save_directories[0].join("Second.Civ6Save"), b"second").unwrap();
    let reports = pump(&mut s, 100, 8);
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::StorageFull)));
    let a = s.list("", 1).unwrap().remove(0);
    let destination = t.path().join("owned-by-user");
    fs::write(&destination, b"do not overwrite").unwrap();
    assert!(s.export(&a.sha256, &destination).is_err());
    assert_eq!(fs::read(destination).unwrap(), b"do not overwrite");
    drop(s);
    let orphan = t.path().join("archive/blobs").join("a".repeat(64));
    fs::write(&orphan, b"orphan").unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 200, 8);
    assert!(orphan.exists());
    assert_eq!(s.status().unwrap().artifacts, 1);
}

#[test]
fn journal_snapshots_upload_locally_only_with_fresh_matching_authorization() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    fs::write(c.journal_directories[0].join("fixture.jsonl"), FIXTURE).unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 5);
    s.stop();
    let a = s.seal_journal("fixture", 100).unwrap();
    assert_eq!(a.kind, "combat_journal");
    assert_eq!(
        s.status().unwrap().pending_uploads,
        0,
        "sealing is not upload consent"
    );
    s.queue_manual_upload(&a.sha256, &auth(), 101).unwrap();
    let task = s.eligible_uploads(&auth(), 101, 10).unwrap().remove(0);
    assert_eq!(task.kind, "combat_journal");
    assert!(s.open_upload(&task, &auth(), 101).is_ok());
    let other = ServerAssociation::from_authenticated_server(
        "other-account".into(),
        "session-fixture".into(),
        "attempt-fixture".into(),
        7,
        1_000_000,
    )
    .unwrap();
    assert!(s.eligible_uploads(&other, 101, 10).unwrap().is_empty());
    assert!(matches!(
        s.open_upload(&task, &other, 101),
        Err(Error::NotFound | Error::NotAuthorized)
    ));
    assert!(matches!(
        s.eligible_uploads(&auth(), 1_000_001, 10),
        Err(Error::NotAuthorized)
    ));
    assert_eq!(
        s.retain_after(10_000, 10, &Keep::default()).unwrap(),
        0,
        "retention must not silently discard pending uploads"
    );
}

#[test]
fn conflicting_observations_do_not_replace_earlier_data_and_long_lines_recover() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let file = c.journal_directories[0].join("fixture.jsonl");
    fs::write(&file, FIXTURE).unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 5);
    let conflict = FIXTURE
        .lines()
        .next()
        .unwrap()
        .replace("\"turn\":12", "\"turn\":99");
    let mut f = OpenOptions::new().append(true).open(file).unwrap();
    writeln!(f, "{conflict}").unwrap();
    f.write_all(&vec![b'x'; 20_000]).unwrap();
    f.write_all(b"\n").unwrap();
    let next = "{\"protocol\":1,\"stream\":\"fixture\",\"kind\":\"coverage\",\"seq\":6,\"epoch\":1,\"ordinal\":5,\"turn\":12,\"code\":5}\n";
    f.write_all(next.as_bytes()).unwrap();
    drop(f);
    let reports: Vec<_> = (0..20)
        .map(|i| {
            s.scan_step(
                100 + i,
                Budget {
                    bytes: 16384,
                    ..Default::default()
                },
            )
            .unwrap()
        })
        .collect();
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::ConflictingObservation)));
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::JournalLineTooLong)));
    assert_eq!(s.journal_status().unwrap()["streams"][0]["records"], 5);
    assert_eq!(s.journal_status().unwrap()["observed_gaps"][0]["first"], 3);
}

#[test]
fn existing_saves_are_local_only_even_with_a_match_selected_before_start() {
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    c.auto_upload = true;
    fs::write(c.save_directories[0].join("Older.Civ6Save"), b"older save").unwrap();
    let mut s = open(&t, c.clone());
    s.associate(Some(auth()));
    s.start();
    pump(&mut s, 0, 8);
    assert_eq!(s.status().unwrap().pending_uploads, 0);
    fs::write(c.save_directories[0].join("New.Civ6Save"), b"new save").unwrap();
    pump(&mut s, 100, 8);
    assert_eq!(s.status().unwrap().pending_uploads, 1);
    let task = s.eligible_uploads(&auth(), 200, 10).unwrap().remove(0);
    s.finish_upload(&task, &auth(), 200, true).unwrap();
    s.finish_upload(&task, &auth(), 201, false).unwrap();
    assert_eq!(
        s.status().unwrap().pending_uploads,
        0,
        "late failures cannot resurrect acknowledged work"
    );
}

#[test]
fn a_changed_source_abandons_its_partial_copy_and_reports_loss() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let save = c.save_directories[0].join("Auto.Civ6Save");
    fs::write(&save, vec![1; 100_000]).unwrap();
    let mut s = open(&t, c);
    s.start();
    for i in 0..8 {
        s.scan_step(
            i * 10,
            Budget {
                bytes: 16384,
                ..Default::default()
            },
        )
        .unwrap();
    }
    fs::write(save, vec![2; 110_000]).unwrap();
    let reports = pump(&mut s, 100, 12);
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::SourceChanged)));
    assert_eq!(s.list("", 100).unwrap()[0].bytes, 110_000);
    assert_eq!(s.status().unwrap().artifacts, 1);
}

#[test]
fn bounded_chunk_copy_benchmark() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let bytes = 8 * 1024 * 1024;
    fs::write(c.save_directories[0].join("Auto.Civ6Save"), vec![9; bytes]).unwrap();
    let mut s = open(&t, c);
    s.start();
    let start = std::time::Instant::now();
    let mut read = 0;
    let mut steps = 0;
    for now in 0..100 {
        let r = s.scan_step(now * 10, Budget::default()).unwrap();
        read += r.bytes_read;
        steps += 1;
        assert!(r.bytes_read <= Budget::default().bytes);
        if s.status().unwrap().artifacts == 1 {
            break;
        }
    }
    assert_eq!(read, bytes);
    assert_eq!(s.status().unwrap().artifacts, 1);
    eprintln!(
        "save-copy benchmark: {bytes} bytes, {steps} bounded steps, {:?}",
        start.elapsed()
    );
}

#[test]
fn gone_journal_files_release_cursor_capacity_without_deleting_observations() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    fs::write(c.journal_directories[0].join("fixture.jsonl"), FIXTURE).unwrap();
    let mut s = open(&t, c);
    for i in 0..128 {
        let missing = t.path().join(format!("missing-{i}.jsonl"));
        s.db.execute(
            "INSERT INTO cursors(path,offset,tail) VALUES(?,0,'')",
            [missing.to_str().unwrap()],
        )
        .unwrap();
    }
    s.start();
    let reports = pump(&mut s, 0, 5);
    assert_eq!(
        reports
            .iter()
            .map(|r| r.journal_records_added)
            .sum::<usize>(),
        4
    );
    assert!(reports
        .iter()
        .all(|r| r.entries_checked <= Budget::default().entries));
    assert_eq!(
        s.list_journal_streams("", 1).unwrap()[0]["stream"],
        "fixture"
    );
}

#[test]
fn regression_baseline_survives_candidate_eviction_and_restart() {
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    c.auto_upload = true;
    for i in 0..129 {
        fs::write(
            c.save_directories[0].join(format!("{i:03}.Civ6Save")),
            format!("baseline-{i}"),
        )
        .unwrap();
    }
    let mut s = open(&t, c.clone());
    s.associate(Some(auth()));
    s.start();
    pump(&mut s, 0, 170);
    assert_eq!(s.status().unwrap().artifacts, 129);
    assert_eq!(
        s.status().unwrap().pending_uploads,
        0,
        "cache eviction is not a new save version"
    );
    drop(s);
    let mut s = open(&t, c);
    s.associate(Some(auth()));
    s.start();
    pump(&mut s, 2000, 170);
    assert_eq!(s.status().unwrap().pending_uploads, 0);
}

#[test]
fn regression_deleted_upload_ticket_cannot_acknowledge_replacement() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    fs::write(c.save_directories[0].join("a.Civ6Save"), b"old").unwrap();
    let mut s = open(&t, c.clone());
    s.start();
    pump(&mut s, 0, 8);
    let old = s.list("", 10).unwrap().remove(0);
    s.queue_manual_upload(&old.sha256, &auth(), 100).unwrap();
    let stale = s.eligible_uploads(&auth(), 100, 10).unwrap().remove(0);
    s.delete(&old.sha256).unwrap();
    fs::write(c.save_directories[0].join("b.Civ6Save"), b"new").unwrap();
    pump(&mut s, 200, 8);
    let new = s.list("", 10).unwrap().remove(0);
    s.queue_manual_upload(&new.sha256, &auth(), 300).unwrap();
    let replacement = s.eligible_uploads(&auth(), 300, 10).unwrap().remove(0);
    assert!(replacement.id > stale.id);
    for field in 0..4 {
        let mut tampered = replacement.clone();
        match field {
            0 => tampered.bytes += 1,
            1 => tampered.kind = "combat_journal".into(),
            2 => tampered.revision += 1,
            _ => tampered.idempotency_key = "0".repeat(64),
        }
        assert!(s.open_upload(&tampered, &auth(), 301).is_err());
        assert!(s.finish_upload(&tampered, &auth(), 301, true).is_err());
    }
    assert!(matches!(
        s.finish_upload(&stale, &auth(), 301, true),
        Err(Error::NotFound)
    ));
    let mut forged = stale;
    forged.id = replacement.id;
    assert!(s.finish_upload(&forged, &auth(), 301, true).is_err());
    assert_eq!(s.status().unwrap().pending_uploads, 1);
}

#[test]
fn regression_scanner_is_restored_after_database_failure() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    fs::write(c.journal_directories[0].join("fixture.jsonl"), FIXTURE).unwrap();
    let mut s = open(&t, c);
    s.start();
    s.db.execute_batch("CREATE TRIGGER fail_insert BEFORE INSERT ON observations WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;").unwrap();
    assert!(s.scan_step(0, Budget::default()).is_err());
    assert_eq!(
        s.db.query_row(
            "SELECT value FROM metrics WHERE key='observation_count'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    s.db.execute_batch("DROP TRIGGER fail_insert;").unwrap();
    let r = pump(&mut s, 10, 5);
    assert_eq!(r.iter().map(|r| r.journal_records_added).sum::<usize>(), 4);
    s.stop();
    s.start();
    pump(&mut s, 100, 4);
    assert_eq!(s.journal_status().unwrap()["streams"][0]["records"], 4);
    s.delete_journal_stream("fixture").unwrap();
    assert_eq!(
        s.db.query_row(
            "SELECT value FROM metrics WHERE key='observation_count'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn regression_insufficient_budget_is_rejected_and_minimum_makes_progress() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let mut line = FIXTURE.lines().next().unwrap().to_owned();
    while line.len() < 4090 {
        line.push(' ');
    }
    line.push('\n');
    fs::write(c.journal_directories[0].join("fixture.jsonl"), line).unwrap();
    let mut s = open(&t, c);
    s.start();
    assert!(matches!(
        s.scan_step(
            0,
            Budget {
                bytes: 4096,
                ..Default::default()
            }
        ),
        Err(Error::InvalidConfiguration)
    ));
    let report = s
        .scan_step(
            10,
            Budget {
                bytes: 16384,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(report.journal_records_added, 1);
    assert!(report.bytes_read <= 16384);
}

#[test]
fn regression_missing_unread_journal_is_preserved_in_sealed_quality() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let path = c.journal_directories[0].join("fixture.jsonl");
    fs::write(&path, FIXTURE).unwrap();
    let mut s = open(&t, c);
    s.start();
    let r = s
        .scan_step(
            0,
            Budget {
                lines: 1,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(r.journal_records_added, 1);
    fs::remove_file(path).unwrap();
    let reports = pump(&mut s, 10, 5);
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::JournalSourceMissing)));
    s.db.execute("DELETE FROM notices", []).unwrap();
    s.stop();
    let artifact = s.seal_journal("fixture", 100).unwrap();
    let q = s.artifact_quality(&artifact.sha256).unwrap().unwrap();
    assert_eq!(q["quality"]["missing_sources"], 1);
    assert!(q["quality"]["unread_bytes_lost"].as_i64().unwrap() > 0);
}

#[test]
fn regression_sealing_freezes_conflict_reset_and_invalid_quality() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let path = c.journal_directories[0].join("fixture.jsonl");
    fs::write(&path, FIXTURE).unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 4);
    let conflict = FIXTURE
        .lines()
        .next()
        .unwrap()
        .replace("\"turn\":12", "\"turn\":99");
    let mut f = OpenOptions::new().append(true).open(&path).unwrap();
    writeln!(f, "{conflict}\nnot-json").unwrap();
    writeln!(f, "{}", "x".repeat(5000)).unwrap();
    writeln!(f, "{{\"protocol\":1,\"stream\":\"fixture\",\"kind\":\"status\",\"issued\":7,\"queue_dropped\":2,\"rejected\":0,\"write_errors\":1,\"last_written\":5,\"state\":\"failed\"}}").unwrap();
    drop(f);
    pump(&mut s, 100, 4);
    fs::write(&path, FIXTURE).unwrap();
    pump(&mut s, 200, 4);
    s.db.execute("DELETE FROM notices", []).unwrap();
    s.stop();
    let first = s.seal_journal("fixture", 300).unwrap();
    let q = s.artifact_quality(&first.sha256).unwrap().unwrap();
    assert_eq!(q["quality"]["conflicting_observations"], 1);
    assert_eq!(q["quality"]["invalid_records"], 1);
    assert_eq!(q["quality"]["oversized_lines"], 1);
    assert_eq!(q["quality"]["producer_loss_reports"], 1);
    assert_eq!(
        q["observed_gaps"][0],
        serde_json::json!({"first":3,"last":3})
    );
    assert!(q["quality"]["source_resets"].as_i64().unwrap() >= 1);
    s.start();
    let mut f = OpenOptions::new().append(true).open(path).unwrap();
    writeln!(f, "more-invalid").unwrap();
    drop(f);
    pump(&mut s, 400, 4);
    s.stop();
    let second = s.seal_journal("fixture", 500).unwrap();
    assert_ne!(first.sha256, second.sha256);
    assert_eq!(
        s.artifact_quality(&first.sha256).unwrap().unwrap(),
        q,
        "a sealed quality manifest is immutable"
    );
    s.delete_journal_stream("fixture").unwrap();
    assert_eq!(s.artifact_quality(&first.sha256).unwrap().unwrap(), q);
}

#[test]
fn regression_regular_file_replacement_with_matching_metadata_is_not_mixed() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let path = c.save_directories[0].join("Auto.Civ6Save");
    fs::write(&path, vec![1; 100_000]).unwrap();
    let hold = fs::File::open(&path).unwrap();
    let modified = hold.metadata().unwrap().modified().unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 2);
    assert_eq!(s.status().unwrap().pending_copies, 1);
    let replacement = path.with_extension("replacement");
    fs::write(&replacement, vec![2; 100_000]).unwrap();
    fs::File::options()
        .write(true)
        .open(&replacement)
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(modified))
        .unwrap();
    fs::rename(replacement, &path).unwrap();
    let reports = pump(&mut s, 100, 8);
    assert!(reports
        .iter()
        .any(|r| r.issues.contains(&Issue::SourceChanged)));
    assert_eq!(s.status().unwrap().artifacts, 1);
    drop(hold);
}

#[cfg(windows)]
fn junction(link: &std::path::Path, target: &std::path::Path) {
    use std::ffi::c_void;
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    #[link(name = "kernel32")]
    extern "system" {
        fn DeviceIoControl(
            handle: *mut c_void,
            code: u32,
            input: *const c_void,
            input_len: u32,
            output: *mut c_void,
            output_len: u32,
            returned: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
    }
    fs::create_dir(link).unwrap();
    let target = fs::canonicalize(target).unwrap();
    let target = target
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_owned();
    let substitute: Vec<u16> = format!(r"\??\{target}").encode_utf16().collect();
    let print: Vec<u16> = std::ffi::OsStr::new(&target).encode_wide().collect();
    let mut paths = Vec::new();
    for n in substitute
        .iter()
        .chain(std::iter::once(&0))
        .chain(print.iter())
        .chain(std::iter::once(&0))
    {
        paths.extend_from_slice(&n.to_le_bytes());
    }
    let mut buffer = Vec::new();
    buffer.extend_from_slice(&0xa0000003u32.to_le_bytes());
    buffer.extend_from_slice(&((8 + paths.len()) as u16).to_le_bytes());
    buffer.extend_from_slice(&0u16.to_le_bytes());
    for n in [
        0,
        (substitute.len() * 2) as u16,
        ((substitute.len() + 1) * 2) as u16,
        (print.len() * 2) as u16,
    ] {
        buffer.extend_from_slice(&n.to_le_bytes());
    }
    buffer.extend_from_slice(&paths);
    let directory = OpenOptions::new()
        .write(true)
        .custom_flags(0x02200000)
        .open(link)
        .unwrap();
    let mut returned = 0;
    let ok = unsafe {
        DeviceIoControl(
            directory.as_raw_handle(),
            0x000900a4,
            buffer.as_ptr().cast(),
            buffer.len() as u32,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
        )
    };
    assert_ne!(ok, 0, "{}", std::io::Error::last_os_error());
}

#[cfg(windows)]
#[test]
fn regression_windows_leaf_reparse_replacement_is_rejected_after_earlier_check() {
    let t = TempDir::new().unwrap();
    let root = t.path().join("confirmed");
    fs::create_dir(&root).unwrap();
    let outside = t.path().join("outside");
    fs::create_dir(&outside).unwrap();
    let leaf = root.join("Auto.Civ6Save");
    fs::write(&leaf, b"regular source").unwrap();
    let pinned = crate::source::directory(&root).unwrap();
    assert!(fs::symlink_metadata(&leaf).unwrap().is_file()); // prior scanner check
    fs::remove_file(&leaf).unwrap();
    junction(&leaf, &outside);
    let source = crate::source::Source {
        directory: pinned,
        name: "Auto.Civ6Save".into(),
        path: leaf,
    };
    assert!(
        source.open().is_err(),
        "an opened reparse handle must not be accepted as source data"
    );
}

#[cfg(windows)]
#[test]
fn regression_windows_confirmed_root_handle_cannot_be_redirected_by_junction() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let root = c.save_directories[0].clone();
    let path = root.join("Auto.Civ6Save");
    fs::write(&path, vec![1; 20_000]).unwrap();
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    let outside = t.path().join("outside");
    fs::create_dir(&outside).unwrap();
    let fake = outside.join("Auto.Civ6Save");
    fs::write(&fake, vec![2; 20_000]).unwrap();
    fs::File::options()
        .write(true)
        .open(fake)
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(modified))
        .unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 1);
    match fs::rename(&root, t.path().join("original-confirmed-root")) {
        Ok(()) => junction(&root, &outside),
        // Windows may deny replacing a pinned directory altogether. Both this
        // and handle-relative reads after a successful rename prevent redirection.
        Err(e) => assert_eq!(e.raw_os_error(), Some(32), "{e}"),
    }
    pump(&mut s, 10, 10);
    let a = s.list("", 10).unwrap().remove(0);
    s.export(&a.sha256, &t.path().join("verified-export"))
        .unwrap();
    assert_eq!(
        fs::read(t.path().join("verified-export")).unwrap(),
        vec![1; 20_000]
    );
}

#[cfg(windows)]
#[test]
fn regression_windows_confirmed_junction_keeps_its_original_target() {
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    let confirmed = c.save_directories[0].clone();
    fs::write(confirmed.join("Auto.Civ6Save"), b"confirmed").unwrap();
    let link = t.path().join("selected-folder");
    junction(&link, &confirmed);
    let outside = t.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("Auto.Civ6Save"), b"unconfirmed").unwrap();
    c.save_directories = vec![link.clone()];
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 1);
    fs::remove_dir(&link).unwrap();
    junction(&link, &outside);
    pump(&mut s, 10, 8);
    let artifact = s.list("", 10).unwrap().remove(0);
    s.export(&artifact.sha256, &t.path().join("selected-export"))
        .unwrap();
    assert_eq!(
        fs::read(t.path().join("selected-export")).unwrap(),
        b"confirmed"
    );
}

#[test]
fn regression_new_incomplete_suffix_loss_survives_restart_and_cursor_retirement() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let path = c.journal_directories[0].join("fixture.jsonl");
    fs::write(&path, FIXTURE).unwrap();
    let mut s = open(&t, c.clone());
    s.start();
    pump(&mut s, 0, 4);
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"partial")
        .unwrap();
    pump(&mut s, 100, 3);
    drop(s);
    fs::remove_file(path).unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 200, 5);
    s.stop();
    let artifact = s.seal_journal("fixture", 300).unwrap();
    let quality = s.artifact_quality(&artifact.sha256).unwrap().unwrap();
    assert_eq!(quality["quality"]["missing_sources"], 1);
    assert_eq!(quality["quality"]["unread_bytes_lost"], 7);
}

#[test]
fn regression_truncation_before_unread_bytes_preserves_known_loss() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let path = c.journal_directories[0].join("fixture.jsonl");
    fs::write(&path, FIXTURE).unwrap();
    let mut s = open(&t, c);
    s.start();
    s.scan_step(
        0,
        Budget {
            lines: 1,
            ..Default::default()
        },
    )
    .unwrap();
    let first = FIXTURE.lines().next().unwrap().to_owned() + "\n";
    fs::write(path, &first).unwrap();
    pump(&mut s, 10, 4);
    s.stop();
    let artifact = s.seal_journal("fixture", 100).unwrap();
    let quality = s.artifact_quality(&artifact.sha256).unwrap().unwrap();
    assert_eq!(quality["quality"]["source_resets"], 1);
    assert_eq!(
        quality["quality"]["unread_bytes_lost"],
        FIXTURE.len() - first.len()
    );
}

#[test]
fn a_full_list_of_seen_files_forgets_only_those_that_are_gone() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let write =
        |name: &str, modified: u64| {
            let path = c.save_directories[0].join(format!("{name}.Civ6Save"));
            fs::write(&path, name).unwrap();
            OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_times(fs::FileTimes::new().set_modified(
                    std::time::UNIX_EPOCH + std::time::Duration::from_millis(modified),
                ))
                .unwrap();
        };
    let mut s = open(&t, c.clone());
    s.start();
    write("Old", 1_000);
    pump(&mut s, 0, 6);
    // Files deleted since, and one on a drive that is not plugged in.
    let gone = (0..4094).map(|i| c.save_directories[0].join(format!("gone-{i}")));
    let away = t.path().join("unplugged/away");
    let tx = s.db.transaction().unwrap();
    for path in gone.chain([away]) {
        tx.execute(
            "INSERT INTO source_identities(path,stamp) VALUES(?,'1:2000000000:x')",
            [path.to_str().unwrap()],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    write("New", 9_000);
    let reports = pump(&mut s, 100, 6);
    assert!(reports
        .iter()
        .all(|r| !r.issues.contains(&Issue::QueueFull)));
    assert_eq!(s.status().unwrap().artifacts, 2);
    let listed =
        s.db.query_row("SELECT COUNT(*) FROM source_identities", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap();
    assert_eq!(listed, 3);
    // A file brought back with an old date is new. One that never left is not taken again.
    s.delete(&digest(b"Old")).unwrap();
    write("Copied", 1_500);
    pump(&mut s, 200, 20);
    drop(s);
    let mut s = open(&t, c.clone());
    s.start();
    pump(&mut s, 1_000, 20);
    assert_eq!(s.status().unwrap().artifacts, 2);
    assert!(s
        .db
        .query_row(
            "SELECT 1 FROM artifacts WHERE hash=?",
            [digest(b"Copied")],
            |_| Ok(())
        )
        .is_ok());
}

#[test]
fn stale_uncopied_candidates_release_slots_without_discarding_baseline_identity() {
    for unconfigured in [false, true] {
        let t = TempDir::new().unwrap();
        let mut c = config(&t);
        c.auto_upload = true;
        let old = c.save_directories[0].clone();
        for i in 0..128 {
            fs::write(
                old.join(format!("{i:03}.Civ6Save")),
                format!("baseline-{i}"),
            )
            .unwrap();
        }
        let mut s = open(&t, c.clone());
        s.associate(Some(auth()));
        s.start();
        s.scan_step(
            0,
            Budget {
                entries: 256,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            s.db.query_row(
                "SELECT COUNT(*) FROM candidates WHERE captured IS NULL",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            128
        );
        if unconfigured {
            drop(s);
            let selected = t.path().join("new-selected-saves");
            fs::create_dir(&selected).unwrap();
            c.save_directories = vec![selected];
            s = open(&t, c.clone());
            s.associate(Some(auth()));
            s.start();
        } else {
            for i in 0..128 {
                fs::remove_file(old.join(format!("{i:03}.Civ6Save"))).unwrap();
            }
        }
        fs::write(c.save_directories[0].join("New.Civ6Save"), b"new save").unwrap();
        let reports = pump(&mut s, 10, 30);
        assert!(reports
            .iter()
            .all(|r| r.entries_checked <= Budget::default().entries));
        assert!(reports
            .iter()
            .any(|r| r.issues.contains(&Issue::UncopiedSaveUnavailable)));
        assert_eq!(s.status().unwrap().artifacts, 1);
        assert_eq!(lost(&s), 128);
        assert_eq!(
            s.db.query_row("SELECT COUNT(*) FROM source_identities", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            129
        );
        assert_eq!(
            s.db.query_row(
                "SELECT COUNT(*) FROM source_identities WHERE association IS NOT NULL AND path<>?",
                [c.save_directories[0].join("New.Civ6Save").to_str().unwrap()],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        s.db.execute("DELETE FROM notices", []).unwrap();
        drop(s);
        let s = open(&t, c);
        assert_eq!(lost(&s), 128);
    }
}

#[test]
fn a_full_pass_reads_each_folder_once() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    for i in 0..10 {
        fs::write(c.save_directories[0].join(format!("{i}.Civ6Save")), b"save").unwrap();
    }
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 20);
    let pass = |s: &mut CaptureStore, now| {
        let r = s.scan_step(now, Budget::default()).unwrap();
        (r.entries_checked, r.more_work)
    };
    assert_eq!(pass(&mut s, 1_000), (10, false));
    assert_eq!(pass(&mut s, 2_000), (10, false));
}
#[test]
fn tiny_entry_budgets_run_maintenance_without_starving_save_scanning() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let path = c.save_directories[0].join("New.Civ6Save");
    let mut s = open(&t, c.clone());
    for i in 0..5 {
        let path = c.save_directories[0].join(format!("missing-{i}.Civ6Save"));
        s.db.execute(
            "INSERT INTO candidates(path,stamp,size,seen) VALUES(?,'old',4,0)",
            [path.to_str().unwrap()],
        )
        .unwrap();
        s.db.execute(
            "INSERT INTO source_identities(path,stamp) VALUES(?,'old')",
            [path.to_str().unwrap()],
        )
        .unwrap();
    }
    fs::write(path, b"new").unwrap();
    s.start();
    for now in 0..48 {
        let r = s
            .scan_step(
                now * 10,
                Budget {
                    entries: 1,
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(r.entries_checked <= 1);
    }
    assert_eq!(s.status().unwrap().artifacts, 1);
    assert_eq!(lost(&s), 5);
    assert_eq!(
        s.db.query_row("SELECT COUNT(*) FROM source_identities", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        6
    );
}

#[test]
fn unchanged_practice_save_stays_local_when_it_returns_after_candidate_cleanup() {
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    c.auto_upload = true;
    let path = c.save_directories[0].join("Practice.Civ6Save");
    let held = t.path().join("temporarily-away");
    fs::write(&path, b"practice").unwrap();
    let mut s = open(&t, c);
    s.associate(Some(auth()));
    s.start();
    s.scan_step(0, Budget::default()).unwrap();
    fs::rename(&path, &held).unwrap();
    pump(&mut s, 10, 4);
    assert_eq!(lost(&s), 1);
    assert_eq!(s.status().unwrap().pending_copies, 0);
    fs::rename(held, &path).unwrap();
    pump(&mut s, 100, 8);
    assert_eq!(s.status().unwrap().artifacts, 1);
    assert_eq!(s.status().unwrap().pending_uploads, 0);
}

#[test]
fn missing_configured_folder_releases_uncopied_slots_after_restart() {
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    let old = c.save_directories[0].clone();
    for i in 0..128 {
        fs::write(old.join(format!("{i:03}.Civ6Save")), b"baseline").unwrap();
    }
    let mut s = open(&t, c.clone());
    s.start();
    s.scan_step(
        0,
        Budget {
            entries: 256,
            ..Default::default()
        },
    )
    .unwrap();
    drop(s);
    for i in 0..128 {
        fs::remove_file(old.join(format!("{i:03}.Civ6Save"))).unwrap();
    }
    fs::remove_dir(&old).unwrap();
    let selected = t.path().join("other-selected-saves");
    fs::create_dir(&selected).unwrap();
    fs::write(selected.join("New.Civ6Save"), b"new").unwrap();
    c.save_directories.push(selected);
    let mut s = open(&t, c);
    s.start();
    let reports = pump(&mut s, 10, 30);
    assert!(reports
        .iter()
        .all(|r| r.entries_checked <= Budget::default().entries));
    assert_eq!(s.status().unwrap().artifacts, 1);
    assert_eq!(lost(&s), 128);
}

#[test]
fn attempt_bundle_snapshot_is_cumulative_beyond_32_and_reopens_done_tickets() {
    use std::io::Read;
    let t = TempDir::new().unwrap();
    let mut c = config(&t);
    c.auto_upload = true;
    let mut s = open(&t, c.clone());
    s.associate(Some(auth()));
    s.start();
    pump(&mut s, 0, 3);
    for i in 0..40 {
        fs::write(
            c.save_directories[0].join(format!("{i:03}.Civ6Save")),
            format!("save-{i:03}"),
        )
        .unwrap();
    }
    pump(&mut s, 100, 52);
    assert_eq!(
        s.eligible_uploads(&auth(), 1000, 512).unwrap().len(),
        32,
        "legacy retry-page cap is unchanged"
    );
    let old = s.attempt_upload_snapshot(&auth(), 1000).unwrap();
    assert_eq!(old.len(), 40);
    let hashes = [old[0].sha256.clone(), old[1].sha256.clone()];
    assert_eq!(s.linked_attempts(&hashes).unwrap(), ["attempt-fixture"]);
    assert!(s.linked_attempts(&["b".repeat(64)]).unwrap().is_empty());
    for ticket in &old {
        s.finish_upload(ticket, &auth(), 1000, true).unwrap();
        s.finish_upload(ticket, &auth(), 1000, true).unwrap();
    }
    assert_eq!(s.linked_attempts(&hashes).unwrap(), ["attempt-fixture"]);
    assert!(s.eligible_uploads(&auth(), 1001, 32).unwrap().is_empty());
    assert!(matches!(
        s.open_upload(&old[0], &auth(), 1001),
        Err(Error::NotFound)
    ));
    for i in 40..48 {
        fs::write(
            c.save_directories[0].join(format!("{i:03}.Civ6Save")),
            format!("save-{i:03}"),
        )
        .unwrap();
    }
    pump(&mut s, 1100, 20);
    let retry = s.eligible_uploads(&auth(), 1400, 32).unwrap().remove(0);
    s.finish_upload(&retry, &auth(), 1400, false).unwrap();
    assert_eq!(s.eligible_uploads(&auth(), 1401, 32).unwrap().len(), 7);
    drop(s);
    let mut s = open(&t, c.clone());
    let complete = s.attempt_upload_snapshot(&auth(), 1401).unwrap();
    assert_eq!(complete.len(), 48);
    for (before, after) in old.iter().zip(&complete) {
        assert_eq!(before.id, after.id);
        assert_eq!(before.idempotency_key, after.idempotency_key);
    }
    assert!(
        complete.iter().any(|t| t.id == retry.id),
        "future retry is still part of cumulative coverage"
    );
    for ticket in &complete {
        let mut bytes = Vec::new();
        s.open_attempt_upload(ticket, &auth(), 1401)
            .unwrap()
            .file()
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(crate::store::digest(&bytes), ticket.sha256);
        assert_eq!(bytes.len() as u64, ticket.bytes);
        assert!((0..48).any(|i| bytes == format!("save-{i:03}").as_bytes()));
    }
    s.finish_upload(&old[0], &auth(), 1401, true).unwrap();
    assert_eq!(s.status().unwrap().pending_uploads, 8);
}

#[test]
fn attempt_bundle_snapshot_scope_expiry_and_exact_ticket_reads_fail_closed() {
    use std::io::Read;
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let mut s = open(&t, c.clone());
    s.start();
    fs::write(
        c.save_directories[0].join("One.Civ6Save"),
        b"first recording",
    )
    .unwrap();
    fs::write(
        c.save_directories[0].join("Two.Civ6Save"),
        b"second recording",
    )
    .unwrap();
    pump(&mut s, 0, 8);
    let artifacts = s.list("", 100).unwrap();
    s.queue_manual_upload(&artifacts[0].sha256, &auth(), 100)
        .unwrap();
    let ticket = s.attempt_upload_snapshot(&auth(), 100).unwrap().remove(0);
    s.finish_upload(&ticket, &auth(), 100, true).unwrap();
    let variants = [
        ("other-account", "session-fixture", "attempt-fixture", 7),
        ("account-fixture", "other-session", "attempt-fixture", 7),
        ("account-fixture", "session-fixture", "other-attempt", 7),
        ("account-fixture", "session-fixture", "attempt-fixture", 8),
    ];
    for (account, session, attempt, revision) in variants {
        let other = ServerAssociation::from_authenticated_server(
            account.into(),
            session.into(),
            attempt.into(),
            revision,
            1_000_000,
        )
        .unwrap();
        assert!(s.attempt_upload_snapshot(&other, 101).unwrap().is_empty());
        s.queue_manual_upload(&artifacts[1].sha256, &other, 101)
            .unwrap();
        let rows = s.attempt_upload_snapshot(&other, 101).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].sha256, artifacts[1].sha256);
        assert!(s.open_attempt_upload(&ticket, &other, 101).is_err());
        assert!(s.open_attempt_upload(&rows[0], &auth(), 101).is_err());
    }
    assert_eq!(
        s.attempt_upload_snapshot(&auth(), 101).unwrap().len(),
        1,
        "only explicitly associated tickets, not all local blobs"
    );
    for field in 0..8 {
        let mut forged = ticket.clone();
        match field {
            0 => forged.id += 1,
            1 => forged.sha256 = artifacts[1].sha256.clone(),
            2 => forged.bytes += 1,
            3 => forged.kind = "combat_journal".into(),
            4 => forged.session = "other-session".into(),
            5 => forged.attempt = "other-attempt".into(),
            6 => forged.revision += 1,
            _ => forged.idempotency_key = "0".repeat(64),
        }
        assert!(s.open_attempt_upload(&forged, &auth(), 101).is_err());
    }
    let expired = ServerAssociation::from_authenticated_server(
        "account-fixture".into(),
        "session-fixture".into(),
        "attempt-fixture".into(),
        7,
        101,
    )
    .unwrap();
    assert!(matches!(
        s.attempt_upload_snapshot(&expired, 101),
        Err(Error::NotAuthorized)
    ));
    assert!(matches!(
        s.open_attempt_upload(&ticket, &expired, 101),
        Err(Error::NotAuthorized)
    ));
    let mut bytes = Vec::new();
    s.open_attempt_upload(&ticket, &auth(), 101)
        .unwrap()
        .file()
        .unwrap()
        .read_to_end(&mut bytes)
        .unwrap();
    assert_eq!(crate::store::digest(&bytes), ticket.sha256);
    let blob = t.path().join("archive/blobs").join(&ticket.sha256);
    fs::write(&blob, b"short").unwrap();
    assert!(matches!(
        s.open_attempt_upload(&ticket, &auth(), 101),
        Err(Error::NotFound)
    ));
    fs::remove_file(blob).unwrap();
    assert!(matches!(
        s.open_attempt_upload(&ticket, &auth(), 101),
        Err(Error::NotFound)
    ));
    s.delete(&ticket.sha256).unwrap();
    assert!(s.attempt_upload_snapshot(&auth(), 101).unwrap().is_empty());
}

#[test]
fn attempt_bundle_snapshot_returns_every_ticket() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    let tx = s.db.transaction().unwrap();
    for i in 0..513 {
        let hash = crate::store::digest(format!("synthetic-{i}").as_bytes());
        tx.execute(
            "INSERT INTO artifacts(hash,bytes,captured) VALUES(?,1,0)",
            [&hash],
        )
        .unwrap();
        tx.execute("INSERT INTO uploads(hash,account,session,attempt,revision,done) VALUES(?,'account-fixture','session-fixture','attempt-fixture',7,?)",rusqlite::params![hash,i<512]).unwrap();
    }
    tx.commit().unwrap();
    assert_eq!(s.attempt_upload_snapshot(&auth(), 100).unwrap().len(), 513);
    assert_eq!(
        s.eligible_uploads(&auth(), 100, 32).unwrap().len(),
        1,
        "only the unfinished row is still due"
    );
}

#[test]
fn export_lease_survives_pruning_and_store_close_during_slow_chunked_copy() {
    use std::sync::mpsc::sync_channel;
    fn assert_send<T: Send>() {}
    assert_send::<ExportLease>();
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let bytes = vec![37u8; 3 * 64 * 1024 + 17];
    fs::write(c.save_directories[0].join("Auto.Civ6Save"), &bytes).unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 8);
    let artifact = s.list("", 1).unwrap().remove(0);
    let lease = s.open_export(&artifact.sha256).unwrap();
    assert_eq!(lease.artifact().sha256, artifact.sha256);
    assert_eq!(
        lease.file().unwrap().metadata().unwrap().len(),
        bytes.len() as u64
    );
    let mut readonly = lease.file().unwrap();
    assert!(readonly.write_all(b"cannot write").is_err());
    #[cfg(windows)]
    assert!(
        OpenOptions::new()
            .write(true)
            .open(t.path().join("archive/blobs").join(&artifact.sha256))
            .is_err(),
        "a live export lease denies new writers while sharing deletion"
    );
    let destination = t.path().join("selected-export");
    let target = destination.clone();
    let (ready, ready_rx) = sync_channel(0);
    let (resume, resume_rx) = sync_channel(0);
    let worker = std::thread::spawn(move || {
        lease.copy_to(&target, |copied| {
            if copied == 64 * 1024 {
                ready.send(()).unwrap();
                resume_rx.recv().unwrap();
            }
            false
        })
    });
    ready_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    // On Windows this specifically exercises FILE_SHARE_DELETE while the read
    // lease remains live. No SQL pin or destination path is held by the actor.
    let pruned = s.retain_after(1000, 10, &Keep::default());
    let deleted = s.delete(&artifact.sha256);
    drop(s);
    resume.send(()).unwrap();
    let copied = worker.join().unwrap();
    // Retention leaves a save that is being exported. Deleting it by hand does not stop the copy.
    assert_eq!(pruned.unwrap(), 0);
    deleted.unwrap();
    copied.unwrap();
    assert_eq!(fs::read(destination).unwrap(), bytes);
}

#[test]
fn export_lease_cancellation_no_clobber_and_hash_failure_leave_no_partial_output() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let bytes = vec![11u8; 3 * 64 * 1024 + 17];
    fs::write(c.save_directories[0].join("Auto.Civ6Save"), &bytes).unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 8);
    let artifact = s.list("", 1).unwrap().remove(0);
    let directory = t.path().join("exports");
    fs::create_dir(&directory).unwrap();
    let target = directory.join("recording");
    let mut last = 0;
    let result = s
        .open_export(&artifact.sha256)
        .unwrap()
        .copy_to(&target, |copied| {
            assert!(copied - last <= 64 * 1024);
            last = copied;
            copied >= 64 * 1024
        });
    assert!(matches!(result, Err(Error::ExportCancelled)));
    assert_eq!(last, 64 * 1024);
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 0);
    fs::write(&target, b"existing destination").unwrap();
    assert!(s.export(&artifact.sha256, &target).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"existing destination");
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
    fs::remove_file(&target).unwrap();
    // Equal-length corruption is detected by the worker's final SHA check.
    fs::write(
        t.path().join("archive/blobs").join(&artifact.sha256),
        vec![12u8; bytes.len()],
    )
    .unwrap();
    let lease = s.open_export(&artifact.sha256).unwrap();
    assert!(matches!(
        lease.copy_to(&target, |_| false),
        Err(Error::ExportSourceChanged)
    ));
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 0);
}

#[test]
fn export_lease_requires_catalog_authority_and_rejects_reparse_sources() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    fs::write(c.save_directories[0].join("Auto.Civ6Save"), b"recording").unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 0, 8);
    let artifact = s.list("", 1).unwrap().remove(0);
    let orphan = crate::store::digest(b"orphan");
    fs::write(t.path().join("archive/blobs").join(&orphan), b"orphan").unwrap();
    assert!(matches!(s.open_export(&orphan), Err(Error::NotFound)));
    assert!(matches!(s.open_export("../outside"), Err(Error::NotFound)));
    let blob = t.path().join("archive/blobs").join(&artifact.sha256);
    fs::write(&blob, b"short").unwrap();
    assert!(matches!(
        s.open_export(&artifact.sha256),
        Err(Error::ExportSourceChanged)
    ));
    fs::remove_file(&blob).unwrap();
    #[cfg(windows)]
    {
        let outside = t.path().join("outside");
        fs::create_dir(&outside).unwrap();
        junction(&blob, &outside);
        assert!(s.open_export(&artifact.sha256).is_err());
    }
    #[cfg(unix)]
    {
        let outside = t.path().join("outside");
        fs::write(&outside, b"recording").unwrap();
        std::os::unix::fs::symlink(outside, &blob).unwrap();
        assert!(s.open_export(&artifact.sha256).is_err());
    }
}

#[test]
fn regression_entry_limit_requests_more_work_and_recovery_finishes_with_cursors() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    fs::write(c.journal_directories[0].join("fixture.jsonl"), FIXTURE).unwrap();
    let mut s = open(&t, c);
    s.start();
    let report = s
        .scan_step(
            0,
            Budget {
                entries: 1,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(report.more_work);
    assert!(report.entries_checked <= 1);
    pump(&mut s, 10, 4);
    drop(s);
    let c = Config {
        journal_directories: vec![t.path().join("journals")],
        ..Default::default()
    };
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 100, 4);
}

#[test]
fn regression_v1_schema_migrates_upload_ids_and_baseline_catalog() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    fs::write(c.save_directories[0].join("Auto.Civ6Save"), b"save").unwrap();
    let mut s = open(&t, c.clone());
    s.start();
    pump(&mut s, 0, 8);
    let artifact = s.list("", 10).unwrap().remove(0);
    s.queue_manual_upload(&artifact.sha256, &auth(), 100)
        .unwrap();
    let original = s.eligible_uploads(&auth(), 100, 10).unwrap().remove(0);
    // Recreate the previous development schema without losing its queue data.
    s.db.execute_batch("PRAGMA foreign_keys=OFF; BEGIN; ALTER TABLE uploads RENAME TO uploads_v2;
        CREATE TABLE uploads(id INTEGER PRIMARY KEY,hash TEXT NOT NULL REFERENCES artifacts(hash) ON DELETE CASCADE,account TEXT NOT NULL,session TEXT NOT NULL,attempt TEXT NOT NULL,revision INTEGER NOT NULL,failures INTEGER NOT NULL DEFAULT 0,next_retry INTEGER NOT NULL DEFAULT 0,done INTEGER NOT NULL DEFAULT 0,UNIQUE(hash,account,session,attempt,revision));
        INSERT INTO uploads SELECT * FROM uploads_v2; DROP TABLE uploads_v2;
        DROP TABLE source_identities; ALTER TABLE cursors DROP COLUMN seen_bytes; ALTER TABLE cursors DROP COLUMN identity;
        DROP TRIGGER observation_count_add; DROP TRIGGER observation_count_remove; DELETE FROM metrics WHERE key='observation_count';
        PRAGMA user_version=1; COMMIT;").unwrap();
    drop(s);
    let mut s = open(&t, c);
    let restored = s.eligible_uploads(&auth(), 101, 10).unwrap().remove(0);
    assert_eq!(original.id, restored.id);
    assert_eq!(original.idempotency_key, restored.idempotency_key);
    assert_eq!(
        s.db.query_row("SELECT COUNT(*) FROM source_identities", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    s.open_upload(&original, &auth(), 101).unwrap();
    s.delete(&artifact.sha256).unwrap();
    s.db.execute(
        "INSERT INTO artifacts(hash,bytes,captured) VALUES(?,1,0)",
        ["a".repeat(64)],
    )
    .unwrap();
    s.queue_manual_upload(&"a".repeat(64), &auth(), 102)
        .unwrap();
    assert!(s.eligible_uploads(&auth(), 102, 10).unwrap()[0].id > original.id);
}

/// Twenty bytes per save, room for five.
fn small(t: &TempDir) -> Config {
    Config {
        max_archive_bytes: 100,
        max_save_bytes: 20,
        ..config(t)
    }
}
/// Writes a save and scans until it is captured or refused.
fn save(s: &mut CaptureStore, t: &TempDir, name: &str, at: u64) -> Vec<StepReport> {
    fs::write(
        t.path().join("saves").join(format!("{name}.Civ6Save")),
        format!("{name:-<20}"),
    )
    .unwrap();
    pump(s, at, 6)
}
fn hash(name: &str) -> String {
    digest(format!("{name:-<20}").as_bytes())
}
fn stored(s: &CaptureStore, names: &[&str]) -> Vec<bool> {
    let all: Vec<_> = s
        .list("", 100)
        .unwrap()
        .into_iter()
        .map(|a| a.sha256)
        .collect();
    names.iter().map(|name| all.contains(&hash(name))).collect()
}
/// Links saves to a match, as uploaded or still waiting.
fn link(s: &CaptureStore, names: &[&str], session: &str, done: bool) {
    for name in names {
        s.db.execute(
            "INSERT INTO uploads(hash,account,session,attempt,revision,done) VALUES(?,'account',?,'attempt',1,?)",
            rusqlite::params![hash(name), session, done],
        )
        .unwrap();
    }
}
/// Puts every save in a game, one for each linked match, on a store already packed once.
fn sort(s: &CaptureStore) {
    s.db.execute_batch(
        "INSERT INTO games(seeds) SELECT DISTINCT session FROM uploads u
             WHERE NOT EXISTS(SELECT 1 FROM games g WHERE g.seeds=u.session);
         INSERT OR IGNORE INTO game_saves(hash,game)
             SELECT u.hash,g.id FROM uploads u JOIN games g ON g.seeds=u.session;
         INSERT INTO games(seeds) SELECT hash FROM artifacts a
             WHERE NOT EXISTS(SELECT 1 FROM game_saves s WHERE s.hash=a.hash);
         INSERT OR IGNORE INTO game_saves(hash,game)
             SELECT a.hash,g.id FROM artifacts a JOIN games g ON g.seeds=a.hash;
         INSERT OR IGNORE INTO metrics VALUES('settled',1);",
    )
    .unwrap();
}
fn room(s: &mut CaptureStore, keep: &Keep) -> usize {
    sort(s);
    s.make_room(keep).unwrap()
}
fn age(s: &mut CaptureStore, oldest: u64, keep: &Keep) -> usize {
    sort(s);
    s.retain_after(oldest, 100, keep).unwrap()
}
fn full_reports(reports: &[StepReport]) -> usize {
    reports
        .iter()
        .filter(|r| r.issues.contains(&Issue::StorageFull))
        .count()
}
fn lost(s: &CaptureStore) -> i64 {
    let count = "SELECT COALESCE((SELECT value FROM metrics WHERE key='uncopied_saves_lost'),0)";
    s.db.query_row(count, [], |r| r.get(0)).unwrap()
}

fn notices(s: &CaptureStore) -> i64 {
    s.db.query_row(
        "SELECT COUNT(*) FROM notices WHERE kind='StorageFull'",
        [],
        |r| r.get(0),
    )
    .unwrap()
}

#[test]
fn a_full_budget_drops_the_oldest_match_whole_and_records_again() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    // The first match's later save is newer than the single game played between its saves.
    save(&mut s, &t, "first-a", HOUR);
    save(&mut s, &t, "lone", 2 * HOUR);
    save(&mut s, &t, "first-b", 3 * HOUR);
    save(&mut s, &t, "second-a", 4 * HOUR);
    save(&mut s, &t, "second-b", 5 * HOUR);
    link(&s, &["first-a", "first-b"], "first", true);
    link(&s, &["second-a", "second-b"], "second", true);
    assert!(!s.is_full());
    assert_eq!(room(&mut s, &Keep::default()), 0);

    assert_eq!(full_reports(&save(&mut s, &t, "new", 6 * HOUR)), 1);
    assert!(s.is_full());
    // Not tried again, and written down once.
    let later = pump(&mut s, 6 * HOUR + 1000, 40);
    assert_eq!(full_reports(&later), 0);
    assert!(later.iter().all(|r| r.bytes_read == 0));
    assert_eq!(notices(&s), 1);

    // The single game is older than the first match, whose newest save counts.
    assert_eq!(room(&mut s, &Keep::default()), 1);
    assert_eq!(
        stored(&s, &["lone", "first-a", "first-b", "second-a", "second-b"]),
        [false, true, true, true, true]
    );
    assert!(!s.is_full());
    pump(&mut s, 7 * HOUR, 6);
    assert_eq!(stored(&s, &["new", "lone"]), [true, false]);

    save(&mut s, &t, "newer", 8 * HOUR);
    assert_eq!(room(&mut s, &Keep::default()), 2);
    assert_eq!(
        stored(&s, &["first-a", "first-b", "second-a", "new"]),
        [false, false, true, true]
    );
    assert_eq!(s.status().unwrap().archive_bytes, 60);
    assert_eq!(
        fs::read_dir(t.path().join("archive/blobs"))
            .unwrap()
            .count(),
        3
    );
    // Saves still in the folder do not come back once dropped, also after a restart.
    pump(&mut s, 9 * HOUR, 12);
    drop(s);
    let mut s = open(&t, small(&t));
    s.start();
    pump(&mut s, 10 * HOUR, 40);
    assert_eq!(stored(&s, &["lone", "first-a", "first-b"]), [false; 3]);
    assert_eq!(s.status().unwrap().artifacts, 4);
}

#[test]
fn saves_that_are_still_needed_are_never_dropped() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    let names = ["sent", "waiting", "wanted", "live", "read"];
    for (i, name) in names.iter().enumerate() {
        save(&mut s, &t, name, (i as u64 + 1) * HOUR);
    }
    // One save of the match is uploaded, the other still waits.
    link(&s, &["sent"], "unfinished", true);
    link(&s, &["waiting"], "unfinished", false);
    link(&s, &["live"], "playing", true);
    let keep = Keep {
        hashes: [hash("wanted")].into(),
        sessions: ["playing".to_string()].into(),
        ..Default::default()
    };
    let lease = s.open_export(&hash("read")).unwrap();
    save(&mut s, &t, "new", 7 * HOUR);
    assert_eq!(room(&mut s, &keep), 0);
    assert_eq!(age(&mut s, LATER, &keep), 0);
    assert_eq!(stored(&s, &names), [true; 5]);
    assert!(s.is_full());
    assert_eq!(full_reports(&pump(&mut s, 8 * HOUR, 20)), 0);
    assert_eq!(notices(&s), 1);

    drop(lease);
    assert_eq!(room(&mut s, &keep), 1);
    assert_eq!(stored(&s, &names), [true, true, true, true, false]);
    pump(&mut s, 9 * HOUR, 6);
    assert_eq!(stored(&s, &["new"]), [true]);
    // Age retention goes by the same rules.
    assert_eq!(age(&mut s, LATER, &keep), 1);
    assert_eq!(stored(&s, &names), [true, true, true, true, false]);
}

#[test]
fn a_waiting_match_goes_only_when_stale_and_after_every_other_save() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    let names = ["old", "free-a", "free-b", "queued", "fresh"];
    for (i, name) in names.iter().enumerate() {
        save(&mut s, &t, name, (i as u64 + 1) * HOUR);
    }
    link(&s, &["old"], "old", false);
    link(&s, &["fresh"], "fresh", false);
    // "old" and "fresh" only wait in the queue. An upload that began holds "queued".
    let keep = Keep {
        pending_hashes: [hash("queued")].into(),
        stale_before: 5 * HOUR,
        ..Default::default()
    };
    // The oldest save is waiting, so a newer free one goes first.
    save(&mut s, &t, "new", 30 * HOUR);
    assert_eq!(room(&mut s, &keep), 1);
    assert_eq!(stored(&s, &names), [true, false, true, true, true]);
    pump(&mut s, 31 * HOUR, 6);
    let young = Keep {
        stale_before: 0,
        ..keep.clone()
    };
    age(&mut s, 100 * HOUR, &young);
    assert_eq!(stored(&s, &names), [true, false, false, true, true]);
    age(&mut s, 100 * HOUR, &keep);
    assert_eq!(stored(&s, &names), [false, false, false, true, true]);
    assert_eq!(stored(&s, &["new"]), [false]);
}

#[test]
fn an_archive_that_is_full_records_again_after_a_restart() {
    let t = TempDir::new().unwrap();
    let counted = Config {
        max_archive_bytes: 50,
        max_save_bytes: 20,
        ..config(&t)
    };
    let mut s = open(&t, counted);
    s.start();
    save(&mut s, &t, "a", HOUR);
    save(&mut s, &t, "b", 2 * HOUR);
    save(&mut s, &t, "refused", 3 * HOUR);
    assert!(s.is_full());
    drop(s);
    // With the higher limit the save still in the folder is taken, and nothing is dropped.
    let mut s = open(&t, config(&t));
    s.start();
    pump(&mut s, 4 * HOUR, 20);
    assert_eq!(stored(&s, &["a", "b", "refused"]), [true; 3]);
    drop(s);
    // An archive full of bytes finds that out again, then makes room.
    let tight = Config {
        max_archive_bytes: 60,
        max_save_bytes: 20,
        ..config(&t)
    };
    let mut s = open(&t, tight);
    s.start();
    save(&mut s, &t, "more", 5 * HOUR);
    assert!(s.is_full());
    assert!(room(&mut s, &Keep::default()) > 0);
    pump(&mut s, 6 * HOUR, 6);
    assert_eq!(stored(&s, &["a", "more"]), [false, true]);
}

#[test]
fn one_refused_save_does_not_block_the_others() {
    let t = TempDir::new().unwrap();
    let c = Config {
        max_save_bytes: 60,
        ..small(&t)
    };
    let mut s = open(&t, c);
    s.start();
    for (i, name) in ["w1", "w2", "w3", "free1"].iter().enumerate() {
        save(&mut s, &t, name, (i as u64 + 1) * HOUR);
    }
    let keep = Keep {
        hashes: ["w1", "w2", "w3"].map(hash).into(),
        ..Default::default()
    };
    let big = t.path().join("saves/big.Civ6Save");
    fs::write(&big, [b'b'; 60]).unwrap();
    pump(&mut s, 5 * HOUR, 6);
    // The big one is refused, and a smaller one still goes in.
    save(&mut s, &t, "free2", 6 * HOUR);
    assert_eq!(stored(&s, &["free2"]), [true]);
    // Room is made for the refused save that can fit, not the one that never will.
    save(&mut s, &t, "next", 30 * HOUR);
    assert_eq!(room(&mut s, &keep), 1);
    pump(&mut s, 31 * HOUR, 6);
    assert_eq!(stored(&s, &["free1", "next"]), [false, true]);
    // A refused file that is gone is forgotten.
    assert!(s.is_full());
    fs::remove_file(big).unwrap();
    assert_eq!(room(&mut s, &keep), 0);
    assert!(!s.is_full());
}

#[test]
fn a_clock_set_back_does_not_hold_up_recording() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    // Seen once, then the clock goes back an hour.
    fs::write(t.path().join("saves/a.Civ6Save"), format!("{:-<20}", "a")).unwrap();
    pump(&mut s, 10 * HOUR, 1);
    pump(&mut s, 9 * HOUR, 6);
    assert_eq!(stored(&s, &["a"]), [true]);
    // The same while waiting out a full disk.
    s.write_error = Some(|| Error::StorageFull);
    save(&mut s, &t, "b", 9 * HOUR + 1000);
    s.write_error = None;
    pump(&mut s, 8 * HOUR, 6);
    assert_eq!(stored(&s, &["b"]), [true]);
}

#[test]
fn a_full_disk_waits_and_deletes_nothing() {
    let errors: [fn() -> Error; 2] = [
        || std::io::Error::from(std::io::ErrorKind::StorageFull).into(),
        // What SQLite reports for a full disk.
        || Error::StorageFull,
    ];
    for error in errors {
        let t = TempDir::new().unwrap();
        let mut s = open(&t, small(&t));
        s.start();
        save(&mut s, &t, "old", HOUR);
        s.write_error = Some(error);
        assert_eq!(full_reports(&save(&mut s, &t, "new", 2 * HOUR)), 1);
        assert!(!s.is_full());
        assert_eq!(room(&mut s, &Keep::default()), 0);
        // One attempt a minute.
        let same_minute = pump(&mut s, 2 * HOUR + 100, 50);
        assert!(same_minute.iter().all(|r| r.bytes_read == 0));
        let next_minute = pump(&mut s, 2 * HOUR + 61_000, 20);
        assert_eq!(next_minute.iter().filter(|r| r.bytes_read > 0).count(), 1);
        assert_eq!(stored(&s, &["old", "new"]), [true, false]);
        assert_eq!(notices(&s), 1);
        assert_eq!(
            fs::read_dir(t.path().join("archive/staging"))
                .unwrap()
                .count(),
            0
        );
        s.write_error = None;
        pump(&mut s, 2 * HOUR + 122_000, 20);
        assert_eq!(stored(&s, &["old", "new"]), [true, true]);
    }
}

#[test]
fn thousands_of_saves_stay_quick() {
    use std::time::{Duration, Instant};
    const SAVES: u64 = 6000;
    const SIZE: u64 = 340_000;
    let t = TempDir::new().unwrap();
    let c = Config {
        max_archive_bytes: SAVES * SIZE,
        max_save_bytes: 20,
        ..config(&t)
    };
    let s = open(&t, c.clone());
    let blobs = t.path().join("archive/blobs");
    s.db.execute_batch("BEGIN").unwrap();
    for i in 0..SAVES {
        let hash = digest(&i.to_le_bytes());
        fs::write(blobs.join(&hash), b"x").unwrap();
        // Sixty matches of a hundred saves, a day apart.
        let at = (i / 100) * 24 * HOUR + i * 1000;
        s.db.execute(
            "INSERT INTO artifacts(hash,bytes,captured,modified) VALUES(?,?,?,?)",
            rusqlite::params![hash, SIZE as i64, at as i64, at as i64],
        )
        .unwrap();
        s.db.execute(
            "INSERT INTO uploads(hash,account,session,attempt,revision,done) VALUES(?,'account-fixture',?,'attempt-fixture',7,1)",
            rusqlite::params![hash, format!("session-{}", i / 100)],
        )
        .unwrap();
    }
    sort(&s);
    s.db.execute_batch("COMMIT").unwrap();
    drop(s);
    let timed = |name: &str, limit: u64, work: &mut dyn FnMut()| {
        let start = Instant::now();
        work();
        let took = start.elapsed();
        eprintln!("{name}: {took:?}");
        assert!(took < Duration::from_millis(limit), "{name} took {took:?}");
    };
    let mut s = open(&t, c);
    s.start();
    let now = 100 * 24 * HOUR;
    timed(
        "first scans, checking every stored file",
        20_000,
        &mut || {
            while s.scan_step(now, Budget::default()).unwrap().more_work {}
        },
    );
    timed("status", 250, &mut || {
        assert_eq!(s.status().unwrap().artifacts, 6000)
    });
    timed("a page of the list", 250, &mut || {
        assert_eq!(s.list("", 50).unwrap().len(), 50)
    });
    timed("an idle scan", 250, &mut || {
        s.scan_step(now, Budget::default()).unwrap();
    });
    let auth = ServerAssociation::from_authenticated_server(
        "account-fixture".into(),
        "session-7".into(),
        "attempt-fixture".into(),
        7,
        now + HOUR,
    )
    .unwrap();
    timed("upload snapshot of one match", 250, &mut || {
        assert_eq!(s.attempt_upload_snapshot(&auth, now).unwrap().len(), 100)
    });
    timed("unlinked saves", 250, &mut || {
        assert!(s.recent_unlinked_saves(0, now).unwrap().is_empty())
    });
    let playing = auth.clone().starting_after(0);
    timed("latest save of the match", 250, &mut || {
        assert!(s.latest_match_save(&playing).unwrap().is_some())
    });
    timed("saves of the match", 250, &mut || {
        assert_eq!(s.attempt_saves(&playing, now).unwrap().len(), 100)
    });
    timed("age retention, nothing old", 250, &mut || {
        assert_eq!(s.retain_after(0, 16, &Keep::default()).unwrap(), 0)
    });
    // The oldest match's saves go together, past the limit of sixteen.
    timed("age retention, one match", 1000, &mut || {
        assert_eq!(s.retain_after(now, 16, &Keep::default()).unwrap(), 100)
    });
    fs::write(t.path().join("saves/new.Civ6Save"), b"new").unwrap();
    drop(s);
    let mut s = open(
        &t,
        Config {
            max_archive_bytes: (SAVES - 100) * SIZE,
            max_save_bytes: 20,
            ..config(&t)
        },
    );
    s.start();
    pump(&mut s, now, 6);
    assert!(s.is_full());
    timed("making room, a twentieth of the archive", 3000, &mut || {
        let dropped = room(&mut s, &Keep::default());
        assert!((300..=400).contains(&dropped), "{dropped}");
    });
}

/// A save already copied, as the store has it before it is put into a game.
fn copied(s: &mut CaptureStore, name: &str, at: u64) {
    s.db.execute(
        "INSERT INTO artifacts(hash,bytes,captured,modified) VALUES(?,20,?,?)",
        rusqlite::params![hash(name), at as i64, at as i64],
    )
    .unwrap();
    s.unread = true;
}
fn seat(slot: u8, leader: &str) -> Player {
    Player {
        slot,
        leader: Some(leader.into()),
        human: Some(true),
        ..Default::default()
    }
}
fn facts(turn: u32, seeds: Option<u32>, leaders: [&str; 2]) -> SaveFacts {
    SaveFacts {
        turn: Some(turn),
        seeds: seeds.map(|seed| [seed, seed]),
        players: vec![seat(0, leaders[0]), seat(1, leaders[1])],
    }
}
/// Copies a save and puts it into its game.
fn add(s: &mut CaptureStore, name: &str, at: u64, facts: SaveFacts, closed: Option<u64>) -> i64 {
    copied(s, name, at);
    s.index_saves(&[(hash(name), facts)], closed).unwrap();
    s.game_of(&hash(name)).unwrap().unwrap()
}
fn listed(s: &CaptureStore) -> Vec<Game> {
    s.games(1000, None).unwrap().0
}
fn analysis(names: &[&str], seeds: Option<u32>, at: u64) -> AnalysisFacts {
    AnalysisFacts {
        hashes: names.iter().map(|name| hash(name)).collect(),
        seeds: seeds.map(|seed| [seed, seed]),
        at,
        turn: Some(90),
        players: vec![seat(0, "A"), seat(1, "B")],
        ..Default::default()
    }
}
const MINUTE: u64 = 60_000;

#[test]
fn saves_with_seeds_are_grouped_by_game_however_far_apart() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    let first = add(&mut s, "a", HOUR, facts(10, Some(1), ["A", "B"]), None);
    // A reload of an earlier turn, a day later, after Civ was closed.
    let reload = add(
        &mut s,
        "b",
        25 * HOUR,
        facts(5, Some(1), ["A", "B"]),
        Some(2 * HOUR),
    );
    assert_eq!(reload, first);
    // A remap has new seeds, and a game with the same leaders is another game.
    let remap = add(
        &mut s,
        "c",
        25 * HOUR + MINUTE,
        facts(1, Some(2), ["A", "B"]),
        None,
    );
    assert_ne!(remap, first);
    // The same fixed seeds with another leader in a seat.
    let other = add(&mut s, "d", 26 * HOUR, facts(1, Some(1), ["A", "C"]), None);
    assert_ne!(other, first);
    // The same fixed seeds and leaders can't be told apart.
    let again = add(&mut s, "e", 27 * HOUR, facts(2, Some(2), ["A", "B"]), None);
    assert_eq!(again, remap);
    let games = listed(&s);
    assert_eq!(
        games
            .iter()
            .map(|g| (g.id, g.saves, g.turn))
            .collect::<Vec<_>>(),
        [
            (remap, 2, Some(2)),
            (other, 1, Some(1)),
            (first, 2, Some(5))
        ]
    );
    assert_eq!(s.games(1, Some(first)).unwrap().0[0].id, first);
    assert_eq!(s.games(1, None).unwrap().1, 3);
    assert_eq!(s.newest_game().unwrap(), Some((remap, 27 * HOUR)));
}

#[test]
fn saves_without_seeds_are_grouped_by_time_and_civ_closing() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    let none = || facts(1, None, ["A", "B"]);
    let first = add(&mut s, "a", HOUR, none(), None);
    assert_eq!(add(&mut s, "b", HOUR + 20 * MINUTE, none(), None), first);
    let later = add(&mut s, "c", HOUR + 41 * MINUTE, none(), None);
    assert_ne!(later, first);
    let closed = Some(HOUR + 42 * MINUTE);
    let restarted = add(&mut s, "d", HOUR + 43 * MINUTE, none(), closed);
    assert_ne!(restarted, later);
    assert_eq!(
        add(&mut s, "e", HOUR + 44 * MINUTE, none(), closed),
        restarted
    );
}

#[test]
fn an_analysis_joins_its_saves_game_or_its_seeds_or_stands_alone() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    let by_hash = add(&mut s, "a", HOUR, facts(10, Some(1), ["A", "B"]), None);
    let by_seed = add(&mut s, "b", 2 * HOUR, facts(10, Some(2), ["A", "B"]), None);
    s.index_analysis("one", 1, &analysis(&["a"], Some(9), HOUR))
        .unwrap();
    s.index_analysis("two", 2, &analysis(&["gone"], Some(2), HOUR))
        .unwrap();
    s.index_analysis("own", 3, &analysis(&["elsewhere"], Some(3), 3 * HOUR))
        .unwrap();
    assert_eq!(s.game_of_analysis("one").unwrap(), Some(by_hash));
    assert_eq!(s.game_of_analysis("two").unwrap(), Some(by_seed));
    let games = listed(&s);
    assert_eq!(games.len(), 3);
    assert_eq!(
        (games[0].saves, games[0].at, games[0].turn),
        (0, 3 * HOUR, Some(90))
    );
    assert_eq!(games[0].analysis.as_ref().unwrap().0, "own");
    assert_eq!(games[0].players.len(), 2);
    assert_eq!(s.analysis_stamps().unwrap()["two"], 2);
    // Its saves arriving later join it.
    let joined = add(&mut s, "c", 4 * HOUR, facts(91, Some(3), ["A", "B"]), None);
    assert_eq!(Some(joined), s.game_of_analysis("own").unwrap());
    let changes = s.changes();
    s.drop_analysis("own").unwrap();
    s.drop_analysis("one").unwrap();
    assert!(s.changes() > changes);
    assert_eq!(listed(&s).len(), 3);
    assert!(listed(&s)
        .iter()
        .all(|g| g.analysis.is_none() || g.id == by_seed));
}

#[test]
fn links_follow_a_save_into_its_game_and_can_be_taken_back() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    copied(&mut s, "a", HOUR);
    // Linked before it is put into a game.
    s.link("match-one", &[hash("a"), hash("never-stored")], &[], 1)
        .unwrap();
    s.index_saves(&[(hash("a"), facts(1, Some(1), ["A", "B"]))], None)
        .unwrap();
    add(&mut s, "b", 2 * HOUR, facts(2, Some(1), ["A", "B"]), None);
    // A host's reload in a new lobby is another match.
    s.link("match-two", &[hash("b")], &[], 2).unwrap();
    s.link("match-two", &[hash("b")], &[], 3).unwrap();
    assert_eq!(listed(&s)[0].match_ids, ["match-two", "match-one"]);
    assert_eq!(s.matches_for(&[hash("a")], None).unwrap(), ["match-one"]);
    assert_eq!(s.matches_for(&[], Some([1, 1])).unwrap().len(), 2);
    let changes = s.changes();
    s.link("match-two", &[], &[hash("b")], 4).unwrap();
    assert!(s.changes() > changes);
    assert_eq!(listed(&s)[0].match_ids, ["match-one"]);
}

#[test]
fn one_servers_links_and_queued_uploads_are_nobody_elses() {
    let t = TempDir::new().unwrap();
    let on = |server: &str| {
        open(
            &t,
            Config {
                server: server.into(),
                auto_upload: true,
                ..config(&t)
            },
        )
    };
    let pending = |s: &CaptureStore| s.status().unwrap().pending_uploads;
    // What a build from before servers were told apart left behind.
    let mut s = on("");
    copied(&mut s, "a", HOUR);
    s.index_saves(&[(hash("a"), facts(1, Some(1), ["A", "B"]))], None)
        .unwrap();
    s.link("match-old", &[hash("a")], &[], 1).unwrap();
    s.sort_uploads(&auth(), 1, &[hash("a")], &[]).unwrap();
    drop(s);
    let replaced = ServerAssociation::from_authenticated_server(
        "account-fixture".into(),
        "session-fixture".into(),
        "attempt-next".into(),
        8,
        1_000_000,
    )
    .unwrap();
    for server in ["live", "test"] {
        let mut s = on(server);
        assert_eq!(listed(&s).len(), 1, "the saved game stays");
        assert!(listed(&s)[0].match_ids.is_empty());
        assert!(s
            .matches_for(&[hash("a")], Some([1, 1]))
            .unwrap()
            .is_empty());
        assert_eq!(s.attempt_save("attempt-fixture", 1).unwrap(), None);
        assert_eq!(pending(&s), 0);
        assert!(!listed(&s)[0].outside);
        assert!(s
            .eligible_uploads(&auth().on(server), 2, 8)
            .unwrap()
            .is_empty());
        s.release_replaced(&replaced.clone().on(server)).unwrap();
    }
    // A mark from before servers were told apart, then one of the live server's.
    let s = on("live");
    s.db.execute("UPDATE games SET outside=1", []).unwrap();
    assert!(!listed(&s)[0].outside);
    drop(s);
    on("live").mark_outside(0).unwrap();
    assert!(!listed(&on("test"))[0].outside);
    let mut s = on("live");
    assert!(listed(&s)[0].outside);
    s.link("match-live", &[hash("a")], &[], 2).unwrap();
    s.sort_uploads(&auth().on("live"), 2, &[hash("a")], &[])
        .unwrap();
    assert_eq!(listed(&s)[0].match_ids, ["match-live"]);
    assert_eq!(
        s.attempt_save("attempt-fixture", 1).unwrap(),
        Some(hash("a"))
    );
    assert_eq!(pending(&s), 1);
    drop(s);
    let mut s = on("test");
    s.release_replaced(&replaced.clone().on("test")).unwrap();
    assert!(listed(&s)[0].match_ids.is_empty());
    assert_eq!(pending(&s), 0);
    drop(s);
    assert_eq!(pending(&on("live")), 1);
    let s = on("");
    assert_eq!(pending(&s), 1, "nothing old was deleted");
    assert_eq!(listed(&s)[0].match_ids, ["match-old"]);
}

#[test]
fn a_save_first_seen_while_upload_was_on_is_not_queued_once_it_is_off() {
    for (on_when_copied, queued) in [(false, 0), (true, 1)] {
        let t = TempDir::new().unwrap();
        let config = |auto_upload| Config {
            auto_upload,
            stable_for_ms: 1_000,
            ..config(&t)
        };
        let mut s = open(&t, config(true));
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        let now = now.unwrap();
        let now = now.as_millis() as u64 + 1_000;
        let association = ServerAssociation::from_authenticated_server(
            "account-fixture".into(),
            "session-fixture".into(),
            "attempt-fixture".into(),
            7,
            now + 60_000,
        );
        s.start();
        s.associate(Some(association.unwrap().starting_after(1)));
        pump(&mut s, 10, 3);
        fs::write(t.path().join("saves/AutoSave_0001.Civ6Save"), b"seen").unwrap();
        // Remembered with the match, but not yet unchanged for long enough to copy.
        pump(&mut s, now, 3);
        assert_eq!(s.status().unwrap().artifacts, 0);
        drop(s);
        let mut s = open(&t, config(on_when_copied));
        s.start();
        pump(&mut s, now + 2_000, 8);
        assert_eq!(s.status().unwrap().artifacts, 1);
        assert_eq!(s.status().unwrap().pending_uploads, queued);
    }
}

#[test]
fn outside_is_noted_for_games_saved_since_then() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    add(&mut s, "a", HOUR, facts(1, Some(1), ["A", "B"]), None);
    add(&mut s, "b", 2 * HOUR, facts(1, Some(2), ["A", "B"]), None);
    s.mark_outside(2 * HOUR - MINUTE).unwrap();
    let outside: Vec<_> = listed(&s).iter().map(|g| g.outside).collect();
    assert_eq!(outside, [true, false]);
}

#[test]
fn indexing_goes_on_after_a_restart_and_keeps_ids() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    for i in 1..=5 {
        copied(&mut s, &format!("save-{i}"), i * HOUR);
    }
    let batch = s.unindexed(2).unwrap();
    assert_eq!(
        batch,
        [(hash("save-5"), 5 * HOUR), (hash("save-4"), 4 * HOUR)]
    );
    assert!(s.reading());
    let batch: Vec<_> = batch
        .into_iter()
        .map(|(hash, _)| (hash, SaveFacts::default()))
        .collect();
    s.index_saves(&batch, None).unwrap();
    let ids: Vec<_> = listed(&s).iter().map(|g| g.id).collect();
    assert_eq!(ids.len(), 2);
    drop(s);
    let mut s = open(&t, config(&t));
    assert_eq!(s.unindexed(10).unwrap().len(), 3);
    assert_eq!(listed(&s).iter().map(|g| g.id).collect::<Vec<_>>(), ids);
    // The same save again changes nothing.
    let changes = s.changes();
    s.index_saves(&batch, None).unwrap();
    assert_eq!(s.changes(), changes);
}

#[test]
fn a_store_from_an_older_app_is_indexed_and_still_opens_for_it() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    save(&mut s, &t, "queued", HOUR);
    save(&mut s, &t, "plain", 2 * HOUR);
    link(&s, &["queued"], "older-match", false);
    // What an older app leaves: the same tables without the index.
    s.db.execute_batch(
        "DROP TABLE game_saves; DROP TABLE games; DROP TABLE analyses; DROP TABLE links;",
    )
    .unwrap();
    drop(s);
    let mut s = open(&t, small(&t));
    let version: i64 =
        s.db.query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
    assert_eq!(version, 2);
    let saves = s.unindexed(10).unwrap();
    assert_eq!(saves.len(), 2);
    s.index_saves(&[(hash("queued"), facts(1, Some(1), ["A", "B"]))], None)
        .unwrap();
    assert_eq!(listed(&s)[0].match_ids, ["older-match"]);
    // An older app drops a save without knowing of the index.
    s.db.execute("DELETE FROM artifacts WHERE hash=?", [hash("queued")])
        .unwrap();
    drop(s);
    let s = open(&t, small(&t));
    assert!(listed(&s).is_empty());
    let left: i64 =
        s.db.query_row(
            "SELECT (SELECT COUNT(*) FROM game_saves)+(SELECT COUNT(*) FROM links)",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(left, 0);
}

#[test]
fn a_resumed_game_keeps_its_early_turns_from_both_clean_ups() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    let early = ["early-a", "early-b"];
    for (i, name) in early.iter().enumerate() {
        add(
            &mut s,
            name,
            (i as u64 + 1) * HOUR,
            facts(1, Some(1), ["A", "B"]),
            None,
        );
    }
    for (i, name) in ["other-a", "other-b"].iter().enumerate() {
        add(
            &mut s,
            name,
            (i as u64 + 4) * HOUR,
            facts(1, Some(2), ["A", "B"]),
            None,
        );
    }
    // Resumed after a long break.
    add(
        &mut s,
        "resumed",
        100 * HOUR,
        facts(2, Some(1), ["A", "B"]),
        None,
    );
    let now = 100 * HOUR + 10 * MINUTE;
    let kept = |s: &CaptureStore| stored(s, &["early-a", "early-b", "resumed"]) == [true; 3];
    assert_eq!(s.retain_after(50 * HOUR, 100, &Keep::default()).unwrap(), 2);
    assert!(kept(&s));
    for (i, name) in ["more-a", "more-b"].iter().enumerate() {
        add(
            &mut s,
            name,
            60 * HOUR + i as u64,
            facts(1, Some(3), ["A", "B"]),
            None,
        );
    }
    // Seven stored saves of twenty bytes leave no room for another.
    for i in 0..5 {
        add(
            &mut s,
            &format!("fill-{i}"),
            70 * HOUR + i,
            facts(1, Some(4), ["A", "B"]),
            None,
        );
    }
    save(&mut s, &t, "new", now);
    assert!(s.is_full());
    assert!(room(&mut s, &Keep::default()) > 0);
    assert!(kept(&s));
}

#[test]
fn a_game_goes_whole_and_takes_its_analyses_with_it() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    let first = add(&mut s, "a", HOUR, facts(1, Some(1), ["A", "B"]), None);
    add(&mut s, "b", 3 * HOUR, facts(2, Some(1), ["A", "B"]), None);
    add(&mut s, "c", 2 * HOUR, facts(1, Some(2), ["A", "B"]), None);
    s.index_analysis("review", 1, &analysis(&["a", "b"], Some(1), 3 * HOUR))
        .unwrap();
    // A game that was begun is finished, though that goes past the limit.
    let drop_one = |s: &mut CaptureStore| s.retain_after(4 * HOUR, 1, &Keep::default()).unwrap();
    assert_eq!(drop_one(&mut s), 1);
    assert_eq!(stored(&s, &["a", "b", "c"]), [true, true, false]);
    assert_eq!(listed(&s).len(), 1);
    assert_eq!(drop_one(&mut s), 2);
    assert!(listed(&s).is_empty());
    assert!(s.game_analyses(first).unwrap().is_empty());
    assert_eq!(
        s.matches_for(&[hash("a")], None).unwrap(),
        Vec::<String>::new()
    );
}

#[test]
fn one_save_that_is_needed_keeps_its_whole_game() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    for (i, name) in ["a", "b", "c"].iter().enumerate() {
        add(
            &mut s,
            name,
            (i as u64 + 1) * HOUR,
            facts(1, Some(1), ["A", "B"]),
            None,
        );
    }
    add(
        &mut s,
        "other",
        4 * HOUR,
        facts(1, Some(2), ["A", "B"]),
        None,
    );
    let keep = Keep {
        hashes: [hash("c")].into(),
        ..Default::default()
    };
    // A game saved a minute ago goes like any other when nothing needs it.
    assert_eq!(age(&mut s, LATER, &keep), 1);
    assert_eq!(
        stored(&s, &["a", "b", "c", "other"]),
        [true, true, true, false]
    );
}

#[test]
fn deleting_a_game_removes_its_saves_analyses_and_links_only() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    save(&mut s, &t, "a", HOUR);
    save(&mut s, &t, "b", 2 * HOUR);
    s.index_saves(&[(hash("a"), facts(1, Some(1), ["A", "B"]))], None)
        .unwrap();
    s.index_saves(&[(hash("b"), facts(1, Some(2), ["A", "B"]))], None)
        .unwrap();
    let game = s.game_of(&hash("a")).unwrap().unwrap();
    s.link("match-one", &[hash("a")], &[], 1).unwrap();
    s.index_analysis("review", 1, &analysis(&["a"], Some(1), HOUR))
        .unwrap();
    assert_eq!(s.game_analyses(game).unwrap(), ["review"]);
    assert_eq!(s.game_saves(game).unwrap().len(), 1);
    s.delete_game(game).unwrap();
    assert!(s.game(game).unwrap().is_none());
    assert_eq!(stored(&s, &["a", "b"]), [false, true]);
    assert_eq!(listed(&s).len(), 1);
    assert!(s.analysis_stamps().unwrap().is_empty());
    assert_eq!(
        fs::read_dir(t.path().join("archive/blobs"))
            .unwrap()
            .count(),
        1
    );
}

/// Cost of the index with a few thousand saves: cargo test -- --ignored --nocapture index_cost
#[test]
#[ignore = "timing"]
fn index_cost() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.db.execute_batch("BEGIN").unwrap();
    for i in 0..6000 {
        copied(&mut s, &format!("save-{i}"), i * MINUTE);
    }
    s.db.execute_batch("COMMIT").unwrap();
    let leaders = ["A", "B", "C", "D", "E", "F", "G", "H"];
    let mut slowest = std::time::Duration::ZERO;
    let started = std::time::Instant::now();
    loop {
        let step = std::time::Instant::now();
        let saves = s.unindexed(8).unwrap();
        if saves.is_empty() {
            break;
        }
        let batch: Vec<_> = saves
            .into_iter()
            .map(|(hash, at)| {
                let mut facts = facts(1, Some((at / MINUTE / 100) as u32), ["A", "B"]);
                facts.players = (0..8).map(|i| seat(i, leaders[i as usize])).collect();
                (hash, facts)
            })
            .collect();
        s.index_saves(&batch, None).unwrap();
        slowest = slowest.max(step.elapsed());
    }
    eprintln!(
        "indexed 6000 saves in {:?}, slowest batch of 8 {slowest:?}",
        started.elapsed()
    );
    copied(&mut s, "one-more", 7000 * MINUTE);
    let step = std::time::Instant::now();
    let saves = s.unindexed(1).unwrap();
    s.index_saves(&[(saves[0].0.clone(), facts(1, Some(1), ["A", "B"]))], None)
        .unwrap();
    eprintln!("one new save: {:?}", step.elapsed());
    for limit in [20, 1000] {
        let step = std::time::Instant::now();
        let (games, total) = s.games(limit, None).unwrap();
        eprintln!(
            "list {} of {total} games: {:?}",
            games.len(),
            step.elapsed()
        );
    }
}

/// A file laid out as Civ lays out a save: plain bytes around chunked zlib streams.
fn civ_save(turn: u32) -> Vec<u8> {
    let mut state = 7u32;
    let mut data: Vec<u8> = (0..300_000)
        .map(|_| {
            state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (state >> 24) as u8 & 15
        })
        .collect();
    data[1000..1004].copy_from_slice(&turn.to_le_bytes());
    let mut save = b"CIV6 header".to_vec();
    for part in [&data[..], &data[..5000]] {
        for chunk in crate::pack::zlib(part, true).unwrap().chunks(64 * 1024) {
            save.extend((chunk.len() as u32).to_le_bytes());
            save.extend_from_slice(chunk);
        }
        save.extend_from_slice(b"between the streams");
    }
    save
}
/// Copies saves of one game into the archive and returns their hashes, oldest first.
fn civ_game(s: &mut CaptureStore, t: &TempDir, seed: u32, turns: u32, at: u64) -> Vec<String> {
    (1..=turns)
        .map(|turn| {
            let bytes = civ_save(seed * 1000 + turn);
            let name = format!("{seed}-{turn}.Civ6Save");
            fs::write(t.path().join("saves").join(name), &bytes).unwrap();
            pump(s, at + u64::from(turn) * MINUTE, 40);
            let hash = digest(&bytes);
            s.index_saves(&[(hash.clone(), facts(turn, Some(seed), ["A", "B"]))], None)
                .unwrap();
            assert!(s.unindexed(1).unwrap().is_empty());
            hash
        })
        .collect()
}
fn pack_all(s: &mut CaptureStore) -> usize {
    assert!(s.unindexed(1).unwrap().is_empty());
    let mut jobs = 0;
    while let Some(job) = s.pack_job(&Keep::default()).unwrap() {
        s.packed(job.run(&Default::default()).unwrap()).unwrap();
        jobs += 1;
        assert!(jobs < 20);
    }
    jobs
}
fn files(folder: std::path::PathBuf) -> usize {
    fs::read_dir(folder).map_or(0, |entries| entries.count())
}
fn read_back(s: &CaptureStore, hash: &str) -> Vec<u8> {
    let lease = s.open_export(hash).unwrap();
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut lease.file().unwrap(), &mut bytes).unwrap();
    bytes
}

#[test]
fn the_compressor_gives_the_bytes_it_always_gave() {
    assert!(crate::pack::compressor_unchanged());
}

#[test]
fn a_packed_game_reads_back_byte_for_byte_and_goes_whole() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let mut s = open(&t, c.clone());
    s.start();
    let hashes = civ_game(&mut s, &t, 1, 12, HOUR);
    let plain = s.status().unwrap().archive_bytes;
    let held = s.open_export(&hashes[0]).unwrap();
    // A save in use keeps its game from being packed.
    assert!(s.pack_job(&Keep::default()).unwrap().is_none());
    drop(held);
    assert_eq!(pack_all(&mut s), 2);
    assert_eq!(files(t.path().join("archive/blobs")), 0);
    assert_eq!(files(t.path().join("archive/packs")), 2);
    assert!(s.status().unwrap().archive_bytes < plain / 2);
    assert!(s.list("", 100).unwrap().iter().all(|save| save.available));
    for (turn, hash) in (1..).zip(&hashes) {
        assert_eq!(read_back(&s, hash), civ_save(1000 + turn));
    }
    // The files Civ still has are not stored a second time.
    drop(s);
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 200 * HOUR, 60);
    assert_eq!(files(t.path().join("archive/blobs")), 0);
    assert_eq!(s.status().unwrap().artifacts, 12);
    assert_eq!(read_back(&s, &hashes[11]), civ_save(1012));
    assert_eq!(s.retain_after(LATER, 100, &Keep::default()).unwrap(), 12);
    assert_eq!(files(t.path().join("archive/packs")), 0);
    assert_eq!(s.status().unwrap().archive_bytes, 0);
}

#[test]
fn a_stop_at_any_point_of_packing_loses_nothing() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let mut s = open(&t, c.clone());
    s.start();
    let hashes = civ_game(&mut s, &t, 1, 3, HOUR);
    let blob = t.path().join("archive/blobs").join(&hashes[2]);
    // Stopped while writing, and after writing but before the store took it over.
    fs::write(t.path().join("archive/staging/civup-pack-x.part"), b"half").unwrap();
    let job = s.pack_job(&Keep::default()).unwrap().unwrap();
    job.run(&Default::default()).unwrap();
    drop(s);
    let mut s = open(&t, c.clone());
    assert_eq!(files(t.path().join("archive/staging")), 0);
    // A pack the store never took over is left alone.
    assert_eq!(files(t.path().join("archive/packs")), 1);
    assert_eq!(read_back(&s, &hashes[2]), civ_save(1003));
    // Stopped after the store took it over, before the copies were removed.
    let copy = fs::read(&blob).unwrap();
    assert_eq!(pack_all(&mut s), 1);
    fs::write(&blob, copy).unwrap();
    let path = format!("blobs/{}", hashes[2]);
    s.db.execute("INSERT INTO doomed VALUES(?)", [path])
        .unwrap();
    drop(s);
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 200 * HOUR, 20);
    assert!(!blob.exists());
    for (turn, hash) in (1..).zip(&hashes) {
        assert_eq!(read_back(&s, hash), civ_save(1000 + turn));
    }
}

#[test]
fn a_damaged_pack_is_never_read_as_the_save() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    let hashes = civ_game(&mut s, &t, 1, 2, HOUR);
    pack_all(&mut s);
    let pack = fs::read_dir(t.path().join("archive/packs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let mut bytes = fs::read(&pack).unwrap();
    let frame = |at: usize| 4 + u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
    let last = frame(0) + frame(frame(0)) - 20;
    bytes[last] ^= 1;
    fs::write(&pack, bytes).unwrap();
    assert_eq!(read_back(&s, &hashes[0]), civ_save(1001));
    assert!(matches!(
        s.open_export(&hashes[1]).unwrap().file(),
        Err(Error::ExportSourceChanged)
    ));
}

#[test]
fn logs_compress_and_come_back_whole() {
    let t = TempDir::new().unwrap();
    let folder = t.path().join("logs");
    fs::create_dir_all(&folder).unwrap();
    let log = folder.join("1-Lua.log");
    let text = b"a line of the log\n".repeat(1000);
    crate::extend_log(&log, b"", &text).unwrap();
    crate::compress_logs(&folder).unwrap();
    assert!(!log.exists() && !crate::has_plain_logs(&folder));
    let mut read = Vec::new();
    std::io::Read::read_to_end(&mut crate::open_log(&log).unwrap(), &mut read).unwrap();
    assert_eq!(read, text);
    assert_eq!(files(folder), 1);
}

#[path = "safety_tests.rs"]
mod safety;

#[test]
fn practice_is_one_human_in_every_save_and_no_match() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    let seats = |humans: &[Option<bool>]| SaveFacts {
        players: (0..)
            .zip(humans)
            .map(|(slot, human)| Player {
                slot,
                human: *human,
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    };
    let (me, computer) = (Some(true), Some(false));
    let alone = seats(&[me, computer]);
    let cases = [
        ("alone", vec![alone.clone(), alone.clone()], true),
        (
            "left",
            vec![seats(&[me, me]), seats(&[me, computer])],
            false,
        ),
        (
            "unreadable",
            vec![alone.clone(), SaveFacts::default()],
            false,
        ),
        ("unknown seat", vec![seats(&[me, None])], false),
        (
            "nobody in one",
            vec![alone.clone(), seats(&[computer, computer])],
            false,
        ),
        ("linked", vec![alone.clone()], false),
    ];
    for (name, saves, practice) in cases {
        let hashes: Vec<_> = (0..saves.len())
            .map(|turn| {
                let bytes = format!("{name} {turn}");
                copied(&mut s, &bytes, HOUR + turn as u64);
                hash(&bytes)
            })
            .collect();
        let facts: Vec<_> = hashes.iter().cloned().zip(saves).collect();
        let game = s.import_game(name, HOUR, &facts).unwrap();
        if name == "linked" {
            s.link("match", &hashes, &[], HOUR).unwrap();
        }
        assert_eq!(s.game(game).unwrap().unwrap().practice, practice, "{name}");
        // An index made before seats were counted says nothing until they are.
        s.db.execute("UPDATE game_saves SET humans=NULL", [])
            .unwrap();
        assert!(!s.game(game).unwrap().unwrap().practice, "{name}");
        assert_eq!(s.uncounted(100).unwrap().len(), facts.len(), "{name}");
        s.count_humans(&facts).unwrap();
        assert_eq!(s.game(game).unwrap().unwrap().practice, practice, "{name}");
        s.db.execute("DELETE FROM game_saves", []).unwrap();
    }
}
