//! One test for each way the games could be lost.
use super::*;

fn blobs(t: &TempDir) -> std::path::PathBuf {
    t.path().join("archive/blobs")
}
fn only_pack(t: &TempDir) -> std::path::PathBuf {
    let mut packs = fs::read_dir(t.path().join("archive/packs")).unwrap();
    packs.next().unwrap().unwrap().path()
}
fn flip(path: &std::path::Path, from_end: usize) {
    let mut bytes = fs::read(path).unwrap();
    let at = bytes.len() - from_end;
    bytes[at] ^= 1;
    fs::write(path, bytes).unwrap();
}
/// Flips a bit near the end of a pack's `frame`th save, counted from 0.
fn damage(pack: &std::path::Path, frame: usize) {
    let mut bytes = fs::read(pack).unwrap();
    let mut end = 0;
    for _ in 0..=frame {
        end += 4 + u32::from_le_bytes(bytes[end..end + 4].try_into().unwrap()) as usize;
    }
    bytes[end - 20] ^= 1;
    fs::write(pack, bytes).unwrap();
}
fn read(s: &CaptureStore, hash: &str) -> Option<Vec<u8>> {
    let lease = s.open_export(hash).ok()?;
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut lease.file().ok()?, &mut bytes).ok()?;
    Some(bytes)
}

#[test]
fn a_lost_index_costs_no_files_and_the_packed_games_come_back() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let mut s = open(&t, c.clone());
    s.start();
    let hashes = civ_game(&mut s, &t, 1, 3, HOUR);
    pack_all(&mut s);
    let game = s.game_of(&hashes[0]).unwrap().unwrap();
    drop(s);
    fs::remove_file(t.path().join("archive/capture.sqlite3")).unwrap();
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 200 * HOUR, 40);
    assert_eq!(files(t.path().join("archive/packs")), 1);
    for (turn, hash) in (1..).zip(&hashes) {
        assert_eq!(read(&s, hash).unwrap(), civ_save(1000 + turn));
        assert_eq!(s.game_of(hash).unwrap(), Some(game));
    }
}

#[test]
fn files_civup_does_not_know_are_left_alone() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    drop(open(&t, c.clone()));
    let theirs = [
        t.path().join("archive/staging/theirs.part"),
        blobs(&t).join("a".repeat(64)),
        t.path().join("archive/packs").join("b".repeat(32)),
    ];
    for path in &theirs {
        fs::write(path, b"not ours to judge").unwrap();
    }
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, HOUR, 20);
    assert_eq!(
        theirs.iter().map(|p| p.exists()).collect::<Vec<_>>(),
        [true; 3]
    );
}

/// Every file of a folder and what it holds.
fn contents(folder: &std::path::Path) -> Vec<(std::path::PathBuf, Vec<u8>)> {
    let mut found = Vec::new();
    let mut folders = vec![folder.to_owned()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
            } else if path.file_name().is_some_and(|name| name != "capture.lock") {
                found.push((path.clone(), fs::read(path).unwrap()));
            }
        }
    }
    found.sort();
    found
}

#[test]
fn a_copy_holds_every_game_and_leaves_the_old_folder_as_it_was() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let mut s = open(&t, c.clone());
    s.start();
    let packed = civ_game(&mut s, &t, 1, 3, HOUR);
    pack_all(&mut s);
    let loose = civ_game(&mut s, &t, 2, 1, 50 * HOUR);
    let (from, to) = (t.path().join("archive"), t.path().join("elsewhere"));
    fs::create_dir(&to).unwrap();
    let before = contents(&from);
    s.copy_to(&to, &|| false).unwrap();
    assert!(
        CaptureStore::open(from.clone(), c.clone()).is_err(),
        "still held"
    );
    assert_eq!(contents(&from), before);
    drop(s);
    let s = CaptureStore::open(to, c).unwrap();
    for (turn, hash) in (1..).zip(&packed) {
        assert_eq!(read(&s, hash).unwrap(), civ_save(1000 + turn));
    }
    assert_eq!(read(&s, &loose[0]).unwrap(), civ_save(2001));
}

#[test]
fn a_copy_that_stops_takes_back_only_what_it_made() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    civ_game(&mut s, &t, 1, 3, HOUR);
    let to = t.path().join("elsewhere");
    fs::create_dir_all(to.join("logs")).unwrap();
    fs::write(to.join("logs/theirs.txt"), b"theirs").unwrap();
    // Stopped after each number of steps in turn, up to the last.
    for after in 0.. {
        let steps = std::cell::Cell::new(0);
        let stop = || {
            steps.set(steps.get() + 1);
            steps.get() > after
        };
        match s.copy_to(&to, &stop) {
            Ok(_) => break,
            Err(e) => assert!(matches!(e, Error::ExportCancelled), "{e}"),
        }
        assert_eq!(
            contents(&to),
            [(to.join("logs/theirs.txt"), b"theirs".to_vec())]
        );
    }
}

