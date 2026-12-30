use super::super::actor::Actor;
use super::super::model::{persist, Preferences};
use super::super::save_header::tests::seeded;
use super::*;
use std::time::SystemTime;

const ME: (u8, &str, &str, u32) = (0, "LEADER_TRAJAN", "CIVILIZATION_ROME", 3);
const FRIEND: (u8, &str, &str, u32) = (1, "LEADER_GILGAMESH", "CIVILIZATION_SUMERIA", 3);
const COMPUTER: (u8, &str, &str, u32) = (1, "LEADER_GANDHI", "CIVILIZATION_INDIA", 1);
const HOUR: u64 = 3_600_000;

struct Fixture {
    temp: tempfile::TempDir,
    actor: Actor,
}

fn start(temp: &Path) -> Actor {
    Actor::start(temp.join("archive"), temp.join("prefs.json"), None).unwrap()
}

fn fixture() -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let saves = temp.path().join("saves");
    std::fs::create_dir(&saves).unwrap();
    persist(
        &temp.path().join("prefs.json"),
        &Preferences {
            save_folders: vec![saves],
            auto_upload: false,
            bridge_enabled: false,
            ..Default::default()
        },
    )
    .unwrap();
    let actor = start(temp.path());
    Fixture { temp, actor }
}

impl Fixture {
    async fn run<R: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Recorder) -> R + Send + 'static,
    ) -> R {
        self.actor.call(move |r| Ok(work(r))).await.unwrap()
    }

    /// Writes a save as Civ would, waits until it is copied and returns its hash.
    async fn save(&self, name: &str, bytes: Vec<u8>, at: u64) -> String {
        let hash = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(&bytes));
        let path = self.temp.path().join(format!("saves/{name}.Civ6Save"));
        std::fs::write(&path, bytes).unwrap();
        let file = File::options().write(true).open(path).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(at))
            .unwrap();
        drop(file);
        let copied = hash.clone();
        self.run(move |r| {
            for _ in 0..8 {
                r.scan_at(now_ms().max(r.last_now) + 2000);
            }
            assert!(r.store().unwrap().open_export(&copied).is_ok());
        })
        .await;
        hash
    }

    /// Runs the indexing steps to their end.
    async fn index(&self) {
        loop {
            let more = self
                .run(|r| {
                    r.list.analyses_at = Instant::now();
                    r.index_step();
                    r.reading_saves() || r.list.parsing
                })
                .await;
            if !more {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    async fn games(&self) -> Vec<Value> {
        let listed = self.run(|r| r.games(1000).unwrap()).await;
        listed["games"].as_array().unwrap().clone()
    }

    fn analyses(&self) -> PathBuf {
        self.temp.path().join("archive/analysis")
    }
}

fn report(hashes: &[&str], seed: u32, at: u64) -> Value {
    let seat = |slot: u8, team: u8, leader: &str| {
        json!({"slot":slot,"classification":"major","identities":[{"slot":slot,"team":team,
            "playerName":"A","leader":leader,"civilization":"CIVILIZATION_ROME","isHuman":true}]})
    };
    json!({
        "newestSaveAt": at,
        "report": {
            "contexts": [{"gameRandomSeed":seed,"mapRandomSeed":seed,"mapFile":"Pangaea.lua"}],
            "captures": hashes.iter().map(|h| json!({"sha256":h,"turn":10})).collect::<Vec<_>>(),
            "coverage": {"turns":[1,10]},
            "players": [seat(0, 0, "LEADER_TRAJAN"), seat(1, 1, "LEADER_GILGAMESH")],
        },
        "builds": {"0": {"cities": 3}},
    })
}

fn live(ids: &[&str], after: u64) -> Live {
    Live {
        account: None,
        ids: ids.iter().map(|id| id.to_string()).collect(),
        after: Some(after),
    }
}

fn humans(count: u8) -> Vec<Player> {
    (0..count)
        .map(|slot| Player {
            slot,
            human: Some(true),
            ..Default::default()
        })
        .collect()
}

fn code<T>(result: Result<T>) -> String {
    result.err().map_or_else(String::new, |e| e.code)
}

#[test]
fn the_server_answer_says_what_is_being_played() {
    let associated = |phase: &str| {
        json!({"status":"associated","phase":phase,"matchId":"m","sessionId":"s",
            "saveWindow":{"after":5,"before":null}})
    };
    let playing = Some(Some(live(&["m", "s"], 5)));
    assert_eq!(Live::heard(&associated("active")), playing);
    assert_eq!(Live::heard(&associated("reported")), Some(None));
    let awaiting = |before: Value| json!({"status":"awaiting-host","sessionId":"s","saveWindow":{"after":5,"before":before}});
    assert_eq!(
        Live::heard(&awaiting(Value::Null)),
        Some(Some(live(&["s"], 5)))
    );
    assert_eq!(Live::heard(&awaiting(json!(9))), Some(None));
    assert_eq!(Live::heard(&Value::Null), Some(None));
    let unavailable = |reason: &str| json!({"status":"unavailable","reason":reason});
    assert_eq!(Live::heard(&unavailable("match-changing")), None);
    assert_eq!(Live::heard(&unavailable("no-match")), Some(None));
}

fn associated(phase: &str, after: u64) -> Value {
    json!({"status":"associated","phase":phase,"matchId":"m","sessionId":"s",
        "saveWindow":{"after":after,"before":null}})
}

#[tokio::test]
async fn a_live_match_keeps_its_opponents_hidden() {
    let f = fixture();
    let now = now_ms();
    f.run(move |r| {
        let refused = |r: &Recorder, matches: &[&str], players: u8, at: u64| {
            let matches: Vec<_> = matches.iter().map(|id| id.to_string()).collect();
            code(r.allow(&matches, &humans(players), at))
        };
        r.heard("account-a", &associated("active", now - HOUR));
        assert_eq!(refused(r, &["m"], 1, 0), "");
        assert_eq!(refused(r, &["m"], 2, 0), "game_not_completed");
        assert_eq!(refused(r, &[], 2, now), "game_not_completed");
        assert_eq!(refused(r, &[], 0, now), "game_not_completed");
        assert_eq!(refused(r, &[], 2, now - 2 * HOUR), "");
        // Another account having no match says nothing about this one.
        r.heard("account-b", &Value::Null);
        assert_eq!(refused(r, &["m"], 2, 0), "game_not_completed");
        r.heard("account-a", &Value::Null);
        assert_eq!(refused(r, &["m"], 2, now), "");
    })
    .await;
    f.actor.join();
}

#[tokio::test]
async fn a_game_saved_since_civ_started_is_hidden_until_the_server_says_it_is_over() {
    let f = fixture();
    let now = now_ms();
    std::fs::create_dir_all(f.analyses()).unwrap();
    // A save of the running game that was never copied, as with recording off.
    let path = f.temp.path().join("added");
    std::fs::write(
        &path,
        serde_json::to_vec(&report(&["elsewhere"], 1, now)).unwrap(),
    )
    .unwrap();
    f.run(move |r| {
        let refused = |r: &Recorder, at: u64| code(r.allow(&[], &humans(2), at));
        assert_eq!(refused(r, now), "");
        r.list.follow_playing(None, Some(now - 2 * HOUR), false);
        assert_eq!(refused(r, now), "game_not_completed");
        assert_eq!(refused(r, now - HOUR), "game_not_completed");
        assert_eq!(refused(r, now - 3 * HOUR), "");
        assert_eq!(code(r.allow(&[], &humans(1), now)), "");
        let facts = read_facts(&path, now).unwrap();
        let added = r.keep_added(&"c".repeat(64), vec![(path, facts)]);
        assert_eq!(code(added), "game_not_completed");
        r.list.follow_playing(None, Some(now - 2 * HOUR), true);
        assert_eq!(refused(r, now), "");
        r.list.follow_playing(None, Some(now - 2 * HOUR), false);
        r.heard(
            "account-a",
            &json!({"status":"unavailable","reason":"match-changing"}),
        );
        assert_eq!(refused(r, now), "game_not_completed");
        r.heard("account-a", &Value::Null);
        assert_eq!(refused(r, now), "");
        assert_eq!(refused(r, now + 30_000), "");
        // Played on since, so that answer is about something else.
        assert_eq!(refused(r, now + HOUR), "game_not_completed");
    })
    .await;
    f.actor.join();
}

#[tokio::test]
async fn a_match_reported_before_a_restart_stays_open_after_it() {
    let f = fixture();
    let now = now_ms();
    f.run(move |r| {
        for phase in ["active", "reported"] {
            let epoch = r.epoch.load(std::sync::atomic::Ordering::Acquire);
            r.associate(context(phase), 0, epoch).unwrap();
        }
    })
    .await;
    f.actor.join();
    let actor = start(f.temp.path());
    actor
        .call(move |r| {
            assert_eq!(code(r.allow(&["m".into()], &humans(2), now)), "");
            Ok(())
        })
        .await
        .unwrap();
    actor.join();
}

#[tokio::test]
async fn the_answer_that_ends_a_match_opens_its_review() {
    let f = fixture();
    let at = now_ms() - 1000;
    let hash = f.save("a", seeded(1, 1, &[ME, FRIEND]), at).await;
    f.index().await;
    f.run(move |r| {
        let game = r.store().unwrap().newest_game().unwrap().unwrap().0;
        r.store()
            .unwrap()
            .link("m", std::slice::from_ref(&hash), &[], 1)
            .unwrap();
        r.list.playing = Some(game);
        r.heard("account-a", &associated("active", at - HOUR));
        r.list_changed();
        let hidden = r.list.revision;
        assert_eq!(code(r.analysis_saves(game)), "game_not_completed");
        r.heard("account-a", &associated("reported", at - HOUR));
        r.list_changed();
        assert_eq!(r.list.revision, hidden + 1);
        assert_eq!(code(r.analysis_saves(game)), "");
    })
    .await;
    f.actor.join();
}

fn context(phase: &str) -> CaptureContext {
    serde_json::from_value(json!({"schemaVersion":1,"status":"associated",
        "accountId":"account-a","playerId":"player-a","sessionId":"s","matchId":"m",
        "attemptId":"attempt-a","revision":1,"sessionVersion":1,"settingsRevision":1,
        "expiresAt":now_ms() + HOUR,"phase":phase,"publication":"public-after-match",
        "saveWindow":{"after":5,"before":null}}))
    .unwrap()
}

#[test]
fn a_match_stays_hidden_from_its_own_context_after_the_account_changes() {
    let mut list = List::default();
    list.follow(&context("active"));
    let held = list.live.clone().unwrap();
    assert_eq!(held.account.as_deref(), Some("account-a"));
    assert!(held.covers(&[], 5));
    list.follow(&context("reported"));
    assert!(list.live.is_none() && list.over.is_some());
}

#[tokio::test]
async fn game_details_follow_only_linked_saves_newest_first() {
    let f = fixture();
    let now = now_ms();
    let old = f
        .save("first", seeded(1, 4, &[ME, FRIEND]), now - 3 * HOUR)
        .await;
    let new = f
        .save("second", seeded(2, 4, &[ME, FRIEND]), now - 2 * HOUR)
        .await;
    let practice = f
        .save("practice", seeded(3, 5, &[ME, COMPUTER]), now - HOUR)
        .await;
    f.index().await;
    f.run(move |r| {
        let store = r.store().unwrap();
        assert!(store.multiplayer_saves(std::slice::from_ref(&new)).unwrap());
        assert!(!store
            .multiplayer_saves(std::slice::from_ref(&practice))
            .unwrap());
        assert!(!store.multiplayer_saves(&[new.clone(), practice]).unwrap());
        store.link("a", &[old], &[], now).unwrap();
        store
            .link("b", std::slice::from_ref(&new), &[], now)
            .unwrap();
        let data = AnalysisFacts {
            hashes: vec![new.clone()],
            ..Default::default()
        };
        store.index_analysis("linked", 1, &data).unwrap();
        assert_eq!(store.match_analyses("b").unwrap(), ["linked"]);
        assert!(store.match_analyses("a").unwrap().is_empty());
        assert_eq!(store.pending_game_details("account").unwrap(), ["b", "a"]);
        let auth = civup_native::ServerAssociation::from_authenticated_server(
            "account".into(),
            "b".into(),
            "attempt".into(),
            1,
            now + 60_000,
        )
        .unwrap()
        .on(&crate::account::server_key());
        store.queue_manual_upload(&new, &auth, now).unwrap();
        assert_eq!(store.pending_game_details("other").unwrap(), ["a"]);
        let ticket = store
            .eligible_uploads(&auth, now, 1)
            .unwrap()
            .pop()
            .unwrap();
        store.finish_upload(&ticket, &auth, now, true).unwrap();
        assert_eq!(store.pending_game_details("account").unwrap(), ["a"]);
    })
    .await;
    f.actor.join();
}

#[tokio::test]
async fn saves_are_listed_by_game_after_a_restart() {
    let mut f = fixture();
    let now = now_ms();
    let first = f
        .save("a", seeded(1, 5, &[ME, COMPUTER]), now - 3 * HOUR)
        .await;
    let second = f
        .save("b", seeded(1, 9, &[ME, COMPUTER]), now - 2 * HOUR)
        .await;
    f.save("c", seeded(2, 1, &[ME, FRIEND]), now - HOUR).await;
    f.actor.join();
    f.actor = start(f.temp.path());
    f.index().await;
    let games = f.games().await;
    assert_eq!(games.len(), 2);
    let (versus, solo) = (&games[0], &games[1]);
    assert_eq!(
        (&solo["saves"], &solo["turn"], &solo["at"]),
        (&json!(2), &json!(9), &json!(now - 2 * HOUR))
    );
    assert_eq!(solo["self"], 0);
    assert_eq!(solo["outside"], true);
    assert_eq!(solo["players"][0]["name"], "A@b");
    assert_eq!(solo["players"][1]["leader"], "LEADER_GANDHI");
    for key in ["mapFile", "reviewId", "build"] {
        assert_eq!(solo[key], Value::Null, "{key}");
    }
    assert_eq!(solo["analysis"], "none");
    // Others played, and whether it was a CivUp match isn't known.
    assert_eq!(
        (&versus["outside"], &versus["matchIds"]),
        (&json!(false), &json!([]))
    );
    let id = solo["id"].as_str().unwrap().parse().unwrap();
    let saves = f.run(move |r| r.saves_of(id).unwrap()).await;
    let saves: Vec<_> = saves.iter().map(|s| (s.hash.as_str(), s.turn)).collect();
    assert_eq!(
        saves,
        [(second.as_str(), Some(9)), (first.as_str(), Some(5))]
    );
    f.run(|r| assert_eq!(code(r.saves_of(999)), "recording_missing"))
        .await;
    // The server saying nothing is being played marks what was just saved.
    f.save("d", seeded(3, 1, &[ME, FRIEND]), now_ms()).await;
    f.index().await;
    f.run(|r| r.heard("account-a", &Value::Null)).await;
    let games = f.games().await;
    assert_eq!(
        (&games[0]["outside"], &games[1]["outside"]),
        (&json!(true), &json!(false))
    );
    f.actor.join();
}

#[tokio::test]
async fn practice_is_a_game_only_one_person_played() {
    const LEFT: (u8, &str, &str, u32) = (1, "LEADER_GILGAMESH", "CIVILIZATION_SUMERIA", 1);
    const CLOSED: (u8, &str, &str, u32) = (2, "LEADER_QIN", "CIVILIZATION_CHINA", 2);
    let f = fixture();
    let ago = |hours| now_ms() - hours * HOUR;
    f.save("alone", seeded(1, 5, &[ME, COMPUTER]), ago(4)).await;
    f.save("lobby", seeded(2, 5, &[ME, LEFT, CLOSED]), ago(3))
        .await;
    f.save("both", seeded(3, 5, &[ME, FRIEND]), ago(3)).await;
    // Civ gives the seat of someone who leaves to the computer.
    f.save("left", seeded(3, 6, &[ME, LEFT]), ago(2)).await;
    f.save("cut", b"CIV6 cut short".to_vec(), ago(1)).await;
    f.index().await;
    let listed: Vec<_> = f
        .games()
        .await
        .iter()
        .map(|game| game["practice"].clone())
        .collect();
    assert_eq!(listed, [false, false, true, true]);
    f.actor.join();
}

#[tokio::test]
async fn analyses_show_on_their_game_and_go_with_it() {
    let f = fixture();
    let at = now_ms() - HOUR;
    let hash = f.save("a", seeded(1, 10, &[ME, FRIEND]), at).await;
    std::fs::create_dir_all(f.analyses()).unwrap();
    let id = "a".repeat(64);
    let file = f.analyses().join(format!("{id}.json"));
    std::fs::write(&file, serde_json::to_vec(&report(&[&hash], 1, at)).unwrap()).unwrap();
    let opening = f.analyses().join(format!("{id}.opening"));
    std::fs::write(&opening, b"x").unwrap();
    std::fs::write(
        f.analyses().join(format!("{}.json", "b".repeat(64))),
        b"broken",
    )
    .unwrap();
    f.index().await;
    let games = f.games().await;
    assert_eq!(games.len(), 1);
    let game = &games[0];
    assert_eq!(game["analysis"], "done");
    assert_eq!(game["reviewId"], json!(id));
    assert_eq!(game["mapFile"], "Pangaea.lua");
    assert_eq!(game["players"][1]["team"], 1);
    assert_eq!(game["self"], Value::Null);
    let game: i64 = game["id"].as_str().unwrap().parse().unwrap();

    let review = id.clone();
    f.run(move |r| {
        r.list.live = Some(live(&["m"], at - HOUR));
        assert_eq!(code(r.allow_review(&review)), "game_not_completed");
        let listed = r.games(10).unwrap();
        let shown = &listed["games"][0];
        assert_eq!(shown["analysis"], "none");
        for key in ["reviewId", "mapFile", "build"] {
            assert_eq!(shown[key], Value::Null, "{key}");
        }
        assert_eq!(shown["players"][1]["team"], Value::Null);
        assert_eq!(shown["players"][1]["leader"], "LEADER_GILGAMESH");
        r.list.live = None;
        assert_eq!(code(r.allow_review(&review)), "");
    })
    .await;

    let newest = hash.clone();
    f.run(move |r| {
        assert_eq!(code(r.delete_game(999)), "recording_missing");
        r.list.playing = Some(game);
        assert_eq!(code(r.delete_game(game)), "game_not_completed");
        assert_eq!(r.games(10).unwrap()["games"][0]["playing"], true);
        r.list.playing = None;
        let running = r.practice.analysing.start(&newest);
        assert_eq!(r.games(10).unwrap()["games"][0]["analysis"], "running");
        assert_eq!(code(r.delete_game(game)), "recorder_busy");
        drop(running);
        assert!(r.store().unwrap().open_export(&newest).is_ok());
        r.delete_game(game).unwrap();
        assert!(r.store().unwrap().open_export(&newest).is_err());
        assert_eq!(r.games(10).unwrap()["total"], 0);
    })
    .await;
    assert!(!file.exists() && !opening.exists());
    f.actor.join();
}

#[tokio::test]
async fn a_removed_analysis_leaves_and_a_failed_one_is_marked() {
    let f = fixture();
    let at = now_ms() - HOUR;
    let hash = f.save("a", seeded(1, 10, &[ME]), at).await;
    std::fs::create_dir_all(f.analyses()).unwrap();
    let file = f.analyses().join(format!("{}.json", "a".repeat(64)));
    std::fs::write(&file, serde_json::to_vec(&report(&[&hash], 1, at)).unwrap()).unwrap();
    f.index().await;
    assert_eq!(f.games().await[0]["build"], json!({"cities": 3}));
    std::fs::remove_file(file).unwrap();
    f.index().await;
    assert_eq!(f.games().await[0]["analysis"], "none");
    f.run(move |r| r.practice.analysing.failed(&hash, now_ms()))
        .await;
    assert_eq!(f.games().await[0]["analysis"], "failed");
    f.actor.join();
}

#[tokio::test]
async fn analyze_refuses_the_live_match_and_reads_oldest_first() {
    let f = fixture();
    let now = now_ms();
    f.save("a", seeded(1, 1, &[ME, FRIEND]), now - 2 * HOUR)
        .await;
    let newest = f.save("b", seeded(1, 2, &[ME, FRIEND]), now - HOUR).await;
    f.index().await;
    let game: i64 = f.games().await[0]["id"].as_str().unwrap().parse().unwrap();
    f.run(move |r| {
        assert_eq!(code(r.analysis_saves(999)), "recording_missing");
        r.list.live = Some(live(&["m"], now - 3 * HOUR));
        assert_eq!(code(r.analysis_saves(game)), "game_not_completed");
        r.list.live = None;
        let (id, saves) = r.analysis_saves(game).unwrap();
        assert_eq!(id, newest);
        let turns: Vec<_> = saves.iter().map(|(_, turn, _)| *turn).collect();
        assert_eq!(turns, [Some(1), Some(2)]);
    })
    .await;
    f.actor.join();
}

#[tokio::test]
async fn added_files_of_the_live_match_are_left_out() {
    let f = fixture();
    let now = now_ms();
    let hash = f.save("a", seeded(1, 1, &[ME, FRIEND]), now - HOUR).await;
    f.index().await;
    let analyses = f.analyses();
    std::fs::create_dir_all(&analyses).unwrap();
    let temp = f.temp.path().to_owned();
    f.run(move |r| {
        r.store()
            .unwrap()
            .link("m", std::slice::from_ref(&hash), &[], 1)
            .unwrap();
        let output = |name: &str, value: Value| {
            let path = temp.join(name);
            std::fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
            let facts = read_facts(&path, now).unwrap();
            (path, facts)
        };
        let id = "c".repeat(64);
        r.list.live = Some(live(&["m"], now));
        let linked = output("live", report(&[&hash], 1, now - HOUR));
        let refused = r.keep_added(&id, vec![linked]);
        assert_eq!(code(refused), "game_not_completed");
        assert!(analysis::list(&r.root).is_empty());
        let linked = output("live", report(&[&hash], 1, now - HOUR));
        let old = output("old", report(&["elsewhere"], 7, now - 30 * HOUR));
        let kept = r.keep_added(&id, vec![linked, old]).unwrap();
        assert_eq!(kept, analysis::part_id(&id, 1));
        assert_eq!(analysis::list(&r.root).len(), 1);
        let listed = r.games(10).unwrap();
        let added = &listed["games"][1];
        assert_eq!(
            (&added["saves"], &added["reviewId"]),
            (&json!(0), &json!(kept))
        );
    })
    .await;
    f.actor.join();
}

#[tokio::test]
async fn export_writes_every_save_and_leaves_no_partial_file() {
    let f = fixture();
    let now = now_ms() / 2000 * 2000;
    f.save("a", seeded(1, 7, &[ME]), now - 2 * HOUR).await;
    f.save("b", seeded(1, 8, &[ME]), now - HOUR).await;
    f.index().await;
    let game: i64 = f.games().await[0]["id"].as_str().unwrap().parse().unwrap();
    let folder = f.temp.path().join("out");
    std::fs::create_dir(&folder).unwrap();
    let path = folder.join("game.zip");
    std::fs::write(&path, b"before").unwrap();
    let saves = f.run(move |r| r.open_saves(game).unwrap().1).await;
    let asked = std::cell::Cell::new(0);
    let cancel_second = || {
        asked.set(asked.get() + 1);
        asked.get() > 1
    };
    let logs = f.temp.path().join("game-logs");
    std::fs::create_dir(&logs).unwrap();
    civup_native::write_log(&logs.join("CombatLog.csv"), b"turn 7").unwrap();
    assert_eq!(
        code(export(saves, &logs, &path, cancel_second)),
        "export_cancelled"
    );
    assert_eq!(std::fs::read(&path).unwrap(), b"before");
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
    let saves = f.run(move |r| r.open_saves(game).unwrap().1).await;
    export(saves, &logs, &path, || false).unwrap();
    // The ZIP that was there stays.
    assert_eq!(std::fs::read(&path).unwrap(), b"before");
    let written = folder.join("game (2).zip");
    let mut zip = zip::ZipArchive::new(File::open(written).unwrap()).unwrap();
    let names: Vec<_> = (0..zip.len())
        .map(|i| zip.by_index(i).unwrap().name().to_owned())
        .collect();
    assert_eq!(
        names,
        [
            "0001_turn7.Civ6Save",
            "0002_turn8.Civ6Save",
            "logs/CombatLog.csv"
        ]
    );
    let mut bytes = Vec::new();
    io::Read::read_to_end(&mut zip.by_index(0).unwrap(), &mut bytes).unwrap();
    assert_eq!(bytes, seeded(1, 7, &[ME]));

    // The game stays while it is held for an export.
    let hold = f.run(move |r| r.store().unwrap().hold_game(game)).await;
    f.run(move |r| assert_eq!(code(r.delete_game(game)), "recorder_busy"))
        .await;
    drop(hold);

    // A damaged save or log fails the export, and leaves no ZIP.
    let blob = f
        .run(move |r| {
            let hash = r.saves_of(game).unwrap()[0].hash.clone();
            r.root.join("blobs").join(hash)
        })
        .await;
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let locked = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&blob)
            .unwrap();
        f.run(move |r| {
            assert_ne!(r.open_saves(game).err().unwrap().code, "save_damaged");
        })
        .await;
        drop(locked);
    }
    let whole = std::fs::read(&blob).unwrap();
    let mut damaged = whole.clone();
    damaged[0] ^= 1;
    std::fs::write(&blob, damaged).unwrap();
    let saves = f.run(move |r| r.open_saves(game).unwrap().1).await;
    let new = folder.join("new.zip");
    let failure = export(saves, &logs, &new, || false).unwrap_err();
    assert_eq!(
        (failure.code.as_str(), failure.turns),
        ("save_damaged", vec![8])
    );
    std::fs::remove_file(&blob).unwrap();
    f.run(move |r| {
        let failure = r.open_saves(game).err().unwrap();
        assert_eq!(
            (failure.code.as_str(), failure.turns),
            ("save_damaged", vec![8])
        );
    })
    .await;
    std::fs::write(&blob, whole).unwrap();
    std::fs::write(logs.join("CombatLog.csv.zst"), "cut").unwrap();
    let saves = f.run(move |r| r.open_saves(game).unwrap().1).await;
    assert_eq!(code(export(saves, &logs, &new, || false)), "log_damaged");
    assert!(!new.exists());
    f.actor.join();
}

