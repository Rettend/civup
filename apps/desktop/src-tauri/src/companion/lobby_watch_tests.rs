use super::super::{actor::Actor, lobby_watch::Watch, upload::Transport};
use super::{tests::lobby_status, *};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

const FIND: &str = "/api/games/current-capture-context";

#[derive(Clone, Default)]
struct Server(Arc<State>);
#[derive(Default)]
struct State {
    sent: Mutex<Vec<String>>,
    active: Mutex<Option<&'static str>>,
    applied: AtomicBool,
    lobby: Mutex<Option<String>>,
    named: AtomicBool,
    signed_out: AtomicBool,
}
impl Server {
    fn recipe(&self, session: &str) -> Value {
        let id = |n: &str| hash(format!("{session}:7656119000000000{n}").as_bytes());
        json!({"accountId":"account-a","sessionId":session,"playerId":"player-a","sessionVersion":1,
            "expiresAt":now_ms()+120000,"host":true,"ranked":false,"importId":format!("lobby-{session}"),"matchId":format!("match-{session}"),
            "civLobby":{"version":1,"applied":self.0.applied.load(Ordering::Acquire),"lobby":*self.0.lobby.lock().unwrap(),"hostId":"player-a"},"settings":[],"seats":[
                {"playerId":"player-a","personHash":self.0.named.load(Ordering::Acquire).then(||id("1")),"steamHash":id("1"),"app":true,
                 "leaderType":"LEADER_TRAJAN","lobbySlot":0,"draftSeat":0,"team":0},
                {"playerId":"player-b","steamHash":id("2"),"app":true,"leaderType":"LEADER_GILGAMESH","lobbySlot":1,"draftSeat":2,"team":0},
                {"playerId":"player-c","leaderType":"LEADER_TRAJAN","lobbySlot":2,"draftSeat":1,"team":1}]})
    }
    fn sent(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.sent.lock().unwrap())
    }
}
impl Transport for Server {
    fn current(&self) -> Result<()> {
        if self.0.signed_out.load(Ordering::Acquire) {
            return Err(Failure::new("account_changed"));
        }
        Ok(())
    }
    fn queued_credentials(&self) -> impl FnOnce() -> Result<()> + Send + 'static {
        let server = self.clone();
        move || server.current()
    }
    async fn context(&self, _: &str) -> Result<CaptureContext> {
        Err(Failure::new("request_unavailable"))
    }
    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        _: Option<(reqwest::Body, u64)>,
    ) -> Result<Value> {
        self.0.sent.lock().unwrap().push(path.to_owned());
        self.current()?;
        if path == FIND {
            let active = *self.0.active.lock().unwrap();
            return Ok(active.map_or(
                Value::Null,
                |id| json!({"status":"awaiting-host","sessionId":id,"saveWindow":{"after":1,"before":null}}),
            ));
        }
        if method == reqwest::Method::POST {
            let body = body.unwrap();
            if body["change"] == "release" {
                self.0.applied.store(false, Ordering::Release);
            } else {
                assert_eq!(body["change"], "person");
                self.0.named.store(true, Ordering::Release);
            }
        }
        Ok(self.recipe(path.split('/').nth(3).unwrap()))
    }
}