#[test]
fn what_a_cut_short_copy_left_is_cleared_and_nothing_else() {
    let t = TempDir::new().unwrap();
    let (from, to) = (t.path().join("from"), t.path().join("to"));
    for folder in [&from, &to] {
        fs::create_dir_all(folder.join("blobs")).unwrap();
    }
    for (path, bytes) in [
        (from.join("blobs/whole"), "save"),
        (to.join("blobs/whole"), "save"),
        (from.join("blobs/short"), "save"),
        (to.join("blobs/short"), "sa"),
        (to.join("blobs/half.civup-copy"), "sa"),
        (to.join("theirs"), "theirs"),
    ] {
        fs::write(path, bytes).unwrap();
    }
    crate::clear_copy(&from, &to);
    let left = contents(&to).into_iter().map(|(path, _)| path);
    assert_eq!(
        left.collect::<Vec<_>>(),
        [to.join("blobs/short"), to.join("theirs")]
    );
    assert!(from.join("blobs/whole").is_file());
}

#[test]
fn a_pack_cut_short_after_its_check_keeps_the_originals() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    let hashes = civ_game(&mut s, &t, 1, 3, HOUR);
    let job = s.pack_job(&Keep::default()).unwrap().unwrap();
    let done = job.run(&Default::default()).unwrap();
    let pack = only_pack(&t);
    let bytes = fs::read(&pack).unwrap();
    fs::write(&pack, &bytes[..bytes.len() / 2]).unwrap();
    s.packed(done).unwrap();
    assert_eq!(files(blobs(&t)), 3);
    for (turn, hash) in (1..).zip(&hashes) {
        assert_eq!(read(&s, hash).unwrap(), civ_save(1000 + turn));
    }
}

#[test]
fn a_good_duplicate_outlives_a_damaged_pack() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let mut s = open(&t, c.clone());
    s.start();
    let hashes = civ_game(&mut s, &t, 1, 2, HOUR);
    pack_all(&mut s);
    fs::write(blobs(&t).join(&hashes[1]), civ_save(1002)).unwrap();
    damage(&only_pack(&t), 1);
    drop(s);
    let mut s = open(&t, c);
    s.start();
    pump(&mut s, 200 * HOUR, 20);
    pack_all(&mut s);
    assert_eq!(read(&s, &hashes[1]), Some(civ_save(1002)));
}

#[test]
fn a_save_not_yet_in_its_game_keeps_that_game_from_going_in_parts() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    copied(&mut s, "early", HOUR);
    add(
        &mut s,
        "late",
        90 * HOUR,
        facts(2, Some(1), ["A", "B"]),
        None,
    );
    assert_eq!(s.retain_after(50 * HOUR, 100, &Keep::default()).unwrap(), 0);
}

#[test]
fn the_size_limit_waits_until_what_it_counts_is_packed() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    civ_game(&mut s, &t, 1, 3, HOUR);
    s.set_limit(s.status().unwrap().archive_bytes + 100);
    fs::write(t.path().join("saves/new.Civ6Save"), civ_save(9)).unwrap();
    pump(&mut s, 50 * HOUR, 40);
    assert!(s.is_full());
    assert_eq!(s.make_room(&Keep::default()).unwrap(), 0);
}

#[test]
fn a_loose_save_is_checked_on_every_read() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    let hashes = civ_game(&mut s, &t, 1, 1, HOUR);
    flip(&blobs(&t).join(&hashes[0]), 40);
    assert_eq!(read(&s, &hashes[0]), None);
}

fn noise(seed: u32) -> Vec<u8> {
    let mut state = seed;
    (0..40_000)
        .map(|i| {
            state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            if i % 80 == 79 {
                b'\n'
            } else {
                b' ' + (state >> 24) as u8 % 90
            }
        })
        .collect()
}
fn read_log(path: &std::path::Path) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut crate::open_log(path).ok()?, &mut bytes).ok()?;
    Some(bytes)
}

#[test]
fn a_flipped_bit_in_a_compressed_log_is_an_error() {
    let t = TempDir::new().unwrap();
    let log = t.path().join("Lua.log");
    let text = noise(3);
    for from_end in [200, 2000, 10_000] {
        crate::extend_log(&log, b"", &text).unwrap();
        crate::compress_logs(t.path()).unwrap();
        let packed = t.path().join("Lua.log.zst");
        flip(&packed, from_end);
        let read = read_log(&log);
        assert!(read.is_none(), "{from_end}: read something");
        assert!(packed.is_file());
        fs::remove_file(packed).unwrap();
    }
}