#[test]
fn picked_files_are_checked_and_packed() {
    let temp = tempfile::tempdir().unwrap();
    let folder = temp.path().join("game");
    std::fs::create_dir(&folder).unwrap();
    for name in ["a.Civ6Save", "b.civ6save", "Player_Stats.csv", "notes.txt"] {
        std::fs::write(folder.join(name), name).unwrap();
    }
    let names = |path: &Path| {
        let zip = zip::ZipArchive::new(File::open(path).unwrap()).unwrap();
        let mut names: Vec<_> = zip.file_names().map(str::to_owned).collect();
        names.sort();
        names
    };
    let work = || tempfile::tempdir().unwrap();
    let picked = [folder.clone()];
    let out = work();
    let packed = gather(&picked, true, true, out.path()).unwrap();
    assert!(names(&packed).iter().any(|n| n.ends_with(".csv")));
    let out = work();
    let packed = gather(&picked, true, false, out.path()).unwrap();
    assert_eq!(names(&packed).len(), 2);
    let saves = [folder.join("a.Civ6Save"), folder.join("b.civ6save")];
    let out = work();
    let packed = gather(&saves, false, true, out.path()).unwrap();
    assert_eq!(names(&packed), ["0.Civ6Save", "1.Civ6Save"]);
    let zipped = temp.path().join("game.zip");
    std::fs::copy(&packed, &zipped).unwrap();
    let out = work();
    let one = [zipped.clone()];
    assert_eq!(gather(&one, false, true, out.path()).unwrap(), zipped);
    let refused = |picked: &[PathBuf], folder| code(gather(picked, folder, true, work().path()));
    assert_eq!(
        refused(&[folder.join("notes.txt")], false),
        "recording_missing"
    );
    assert_eq!(
        refused(&[zipped, saves[0].clone()], false),
        "recording_missing"
    );
    assert_eq!(refused(&[saves[0].clone()], true), "recording_missing");
    assert_eq!(refused(&[], false), "recording_missing");
}