/// The running game's side: its status file, and the command the app left for it.
struct Civ {
    bridge: PathBuf,
    actor: Actor,
    server: Server,
    watch: Watch,
    hints: u64,
    now: u64,
}
impl Civ {
    fn write(bridge: &Path, change: impl Fn(&mut Value)) {
        let mut value = serde_json::to_value(lobby_status(true)).unwrap();
        value["stream"] = json!(bridge.file_name().unwrap().to_string_lossy());
        value["pid"] = json!(std::process::id());
        value["nonce"] = json!(format!("{:032x}", 7));
        value["executable"] = json!("CivilizationVI.exe");
        value["context"] = json!(1);
        value["capabilities"]["move_seat"] = json!(true);
        for time in ["observed_at_ms", "snapshot_at_ms"] {
            value[time] = json!(now_ms());
        }
        change(&mut value);
        // Replaced whole, as the game's bridge does, since the app may be reading it.
        let temporary = bridge.join("status.tmp");
        std::fs::write(&temporary, serde_json::to_vec(&value).unwrap()).unwrap();
        std::fs::rename(temporary, bridge.join("status.json")).unwrap();
    }
    async fn publish(&self, change: impl Fn(&mut Value)) {
        Self::write(&self.bridge, change);
        self.actor
            .call(|r| r.test_game().step(None).map(|_| ()))
            .await
            .unwrap();
    }
    async fn is_open(&self) -> bool {
        self.actor
            .call(|r| Ok(r.open_lobby()))
            .await
            .unwrap()
            .is_some()
    }
    /// The running game keeps its status current, however long a busy machine takes.
    async fn keep_current(&self) {
        let status = std::fs::read(self.bridge.join("status.json")).unwrap();
        let status: Value = serde_json::from_slice(&status).unwrap();
        if now_ms().saturating_sub(status["observed_at_ms"].as_u64().unwrap()) < 3_000 {
            return;
        }
        Self::write(&self.bridge, |value| {
            *value = status.clone();
            for time in ["observed_at_ms", "snapshot_at_ms"] {
                value[time] = json!(now_ms());
            }
        });
        self.actor
            .call(|r| r.test_game().step(None).map(|_| ()))
            .await
            .unwrap();
    }
    async fn step(&mut self) -> Result<()> {
        self.keep_current().await;
        let open = self.actor.call(|r| Ok(r.open_lobby())).await?.unwrap();
        self.watch
            .step(&self.actor, &self.server, open, self.hints, self.now)
            .await
    }
    async fn seconds(&mut self, count: u64) -> Result<()> {
        for _ in 0..count {
            self.now += 1_000;
            self.step().await?;
        }
        Ok(())
    }
    fn command(&self) -> Option<Value> {
        let file = std::fs::read(self.bridge.join("command.json")).ok()?;
        Some(serde_json::from_slice(&file).unwrap())
    }
    fn count(sent: &[String], path: &str) -> usize {
        sent.iter().filter(|p| *p == path).count()
    }
}