#[test]
fn a_partial_plain_log_never_wins_over_the_whole_compressed_one() {
    let t = TempDir::new().unwrap();
    let log = t.path().join("Lua.log");
    let text = noise(5);
    crate::extend_log(&log, b"", &text).unwrap();
    crate::compress_logs(t.path()).unwrap();
    fs::write(&log, &text[..100]).unwrap();
    assert_eq!(read_log(&log), Some(text.clone()));
    crate::compress_logs(t.path()).unwrap();
    assert_eq!(read_log(&log), Some(text));
}

#[test]
fn nothing_is_packed_with_another_compressor() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    civ_game(&mut s, &t, 1, 1, HOUR);
    s.other_compressor = true;
    assert!(s.pack_job(&Keep::default()).unwrap().is_none());
}

#[test]
fn an_imported_zip_is_one_game_wherever_its_saves_were() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    let saves: Vec<_> = ["first", "second", "third"]
        .iter()
        .map(|text| {
            let hash = s.import_save(text.as_bytes(), HOUR).unwrap();
            (hash, SaveFacts::default())
        })
        .collect();
    let apart = s.import_game("Apart", HOUR, &saves[..1]).unwrap();
    let whole = s.import_game("Whole", 2 * HOUR, &saves[1..]).unwrap();
    assert_ne!(apart, whole);
    // What belongs to a game goes where its saves go.
    let logs = |game: i64| t.path().join(format!("archive/logs/{game}/Apart/Lua.log"));
    fs::create_dir_all(logs(apart).parent().unwrap()).unwrap();
    crate::extend_log(&logs(apart), b"", b"a line").unwrap();
    let facts = AnalysisFacts {
        hashes: vec![saves[0].0.clone()],
        ..Default::default()
    };
    s.index_analysis("analysis", 1, &facts).unwrap();
    let game = s.import_game("Zip", 3 * HOUR, &saves).unwrap();
    for (hash, _) in &saves {
        assert_eq!(s.game_of(hash).unwrap(), Some(game));
    }
    assert_eq!(game, whole);
    assert_eq!(read_log(&logs(game)), Some(b"a line".to_vec()));
    assert!(!t.path().join(format!("archive/logs/{apart}")).exists());
    assert_eq!(s.game_of_analysis("analysis").unwrap(), Some(game));
    let names =
        "SELECT group_concat(name) FROM (SELECT name FROM game_names WHERE game=? ORDER BY name)";
    let names: String = s.db.query_row(names, [game], |r| r.get(0)).unwrap();
    assert_eq!(names, "Apart,Whole,Zip");
}

#[test]
fn two_parts_of_one_game_join_and_other_games_with_its_seeds_do_not() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    let mut part = |name: &str, turn: u32, leaders: [&str; 2]| {
        let hash = s.import_save(name.as_bytes(), HOUR).unwrap();
        let save = (hash, facts(turn, Some(5), leaders));
        s.import_game(name, HOUR, &[save]).unwrap()
    };
    let first = part("first", 1, ["A", "B"]);
    assert_eq!(part("second", 40, ["A", "B"]), first);
    assert_ne!(part("another draft", 1, ["A", "C"]), first);
}

#[test]
fn a_damaged_game_is_never_removed_to_make_room() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    for (hour, name) in (1..).zip(["old", "next", "third", "fourth", "fifth"]) {
        save(&mut s, &t, name, hour * HOUR);
    }
    sort(&s);
    let old = s.game_of(&hash("old")).unwrap().unwrap();
    s.mark_damaged(old).unwrap();
    save(&mut s, &t, "new", 6 * HOUR);
    assert_eq!(room(&mut s, &Keep::default()), 1);
    assert_eq!(stored(&s, &["old", "next"]), [true, false]);
    // The days a player chose still apply to it.
    age(&mut s, 100 * HOUR, &Keep::default());
    assert_eq!(stored(&s, &["old"]), [false]);
}

#[test]
fn a_damaged_plain_log_is_not_replaced_by_an_older_compressed_one() {
    let t = TempDir::new().unwrap();
    let log = t.path().join("Lua.log");
    crate::extend_log(&log, b"", b"turn 1\n").unwrap();
    crate::compress_logs(t.path()).unwrap();
    crate::extend_log(&log, b"turn 1\n", b"turn 2\n").unwrap();
    flip(&log, 3);
    assert!(read_log(&log).is_none());
    assert!(log.is_file() && t.path().join("Lua.log.zst").is_file());
}