#[tokio::test]
async fn the_game_being_played_and_the_list_revision_follow_changes() {
    let f = fixture();
    let now = now_ms();
    f.save("a", seeded(1, 1, &[ME]), now).await;
    f.index().await;
    f.run(move |r| {
        let game = r.store().unwrap().newest_game().unwrap().unwrap().0;
        r.list
            .follow_playing(r.store.as_ref(), Some(now - HOUR), false);
        assert_eq!(r.list.playing, Some(game));
        r.list
            .follow_playing(r.store.as_ref(), Some(now - HOUR), true);
        assert_eq!(r.list.playing, None);
        r.list
            .follow_playing(r.store.as_ref(), Some(now + HOUR), false);
        assert_eq!(r.list.playing, None);
        r.list_changed();
        let before = r.list.revision;
        r.list_changed();
        assert_eq!(r.list.revision, before);
        r.list.playing = Some(game);
        r.list_changed();
        assert_eq!(r.list.revision, before + 1);
        assert_eq!(r.snapshot().unwrap()["gamesRevision"], before + 1);
    })
    .await;
    f.actor.join();
}

#[tokio::test]
async fn an_analysis_not_indexed_yet_is_checked_from_its_file() {
    let f = fixture();
    let now = now_ms();
    std::fs::create_dir_all(f.analyses()).unwrap();
    let id = "d".repeat(64);
    let file = f.analyses().join(format!("{id}.json"));
    std::fs::write(&file, serde_json::to_vec(&report(&["x"], 3, now)).unwrap()).unwrap();
    f.run(move |r| {
        r.list.live = Some(live(&["m"], now - HOUR));
        assert_eq!(code(r.allow_review(&id)), "game_not_completed");
        assert_eq!(code(r.allow_review(&"e".repeat(64))), "");
        std::fs::write(&file, b"broken").unwrap();
        assert_eq!(code(r.allow_review(&id)), "bundle_incomplete");
        r.list.live = None;
        assert_eq!(code(r.allow_review(&id)), "");
    })
    .await;
    f.actor.join();
}