#[cfg(windows)]
#[test]
fn the_active_match_links_and_follows_its_lobby_without_its_page() {
    use std::os::windows::process::CommandExt;
    let temp = tempfile::tempdir().unwrap();
    let executable = temp.path().join("CivilizationVI.exe");
    std::fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
    let output = std::process::Command::new(executable)
        .args([
            "--ignored",
            "--exact",
            "companion::game::lobby_watch_tests::background_child",
            "--nocapture",
        ])
        .env("CIVUP_BACKGROUND_TEST", temp.path())
        .env("LOCALAPPDATA", temp.path().join("local-data"))
        .creation_flags(0x0800_0000)
        .output()
        .unwrap();
    assert!(
        output.status.success() && temp.path().join("finished").exists(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "invoked only by the process-isolated background lobby test"]
async fn background_child() {
    let root = PathBuf::from(std::env::var_os("CIVUP_BACKGROUND_TEST").expect("private test root"));
    let bridge = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap())
        .join("Civ6RolloverProxy/bridge/v1")
        .join(format!("{}-{:032x}", std::process::id(), 7));
    std::fs::create_dir_all(&bridge).unwrap();
    std::fs::write(bridge.join("events.jsonl"), b"").unwrap();
    Civ::write(&bridge, |_| {});
    let mut game = Game::open(
        std::env::current_exe().unwrap(),
        "companion-synthetic",
        Some("account-a"),
        root.join("state").join("game-bridge"),
    )
    .unwrap();
    game.seek();
    while game.search.is_some() {
        game.step(None).unwrap();
    }
    game.step(None).unwrap();
    let client = game.client_id.clone();
    let actor = Actor::start(root.join("archive"), root.join("prefs.json"), None).unwrap();
    actor
        .call(move |r| {
            r.use_game(game);
            Ok(())
        })
        .await
        .unwrap();
    // The app never says which page is open in this test, so nothing here depends on one.
    let mut civ = Civ {
        bridge,
        actor,
        server: Server::default(),
        watch: Watch::default(),
        hints: 0,
        now: 1_000_000,
    };

    // Without an active match one look is enough until the players or the match change.
    civ.seconds(600).await.unwrap();
    assert_eq!(civ.server.sent(), [FIND]);
    civ.publish(|s| {
        s["snapshot"]["slots"].as_array_mut().unwrap().remove(3);
    })
    .await;
    civ.seconds(60).await.unwrap();
    assert_eq!(civ.server.sent(), [FIND]);
    assert!(civ.command().is_none());

    // The draft ends while the lobby is already open, but nobody else in it is from the match.
    civ.publish(|s| s["snapshot"]["slots"][0]["network_id"] = json!("76561190000000009"))
        .await;
    *civ.server.0.active.lock().unwrap() = Some("session-a");
    civ.hints += 1;
    civ.seconds(1).await.unwrap();
    let sent = civ.server.sent();
    assert_eq!(
        sent,
        [
            FIND,
            "/api/games/session-a/lobby-context",
            "/api/games/session-a/civ-lobby"
        ]
    );
    assert!(civ.command().is_none());
    // Nor does it count once the host applied an earlier lobby of this match.
    civ.server.0.applied.store(true, Ordering::Release);
    civ.seconds(6).await.unwrap();
    assert!(civ.command().is_none());
    civ.server.0.applied.store(false, Ordering::Release);
    civ.seconds(5).await.unwrap();
    civ.publish(|_| {}).await;
    civ.seconds(1).await.unwrap();
    civ.server.sent();
    let command = civ.command().unwrap();
    assert_eq!(command["operation"]["kind"], "pair", "{command}");

    let sequence = {
        let calls = civ
            .actor
            .call(|r| Ok(r.test_game().client.pending_command().unwrap().unwrap()));
        calls.await.unwrap().ticket.sequence()
    };
    std::fs::remove_file(civ.bridge.join("command.json")).unwrap();
    let pairing =
        json!({"client":client,"session":"session-a","attempt":"lobby-session-a","context":1});
    let linked = move |s: &mut Value| {
        s["pairing"] = pairing.clone();
        s["last_command_seq"] = json!(sequence);
        s["last_response"] = json!({"kind":"response","command_seq":sequence,"code":"paired","result":null,"context":1,
            "phase":"lobby","revision":4,"association":pairing});
    };
    civ.publish(&linked).await;
    // Every player's app asks about this often, and nothing moves before the host applies the lobby.
    civ.seconds(60).await.unwrap();
    let sent = civ.server.sent();
    assert_eq!(Civ::count(&sent, "/api/games/session-a/lobby-context"), 12);
    assert_eq!(Civ::count(&sent, FIND), 1);
    assert_eq!(sent.len(), 13);
    assert!(civ.command().is_none());

    // The match was applied to an earlier lobby, so this one stays as it is.
    *civ.server.0.lobby.lock().unwrap() = Some("earlier".into());
    civ.server.0.applied.store(true, Ordering::Release);
    civ.seconds(12).await.unwrap();
    assert!(civ.command().is_none());
    assert!(!civ.server.0.applied.load(Ordering::Acquire));
    civ.server.sent();
    let lobby = civ.actor.call(|r| {
        let game = r.test_game();
        Ok(game.lobby_id(game.status.as_ref().unwrap()))
    });
    *civ.server.0.lobby.lock().unwrap() = Some(lobby.await.unwrap());

    // Signed out: no command, and requests slow down until the account is back.
    civ.server.0.applied.store(true, Ordering::Release);
    civ.server.0.signed_out.store(true, Ordering::Release);
    for _ in 0..120 {
        let _ = civ.seconds(1).await;
    }
    assert!(civ.server.sent().len() < 10);
    assert!(civ.command().is_none());
    civ.server.0.signed_out.store(false, Ordering::Release);

    // No seat moves while someone is ready.
    civ.publish(|s| {
        linked(s);
        for slot in s["snapshot"]["slots"].as_array_mut().unwrap() {
            slot["ready"] = json!(true);
        }
    })
    .await;
    civ.seconds(65).await.unwrap();
    assert!(civ.command().is_none());
    // The host's Apply arrives without anything telling the app about it.
    civ.publish(&linked).await;
    civ.seconds(6).await.unwrap();
    let command = civ.command().unwrap();
    assert_eq!(command["operation"]["kind"], "move_seat", "{command}");
    std::fs::remove_file(civ.bridge.join("command.json")).unwrap();

    // Another match takes over, and its seats don't move in a lobby linked to the old one.
    *civ.server.0.active.lock().unwrap() = Some("session-b");
    civ.hints += 1;
    civ.publish(&linked).await;
    civ.seconds(1).await.unwrap();
    civ.server.sent();
    civ.seconds(30).await.unwrap();
    let sent = civ.server.sent();
    assert_eq!(Civ::count(&sent, "/api/games/session-b/lobby-context"), 6);
    assert!(!sent.iter().any(|p| p.contains("session-a")));
    assert!(civ.command().is_none());

    // The game starts, so there is no lobby left to watch.
    assert!(civ.is_open().await);
    civ.publish(|s| s["phase"] = json!("game")).await;
    assert!(!civ.is_open().await);
    civ.actor.join();
    std::fs::write(root.join("finished"), b"").unwrap();
}