#[test]
fn a_game_takes_only_the_logs_civup_wrote_with_it() {
    let t = TempDir::new().unwrap();
    let logs = t.path().join("1");
    fs::create_dir_all(logs.join("zip")).unwrap();
    crate::extend_log(&logs.join("Lua.log"), b"", b"plain").unwrap();
    crate::write_log(&logs.join("zip/Lua.log"), b"packed").unwrap();
    fs::write(logs.join("state.json"), "{}").unwrap();
    fs::write(logs.join("notes.txt"), "mine").unwrap();
    // One CivUp set aside when another took its name.
    fs::write(logs.join("zip/Lua.log.zst.damaged1"), "set aside").unwrap();
    fs::write(
        logs.join("other.zst"),
        "not from CivUp, but longer than a hash",
    )
    .unwrap();
    crate::files::remove_logs(&logs).unwrap();
    let mut left: Vec<_> = fs::read_dir(&logs)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    left.sort();
    assert_eq!(left, ["notes.txt", "other.zst"]);
}

#[test]
fn a_pack_whose_rows_are_lost_stays_when_another_game_goes() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    civ_game(&mut s, &t, 1, 2, HOUR);
    pack_all(&mut s);
    let pack = only_pack(&t);
    s.db.execute("DELETE FROM packed", []).unwrap();
    let other = civ_game(&mut s, &t, 2, 1, 2 * HOUR);
    s.delete_game(s.game_of(&other[0]).unwrap().unwrap())
        .unwrap();
    assert!(pack.is_file());
}

#[test]
fn a_game_of_logs_stays_until_its_last_name_is_old() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    s.db.execute_batch(
        "INSERT INTO games(id,seeds) VALUES(1,'logs');
         INSERT INTO game_names(game,name,at) VALUES(1,'first',10),(1,'last',1000000000);",
    )
    .unwrap();
    s.retain_after(500, 100, &Keep::default()).unwrap();
    let names: i64 =
        s.db.query_row("SELECT COUNT(*) FROM game_names", [], |r| r.get(0))
            .unwrap();
    assert_eq!(names, 2);
}

#[test]
fn saves_that_have_gone_missing_do_not_stop_the_rest_being_packed() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    let hashes = civ_game(&mut s, &t, 1, 11, HOUR);
    for hash in &hashes[..10] {
        fs::remove_file(blobs(&t).join(hash)).unwrap();
    }
    pack_all(&mut s);
    assert_eq!(files(t.path().join("archive/packs")), 1);
}

#[test]
fn preview_counts_whole_games_without_removing_them() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    for (hour, name) in (1..).zip(["early", "later", "last", "four", "five"]) {
        save(&mut s, &t, name, hour * HOUR);
    }
    sort(&s);
    let keep = Keep::default();
    let held = s.hold_game(s.game_of(&hash("early")).unwrap().unwrap());
    assert_eq!(s.preview(Some(3 * HOUR), None, &keep).unwrap(), (1, 20));
    assert_eq!(s.preview(None, Some(80), &keep).unwrap(), (2, 40));
    assert_eq!(s.preview(Some(3 * HOUR), Some(80), &keep).unwrap(), (1, 20));
    assert_eq!(s.status().unwrap().artifacts, 5);
    drop(held);
    assert_eq!(s.preview(Some(3 * HOUR), None, &keep).unwrap(), (2, 40));
    assert_eq!(s.retain_after(3 * HOUR, 100, &keep).unwrap(), 2);
    assert_eq!(s.status().unwrap().archive_bytes, 60);
}

#[test]
fn old_copy_requires_every_save_and_log_before_the_first_removal() {
    let t = TempDir::new().unwrap();
    let c = config(&t);
    let mut store = open(&t, c.clone());
    store.start();
    let hashes = civ_game(&mut store, &t, 1, 2, HOUR);
    let old = t.path().join("archive");
    let new = t.path().join("new");
    fs::create_dir(&new).unwrap();
    let log = old.join("logs/1/Lua.log");
    fs::create_dir_all(log.parent().unwrap()).unwrap();
    crate::extend_log(&log, b"", b"a line").unwrap();
    store.copy_to(&new, &|| false).unwrap();
    drop(store);
    fs::write(old.join("storage-copy.json"), "settings").unwrap();
    fs::write(old.join("logs/1/notes.txt"), "mine").unwrap();
    fs::write(old.join("packs/other"), "mine").unwrap();
    let before = contents(&old);
    let mut current = CaptureStore::open(new.clone(), c).unwrap();
    current.unindexed(1).unwrap();
    let remove = |s: &CaptureStore| s.delete_old_copy(&old, || false);
    let held = current.open_export(&hashes[0]).unwrap();
    assert!(matches!(remove(&current), Err(Error::InUse)));
    drop(held);
    let save = new.join("blobs").join(&hashes[1]);
    flip(&save, 20);
    assert!(remove(&current).is_err());
    assert_eq!(contents(&old), before);
    flip(&save, 20);
    pack_all(&mut current);
    let packed = new.join("logs/1/Lua.log.zst");
    flip(&packed, 10);
    assert!(remove(&current).is_err());
    assert_eq!(contents(&old), before);
    flip(&packed, 10);
    assert!(current.delete_old_copy(&old, || true).is_err());
    assert_eq!(contents(&old), before);
    remove(&current).unwrap();
    assert_eq!(contents(&old).len(), 3);
    assert!(
        old.join("logs/1/notes.txt").exists()
            && old.join("packs/other").exists()
            && old.join("storage-copy.json").exists()
    );
    assert_eq!(read(&current, &hashes[1]).unwrap(), civ_save(1002));
}