#[tokio::test]
async fn added_files_are_checked_against_the_listed_game_and_leave_the_logs_out() {
    let f = fixture();
    let now = now_ms();
    let hash = f.save("a", seeded(1, 1, &[ME, FRIEND]), now).await;
    f.index().await;
    std::fs::create_dir_all(f.analyses()).unwrap();
    let path = f.temp.path().join("old");
    std::fs::write(
        &path,
        serde_json::to_vec(&report(&["elsewhere"], 1, now - 30 * HOUR)).unwrap(),
    )
    .unwrap();
    f.run(move |r| {
        let game = r.store().unwrap().newest_game().unwrap().unwrap().0;
        assert!(r.logs_allowed().unwrap());
        r.list
            .follow_playing(r.store.as_ref(), Some(now - HOUR), false);
        assert_eq!(r.list.playing, Some(game));
        assert!(!r.logs_allowed().unwrap());
        // An older save of the game being played.
        let facts = read_facts(&path, now).unwrap();
        let refused = r.keep_added(&"c".repeat(64), vec![(path, facts)]);
        assert_eq!(code(refused), "game_not_completed");
        assert!(r.store().unwrap().open_export(&hash).is_ok());
        r.heard("account-a", &Value::Null);
        assert!(r.logs_allowed().unwrap());
        r.list.live = Some(live(&["m"], now));
        assert!(!r.logs_allowed().unwrap());
    })
    .await;
    f.actor.join();
}