#[test]
fn sorting_never_previews_zero_games() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    assert_eq!(
        s.preview(Some(HOUR), Some(80), &Keep::default()).unwrap(),
        (0, 0)
    );
    save(&mut s, &t, "first", HOUR);
    assert!(matches!(
        s.preview(Some(2 * HOUR), None, &Keep::default()),
        Err(Error::ArchiveNotReady)
    ));
}

#[test]
fn size_preview_waits_for_the_first_packing_pass() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, small(&t));
    s.start();
    save(&mut s, &t, "first", HOUR);
    sort(&s);
    s.db.execute("DELETE FROM metrics WHERE key='settled'", [])
        .unwrap();
    assert!(matches!(
        s.preview(None, Some(10), &Keep::default()),
        Err(Error::ArchiveNotReady)
    ));
}

fn moved_store(t: &TempDir, packed: bool) -> (CaptureStore, std::path::PathBuf, i64) {
    let c = config(t);
    let mut store = open(t, c.clone());
    store.start();
    let hash = civ_game(&mut store, t, 11, 2, HOUR).remove(0);
    let game = store.game_of(&hash).unwrap().unwrap();
    let old = t.path().join("archive");
    let log = old.join(format!("logs/{game}/Lua.log"));
    fs::create_dir_all(log.parent().unwrap()).unwrap();
    crate::extend_log(&log, b"", b"first").unwrap();
    if packed {
        pack_all(&mut store);
    }
    let new = t.path().join("current");
    fs::create_dir(&new).unwrap();
    store.copy_to(&new, &|| false).unwrap();
    drop(store);
    let mut current = CaptureStore::open(new, c).unwrap();
    current.unindexed(1).unwrap();
    (current, old, game)
}

#[test]
fn old_copy_accepts_a_game_removed_by_retention() {
    let t = TempDir::new().unwrap();
    let (mut current, old, _) = moved_store(&t, true);
    assert_eq!(
        current
            .retain_after(i64::MAX as u64, 100, &Keep::default())
            .unwrap(),
        2
    );
    current.delete_old_copy(&old, || false).unwrap();
    assert!(!old.join("capture.sqlite3").exists());
}

#[test]
fn old_copy_accepts_a_game_the_player_deleted() {
    let t = TempDir::new().unwrap();
    let (mut current, old, game) = moved_store(&t, false);
    crate::extend_log(
        &current.root.join(format!("logs/{game}/Lua.log")),
        b"first",
        b" more",
    )
    .unwrap();
    current.delete_game(game).unwrap();
    current.delete_old_copy(&old, || false).unwrap();
    assert!(!old.join("capture.sqlite3").exists());
}

#[test]
fn old_copy_keeps_an_unexplained_missing_game() {
    let t = TempDir::new().unwrap();
    let (current, old, _) = moved_store(&t, false);
    current.db.execute("DELETE FROM artifacts", []).unwrap();
    let before = contents(&old);
    assert!(current.delete_old_copy(&old, || false).is_err());
    assert_eq!(contents(&old), before);
}

#[test]
fn old_copy_accepts_a_verified_log_prefix() {
    let t = TempDir::new().unwrap();
    let (current, old, game) = moved_store(&t, false);
    let log = current.root.join(format!("logs/{game}/Lua.log"));
    crate::extend_log(&log, b"first", b" second").unwrap();
    current.delete_old_copy(&old, || false).unwrap();
    assert_eq!(crate::read_log(&log).unwrap(), b"first second");
}