#[tokio::test]
async fn the_games_to_keep_are_the_one_being_played_and_a_refused_one() {
    let f = fixture();
    let now = now_ms();
    let first = f.save("a", seeded(1, 1, &[ME]), now - 2 * HOUR).await;
    let other = f.save("b", seeded(2, 1, &[ME]), now - HOUR).await;
    f.index().await;
    let next = f.temp.path().join("saves/c.Civ6Save");
    f.run(move |r| {
        assert!(r.needed_saves().unwrap().is_empty());
        let game = r
            .store()
            .unwrap()
            .find_game(&[other.clone()], None, &[])
            .unwrap();
        r.list.playing = game;
        assert_eq!(r.needed_saves().unwrap(), [other]);
        r.list.playing = None;
        // Room for the game it continues, and no more.
        r.budget = seeded(1, 2, &[ME]).len() as u64 + 1;
        r.reopen().unwrap();
        r.list
            .follow_playing(r.store.as_ref(), Some(now - 60_000), false);
        std::fs::write(next, seeded(1, 2, &[ME])).unwrap();
        for _ in 0..8 {
            r.scan_at(now_ms().max(r.last_now) + 2000);
        }
        // It counts only if written since Civ started, and while Civ runs.
        for (civ, needed) in [
            (Some(now - 60_000), vec![first]),
            (Some(now + HOUR), Vec::new()),
            (None, Vec::new()),
        ] {
            r.list.follow_playing(r.store.as_ref(), civ, false);
            assert_eq!(r.list.playing, None);
            assert_eq!(r.needed_saves().unwrap(), needed);
        }
    })
    .await;
    f.actor.join();
}

/// Cost of indexing on the recorder's thread: cargo test -- --ignored --nocapture indexing_cost
#[tokio::test]
#[ignore = "timing"]
async fn indexing_cost() {
    const SAVES: u32 = 200;
    let mut f = fixture();
    for i in 0..SAVES {
        let mut bytes = seeded(i / 50 + 1, i, &[ME, FRIEND]);
        // As much as is read of a real save, most of which is compressed.
        let mut noise = u64::from(i) + 1;
        bytes.resize_with(512 * 1024, || {
            noise ^= noise << 13;
            noise ^= noise >> 7;
            noise ^= noise << 17;
            noise as u8
        });
        std::fs::write(f.temp.path().join(format!("saves/{i}.Civ6Save")), bytes).unwrap();
    }
    f.run(|r| {
        for _ in 0..SAVES * 4 {
            r.scan_at(now_ms().max(r.last_now) + 2000);
        }
        assert_eq!(
            r.store().unwrap().status().unwrap().artifacts.to_string(),
            SAVES.to_string()
        );
    })
    .await;
    f.actor.join();
    f.actor = start(f.temp.path());
    let (mut steps, mut slowest) = (0, Duration::ZERO);
    let (mut busy, started) = (Duration::ZERO, Instant::now());
    loop {
        let (took, more) = f
            .run(|r| {
                let step = Instant::now();
                r.index_step();
                (step.elapsed(), r.reading_saves())
            })
            .await;
        steps += 1;
        busy += took;
        slowest = slowest.max(took);
        if !more {
            break;
        }
    }
    eprintln!(
        "{SAVES} saves of 512 KB: {busy:?} busy over {steps} steps, slowest {slowest:?}, {:?} total",
        started.elapsed()
    );
    f.actor.join();
}