#[test]
fn old_copy_resumes_only_in_the_checked_folder_after_a_pack_is_gone() {
    let t = TempDir::new().unwrap();
    let (current, old, _) = moved_store(&t, true);
    let pack = only_pack(&t);
    assert!(matches!(
        current.delete_old_copy(&old, || !pack.exists()),
        Err(Error::ExportCancelled)
    ));
    assert!(!pack.exists() && old.join("capture.sqlite3").exists());
    drop(current);
    let mut current = CaptureStore::open(t.path().join("current"), config(&t)).unwrap();
    current.unindexed(1).unwrap();
    let other = t.path().join("other");
    fs::rename(&old, &other).unwrap();
    assert!(current.delete_old_copy(&other, || false).is_err());
    fs::rename(&other, &old).unwrap();
    fs::write(old.join("notes.txt"), "keep").unwrap();
    current.delete_old_copy(&old, || false).unwrap();
    assert_eq!(contents(&old), [(old.join("notes.txt"), b"keep".to_vec())]);
}

#[test]
fn old_copy_accepts_a_game_removed_for_space() {
    let t = TempDir::new().unwrap();
    let mut store = open(&t, small(&t));
    store.start();
    for (hour, name) in (1..).zip(["first", "second", "third", "fourth", "last"]) {
        save(&mut store, &t, name, hour * HOUR);
    }
    sort(&store);
    let old = t.path().join("archive");
    let new = t.path().join("current");
    fs::create_dir(&new).unwrap();
    store.copy_to(&new, &|| false).unwrap();
    drop(store);
    let mut current = CaptureStore::open(new, small(&t)).unwrap();
    current.start();
    save(&mut current, &t, "next", 6 * HOUR);
    assert_eq!(room(&mut current, &Keep::default()), 1);
    current.unindexed(1).unwrap();
    current.delete_old_copy(&old, || false).unwrap();
    assert!(!old.join("capture.sqlite3").exists());
}

#[test]
fn interrupted_cleanup_can_stop_during_a_file_and_resume() {
    let t = TempDir::new().unwrap();
    let src = t.path().join("from");
    let dst = t.path().join("to");
    for folder in [&src, &dst] {
        fs::create_dir_all(folder.join("packs")).unwrap();
        fs::write(folder.join("packs/one"), vec![5; 2 << 20]).unwrap();
        fs::write(folder.join("unrelated"), "keep").unwrap();
    }
    let count = std::cell::Cell::new(0);
    assert!(matches!(
        crate::clear_copy_until(&src, &dst, &|| {
            count.set(count.get() + 1);
            count.get() > 10
        }),
        Err(Error::ExportCancelled)
    ));
    assert!(dst.join("packs/one").exists());
    crate::clear_copy_until(&src, &dst, &|| false).unwrap();
    assert!(!dst.join("packs/one").exists());
    assert!(dst.join("unrelated").exists());
}

#[test]
fn interrupted_copy_uses_its_file_identities_even_when_the_database_changed() {
    let t = TempDir::new().unwrap();
    let mut s = open(&t, config(&t));
    s.start();
    civ_game(&mut s, &t, 4, 1, HOUR);
    let from = t.path().join("archive");
    let to = t.path().join("new");
    fs::create_dir(&to).unwrap();
    let log = t.path().join("journal");
    s.copy_tracked(
        &to,
        &|| false,
        Some(std::fs::File::create_new(&log).unwrap()),
    )
    .unwrap();
    fs::write(to.join("blobs/unrelated.civup-copy"), b"mine").unwrap();
    crate::clear_tracked_copy(&from, &to, Some(&log), &|| false).unwrap();
    assert_eq!(
        contents(&to),
        [(to.join("blobs/unrelated.civup-copy"), b"mine".to_vec())]
    );
}

#[test]
fn log_merge_keeps_both_damaged_files_under_free_names() {
    let t = TempDir::new().unwrap();
    let from = t.path().join("1");
    let to = t.path().join("2");
    fs::create_dir(&from).unwrap();
    fs::create_dir(&to).unwrap();
    fs::write(from.join("Lua.log.zst.damaged1"), "second").unwrap();
    fs::write(to.join("Lua.log.zst.damaged1"), "first").unwrap();
    fs::write(to.join("Lua.log.zst.damaged2"), "other").unwrap();
    crate::files::move_logs(&from, &to).unwrap();
    assert_eq!(fs::read(to.join("Lua.log.zst.damaged1")).unwrap(), b"first");
    assert_eq!(
        fs::read(to.join("Lua.log.zst.damaged3")).unwrap(),
        b"second"
    );
    assert!(crate::log_names(&to).unwrap().is_empty());
}

#[test]
fn retry_checks_remaining_current_saves_and_logs_before_deleting_anything() {
    let t = TempDir::new().unwrap();
    let (current, old, game) = moved_store(&t, false);
    let saves = current.game_saves(game).unwrap();
    let approved = || {
        current
            .db
            .query_row("SELECT EXISTS(SELECT 1 FROM approved_copy)", [], |r| {
                r.get::<_, bool>(0)
            })
            .unwrap()
    };
    assert!(matches!(
        current.delete_old_copy(&old, approved),
        Err(Error::ExportCancelled)
    ));
    fs::remove_file(old.join("blobs").join(&saves[0].hash)).unwrap();
    fs::remove_file(old.join(format!("logs/{game}/Lua.log.sha256"))).unwrap();
    let before = contents(&old);
    let save = current.root.join("blobs").join(&saves[1].hash);
    flip(&save, 20);
    assert!(current.delete_old_copy(&old, || false).is_err());
    assert_eq!(contents(&old), before);
    flip(&save, 20);
    let log = current.root.join(format!("logs/{game}/Lua.log"));
    flip(&log, 1);
    assert!(current.delete_old_copy(&old, || false).is_err());
    assert_eq!(contents(&old), before);
    flip(&log, 1);
    current.delete_old_copy(&old, || false).unwrap();
    assert!(!old.join("capture.sqlite3").exists());
}

#[test]
fn deleting_a_reused_game_number_does_not_account_for_lost_saves() {
    let t = TempDir::new().unwrap();
    let (mut current, old, game) = moved_store(&t, false);
    current.db.execute("DELETE FROM artifacts", []).unwrap();
    let replacement = current.import_save(b"other game", HOUR).unwrap();
    current
        .db
        .execute(
            "INSERT INTO game_saves(hash,game) VALUES(?,?)",
            rusqlite::params![replacement, game],
        )
        .unwrap();
    current.delete_game(game).unwrap();
    let before = contents(&old);
    assert!(current.delete_old_copy(&old, || false).is_err());
    assert_eq!(contents(&old), before);
}

#[test]
fn removal_only_accounts_for_the_log_contents_that_were_removed() {
    let t = TempDir::new().unwrap();
    let (mut current, old, game) = moved_store(&t, false);
    let log = current.root.join(format!("logs/{game}/Lua.log"));
    crate::extend_log(&log, b"", b"unrelated").unwrap();
    current.delete_game(game).unwrap();
    let before = contents(&old);
    assert!(current.delete_old_copy(&old, || false).is_err());
    assert_eq!(contents(&old), before);
}

#[test]
fn a_merge_keeps_both_games_saves_and_logs_under_one_number() {
    let t = TempDir::new().unwrap();
    let mut store = open(&t, config(&t));
    store.start();
    let old = t.path().join("archive");
    let mut saves = Vec::new();
    for seed in [11, 12] {
        let hash = civ_game(&mut store, &t, seed, 1, HOUR * u64::from(seed)).remove(0);
        let id = store.game_of(&hash).unwrap().unwrap();
        let log = old.join(format!("logs/{id}/Lua.log"));
        fs::create_dir_all(log.parent().unwrap()).unwrap();
        crate::extend_log(&log, b"", &seed.to_le_bytes()).unwrap();
        saves.push((hash, facts(1, Some(seed), ["A", "B"])));
    }
    let new = t.path().join("current");
    fs::create_dir(&new).unwrap();
    store.copy_to(&new, &|| false).unwrap();
    drop(store);
    let mut current = CaptureStore::open(new, config(&t)).unwrap();
    current.unindexed(1).unwrap();
    let id = current.import_game("joined", HOUR, &saves).unwrap();
    assert_eq!(current.game_saves(id).unwrap().len(), 2);
    assert_eq!(
        crate::log_names(&current.root.join(format!("logs/{id}")))
            .unwrap()
            .len(),
        2
    );
    current.delete_old_copy(&old, || false).unwrap();
    assert!(!old.join("capture.sqlite3").exists());
}

#[test]
fn an_unreadable_save_waits_for_the_next_start_without_blocking_limits() {
    let t = TempDir::new().unwrap();
    let mut store = open(&t, config(&t));
    store.start();
    let hashes = civ_game(&mut store, &t, 1, 3, HOUR);
    store
        .db
        .execute("DELETE FROM metrics WHERE key='settled'", [])
        .unwrap();
    let keep = Keep::default();
    let job = store.pack_job(&keep).unwrap().unwrap();
    let blob = blobs(&t).join(&hashes[1]);
    // Lose access after the job is queued, then regain it before accepting the result.
    #[cfg(windows)]
    let held = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&blob)
            .unwrap()
    };
    #[cfg(not(windows))]
    fs::rename(&blob, t.path().join("held")).unwrap();
    let done = job.run(&Default::default()).unwrap();
    #[cfg(windows)]
    drop(held);
    #[cfg(not(windows))]
    fs::rename(t.path().join("held"), &blob).unwrap();
    store.packed(done).unwrap();
    assert!(store.pack_job(&keep).unwrap().is_none());
    assert!(store.preview(None, Some(1), &keep).is_ok());
    assert_eq!(fs::read(&blob).unwrap(), civ_save(1002));
    assert!(!store.is_packed(&hashes[1]).unwrap());
    for i in [0, 2] {
        assert!(store.is_packed(&hashes[i]).unwrap());
        assert_eq!(read_back(&store, &hashes[i]), civ_save(1001 + i as u32));
    }
    drop(store);
    let mut reopened = open(&t, config(&t));
    assert_eq!(pack_all(&mut reopened), 1);
    assert!(reopened.is_packed(&hashes[1]).unwrap());
    assert_eq!(read_back(&reopened, &hashes[1]), civ_save(1002));
}

#[test]
fn an_unlistable_log_folder_after_a_move_does_not_block_removal() {
    let t = TempDir::new().unwrap();
    let (mut current, old, game) = moved_store(&t, false);
    let folder = current.root.join(format!("logs/{game}"));
    fs::rename(&folder, t.path().join("unavailable")).unwrap();
    fs::write(&folder, "not a folder").unwrap();
    current.delete_game(game).unwrap();
    assert!(current.game(game).unwrap().is_none());
    assert!(current.delete_old_copy(&old, || false).is_err());
    assert!(old.join(format!("logs/{game}/Lua.log")).exists());
}

#[test]
fn skipped_saves_allow_preview_but_defer_automatic_size_cleanup_until_retry() {
    let t = TempDir::new().unwrap();
    let mut store = open(&t, config(&t));
    store.start();
    civ_game(&mut store, &t, 1, 1, HOUR);
    let newest = civ_game(&mut store, &t, 2, 1, 2 * HOUR);
    let keep = Keep::default();
    let job = store.pack_job(&keep).unwrap().unwrap();
    let held = t.path().join("held");
    let blob = blobs(&t).join(&newest[0]);
    fs::rename(&blob, &held).unwrap();
    let done = job.run(&Default::default()).unwrap();
    fs::rename(held, blob).unwrap();
    store.packed(done).unwrap();
    assert!(matches!(
        store.check_limits(true),
        Err(Error::ArchiveNotReady)
    ));
    pack_all(&mut store);
    assert!(!store.metric("settled").unwrap());
    assert!(store.preview(None, Some(80), &keep).unwrap().0 > 0);
    store.set_limit(store.status().unwrap().archive_bytes);
    save(&mut store, &t, "next", 6 * HOUR);
    assert!(store.is_full());
    assert_eq!(store.make_room(&keep).unwrap(), 0);
    drop(store);
    let mut reopened = open(&t, config(&t));
    assert!(matches!(
        reopened.check_limits(true),
        Err(Error::ArchiveNotReady)
    ));
    assert_eq!(pack_all(&mut reopened), 1);
    reopened.check_limits(true).unwrap();
}

#[test]
fn missing_blob_does_not_hold_up_the_first_pass() {
    let t = TempDir::new().unwrap();
    let mut store = open(&t, config(&t));
    store.start();
    let hashes = civ_game(&mut store, &t, 1, 2, HOUR);
    fs::remove_file(blobs(&t).join(&hashes[0])).unwrap();
    pack_all(&mut store);
    assert!(store.metric("settled").unwrap());
    store.check_limits(true).unwrap();
    assert!(store.is_packed(&hashes[1]).unwrap());
}

#[test]
fn a_second_unreadable_pass_allows_new_saves() {
    let t = TempDir::new().unwrap();
    let mut store = open(&t, config(&t));
    store.start();
    civ_game(&mut store, &t, 1, 1, HOUR);
    let newest = civ_game(&mut store, &t, 2, 1, 2 * HOUR);
    let blob = blobs(&t).join(&newest[0]);
    fs::rename(&blob, t.path().join("held")).unwrap();
    fs::create_dir(&blob).unwrap();
    pack_all(&mut store);
    assert!(!store.metric("settled").unwrap());
    drop(store);
    let mut store = open(&t, config(&t));
    store.start();
    pack_all(&mut store);
    assert!(store.metric("settled").unwrap());
    store.set_limit(store.status().unwrap().archive_bytes);
    save(&mut store, &t, "next", 6 * HOUR);
    assert!(store.is_full());
    assert!(store.make_room(&Keep::default()).unwrap() > 0);
}
