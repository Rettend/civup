use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const CLEAR: Safety = Safety {
    civ: Some(false),
    active: Some(false),
    revision: 1,
};
pub(super) struct Fixture {
    first: Safety,
    last: Safety,
    calls: AtomicUsize,
}
impl Fixture {
    fn service(first: Safety, last: Safety) -> Service {
        Service::Fixture(Self {
            first,
            last,
            calls: AtomicUsize::new(0),
        })
    }
    pub fn safety(&self) -> Safety {
        if self.calls.load(Ordering::Acquire) == 0 {
            self.first
        } else {
            self.last
        }
    }
    pub fn answer(&self) -> Answer {
        self.calls.fetch_add(1, Ordering::Release);
        Ok(json!({"private":"live game details"}))
    }
}

#[tokio::test]
async fn every_tool_refuses_live_or_uncertain_games_even_after_work_started() {
    for unsafe_state in [
        Safety {
            civ: Some(true),
            ..CLEAR
        },
        Safety {
            active: Some(true),
            ..CLEAR
        },
        Safety { civ: None, ..CLEAR },
        Safety {
            active: None,
            ..CLEAR
        },
    ] {
        for tool in &*schema::TOOLS {
            let name = tool["name"].as_str().unwrap();
            for before in [unsafe_state, CLEAR] {
                let service = Fixture::service(before, unsafe_state);
                let result = service.call(name, &json!({})).await;
                let Service::Fixture(f) = &service else {
                    unreachable!()
                };
                let public = matches!(name, "profile" | "leaders")
                    || (matches!(name, "docs" | "benchmarks") && unsafe_state.civ == Some(false));
                assert_eq!(
                    f.calls.load(Ordering::Acquire),
                    usize::from((public || before == CLEAR) && name != "status")
                );
                match name {
                    "status" => assert_eq!(result.unwrap(), json!({"playing":before.playing()})),
                    _ if public => assert!(result.is_ok(), "{name}"),
                    _ => assert!(
                        matches!(result, Err("game_in_progress" | "close_civ_first")),
                        "{name}"
                    ),
                }
            }
        }
    }
}

#[test]
fn rejects_paths_code_untrusted_reports_and_out_of_range_fields() {
    for (name, input) in [
        ("export", json!({"game":"../file"})),
        ("match", json!({"id":"C:\\bad"})),
        ("review", json!({"game":"1","report":{}})),
        ("review", json!({"game":"1","ownerSlot":0})),
        ("docs", json!({"query":"<script>alert(1)</script>"})),
        ("status", json!({"script":"run"})),
        (
            "turns",
            json!({"game":"1","from":0,"to":1,"metrics":["foo()"]}),
        ),
        ("events", json!({"game":"1","from":7,"to":3})),
        ("matches", json!({"player":"123;exit"})),
        ("profile", json!({"season":"../2"})),
        ("games", json!({"cursor":-1})),
        ("events", json!({"game":"2","players":[256]})),
        ("leaders", json!({"leader":"../3"})),
        (
            "benchmarks",
            json!({"mode":"duel","metrics":["science"],"path":"x"}),
        ),
    ] {
        assert!(!schema::accepts(name, &input), "{name}");
    }
    assert!(schema::accepts(
        "turns",
        &json!({"game":"1","metrics":["science"],"from":0,"to":2})
    ));
    assert!(schema::accepts(
        "events",
        &json!({"game":"2","kinds":["wonder"]})
    ));
}

#[test]
fn only_completed_ranking_rows_can_be_returned() {
    assert!(!stats::completed(
        &json!({"id":"active","status":"active","completedAt":1})
    ));
    assert!(stats::completed(&json!({"id":"legacy","completedAt":null})));
    assert!(stats::completed(&json!({"id":"done","completedAt":1})));
}

const KEY: &str = "synthetic-local-test";
pub(super) fn open() -> (u16, http::Server) {
    http::listen(0, KEY, Fixture::service(CLEAR, CLEAR)).unwrap()
}

#[tokio::test]
async fn initialize_list_and_call_over_http_and_shutdown() {
    let (port, server) = open();
    assert!(http::listen(port, KEY, Fixture::service(CLEAR, CLEAR)).is_err());
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://127.0.0.1:{port}/mcp");
    let request = || {
        client
            .post(&url)
            .bearer_auth(KEY)
            .header("accept", "application/json, text/event-stream")
    };
    let rpc = |method: &str, params: Value| {
        request().json(&json!({"jsonrpc":"2.0","method":method,"params":params,"id":1}))
    };
    for (method, params, key) in [
        (
            "initialize",
            json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}),
            "protocolVersion",
        ),
        ("tools/list", json!({}), "tools"),
        (
            "tools/call",
            json!({"name":"status","arguments":{}}),
            "structuredContent",
        ),
    ] {
        let body = rpc(method, params)
            .header("mcp-protocol-version", "2025-11-25")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert!(!body["result"][key].is_null(), "{method}");
        if method == "tools/call" {
            assert_eq!(body["result"][key], json!({"playing":false}));
        }
    }
    let modern = json!({"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}});
    for (method, expected) in [("server/discover", 200), ("tools/list", 400)] {
        let response = rpc("server/discover", modern.clone())
            .header("mcp-method", method)
            .header("mcp-protocol-version", "2026-07-28")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
    }
    assert_eq!(
        request()
            .json(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    for (bad, status) in [
        (client.post(&url).bearer_auth("wrong"), 401),
        (request().header("origin", "null"), 403),
        (request().header("host", "localhost"), 403),
        (request().body("x".repeat(32769)), 413),
    ] {
        assert_eq!(bad.send().await.unwrap().status(), status);
    }
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    socket.write_all(b"POST /mcp HTTP/1.1\r\n").await.unwrap();
    server.close().await;
    assert!(!matches!(socket.read(&mut [0]).await,Ok(n) if n>0));
    assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .is_err());
    let (_, again) =
        http::listen(port, "new-synthetic-key", Fixture::service(CLEAR, CLEAR)).unwrap();
    assert_eq!(
        rpc("tools/list", json!({})).send().await.unwrap().status(),
        401
    );
    again.close().await;
}

#[cfg(windows)]
#[tokio::test]
async fn idle_listener_cost() {
    if std::env::var_os("CIVUP_TEST_IDLE").is_none() {
        return;
    }
    fn sample() -> (i64, i64, i64) {
        use std::os::windows::process::CommandExt;
        let script = format!(
            "$p=Get-Process -Id {}; $p.PrivateMemorySize64; $p.WorkingSet64; $p.Threads.Count",
            std::process::id()
        );
        let output = std::process::Command::new("pwsh")
            .creation_flags(0x08000000)
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
            .unwrap();
        let text = String::from_utf8(output.stdout).unwrap();
        let values: Vec<i64> = text.lines().map(|n| n.trim().parse().unwrap()).collect();
        (values[0], values[1], values[2])
    }
    tauri::async_runtime::spawn(async {}).await.unwrap();
    let _ = sample();
    let off = sample();
    let (_, server) = open();
    let on = sample();
    assert!(server.running());
    server.close().await;
    println!(
        "idle: private {} bytes, working set {} bytes, threads {} (off {:?}, on {:?})",
        on.0 - off.0,
        on.1 - off.1,
        on.2 - off.2,
        off,
        on
    );
}

#[test]
fn results_use_game_slots_and_ambiguous_leaders_are_unknown() {
    let mut game = Game {
        id: 1,
        at: 1,
        turn: None,
        saves: 1,
        outside: false,
        practice: true,
        match_ids: vec![],
        name: None,
        analysis: None,
        players: vec![civup_native::Player {
            slot: 3,
            name: None,
            leader: Some("LEADER_TRAJAN".into()),
            civilization: None,
            team: None,
            human: Some(true),
            steam_id: None,
        }],
    };
    assert!(readable(&game, false, 1).is_ok());
    let row = json!({"participants":[{"placement":1,"leaderId":"rome-trajan"}]});
    assert_eq!(winner(&game, &row), json!({"winnerSlots":[3]}));
    let mut second = game.players[0].clone();
    second.slot = 4;
    game.players.push(second);
    assert_eq!(winner(&game, &row), Value::Null);
}

#[test]
fn nested_private_fields_and_identifiers_in_names_do_not_escape() {
    let mut row = json!({"players":[{"name":"76561198000000000","observedSteamId":12,"mapRandomSeed":2,"mods":["example"],"slot":0},{"name":"C:\\private\\save","team":1},{"name":"b".repeat(64),"leader":"LEADER_TRAJAN"}]});
    protect(&mut row);
    assert_eq!(
        row,
        json!({"players":[{"name":null,"slot":0},{"name":null,"team":1},{"name":null,"leader":"LEADER_TRAJAN"}]})
    );
}

#[tokio::test]
async fn idle_connections_leave_room_for_authenticated_clients() {
    let (port, server) = open();
    let mut idle = vec![];
    for _ in 0..8 {
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let _ = socket.write_all(b"POST /mcp HTTP/1.1\r\n").await;
        idle.push(socket);
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(2))
        .build()
        .unwrap();
    let response = client
        .post(format!("http://127.0.0.1:{port}/mcp"))
        .bearer_auth(KEY)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    let mut last = idle.pop().unwrap();
    let closed = tokio::time::timeout(std::time::Duration::from_secs(7), last.read(&mut [0]))
        .await
        .unwrap();
    assert!(!matches!(closed,Ok(n) if n>0));
    server.close().await;
}

#[tokio::test]
async fn listener_survives_a_failed_accept() {
    let mut fail = true;
    let (port, server) = http::listen_with(
        0,
        KEY,
        Fixture::service(CLEAR, CLEAR),
        move |listener, cx| {
            if std::mem::take(&mut fail) {
                return std::task::Poll::Ready(Err(std::io::ErrorKind::ConnectionAborted.into()));
            }
            listener.poll_accept(cx)
        },
    )
    .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .post(format!("http://127.0.0.1:{port}/mcp"))
        .bearer_auth(KEY)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    server.close().await;
}

#[test]
fn a_closed_host_window_and_an_unavailable_recording_do_not_block_review() {
    for v in [
        json!({"status":"awaiting-host","saveWindow":{"before":42}}),
        json!({"status":"unavailable","reason":"mapping-changed"}),
        json!({"status":"associated","phase":"reported"}),
    ] {
        assert_eq!(server_active(&v), Some(false));
    }
    assert_eq!(
        server_active(&json!({"status":"awaiting-host","saveWindow":{"before":null}})),
        Some(true)
    );
    assert_eq!(
        server_active(&json!({"status":"unavailable","reason":"match-changing"})),
        None
    );
}

fn multiplayer() -> Game {
    Game {
        id: 1,
        at: 1,
        turn: Some(20),
        saves: 1,
        outside: true,
        practice: false,
        match_ids: vec![],
        name: Some("hidden".into()),
        analysis: None,
        players: vec![
            civup_native::Player {
                slot: 1,
                human: Some(true),
                leader: Some("LEADER_TRAJAN".into()),
                ..Default::default()
            },
            civup_native::Player {
                slot: 2,
                human: Some(true),
                leader: Some("LEADER_ABRAHAM_LINCOLN".into()),
                ..Default::default()
            },
        ],
    }
}
#[test]
fn newest_save_restarts_the_wait_even_outside_civup() {
    let mut game = multiplayer();
    assert_eq!(readable(&game, false, WAIT), Err(IN_PROGRESS));
    assert!(readable(&game, false, WAIT + 1).is_ok());
    game.at += 1;
    assert_eq!(readable(&game, false, WAIT + 1), Err(IN_PROGRESS));
    game.outside = false;
    game.match_ids.push("removed".into());
    assert!(readable(&game, false, WAIT + 2).is_ok());
}
#[test]
fn unreadable_seats_are_multiplayer() {
    let mut game = multiplayer();
    game.players[1].human = None;
    assert!(readable(&game, false, 1).is_err());
    game.players.clear();
    assert!(readable(&game, false, 1).is_err());
    assert!(readable(&game, false, WAIT + 1).is_ok());
}
#[test]
fn one_completed_link_wins_and_omissions_have_no_game_details() {
    let mut game = multiplayer();
    game.match_ids = vec!["removed".into(), "completed".into()];
    game.players[0].steam_id = Some(17);
    game.name = None;
    let mut links = stats::Links::default();
    links.insert(&json!({"id":"completed","completedAt":1,"gameMode":"1v1","participants":[{"placement":1,"leaderId":"rome-trajan"}]}));
    let mut page = list_page(&[multiplayer(), game], &links, &json!({}), 2, Some(17)).unwrap();
    normalize(&mut page);
    assert_eq!(
        page["leftOut"],
        json!({"inProgress":0,"tooRecent":1,"unavailable":0})
    );
    assert!(!page.to_string().contains("hidden"));
    let item = &page["games"][0];
    assert_eq!(item["matchId"], "completed");
    assert_eq!(item["mode"], "duel");
    assert_eq!(item["result"], json!({"winnerSlots":[1]}));
    assert_eq!(item["leader"], "rome-trajan");
}
#[test]
fn leader_filter_defaults_to_my_slot() {
    let game = multiplayer();
    assert!(by_leader(&game, Some(1), "rome-trajan", false));
    assert!(!by_leader(&game, Some(2), "LEADER_TRAJAN", false));
    assert!(by_leader(&game, Some(2), "rome-trajan", true));
}
#[test]
fn aliases_round_trip_and_errors_describe_the_field() {
    let b = schema::validate(
        "benchmarks",
        &json!({"mode":"2v2","leader":"rome-trajan","metrics":["science"]}),
    )
    .unwrap();
    assert_eq!(b["mode"], "duo");
    assert_eq!(b["leader"], "LEADER_TRAJAN");
    let m = schema::validate(
        "matches",
        &json!({"mode":"duo","leader":"LEADER_TRAJAN","limit":50}),
    )
    .unwrap();
    assert_eq!(m["mode"], "2v2");
    assert_eq!(m["leader"], "rome-trajan");
    let error = schema::validate("matches", &json!({"mode":"wrong"})).unwrap_err();
    assert_eq!(error["field"], "mode");
    assert!(error["allowed"]
        .as_array()
        .unwrap()
        .contains(&json!("duel")));
    let error = schema::validate("events", &json!({"game":"1","kinds":["wrong"]})).unwrap_err();
    assert_eq!(error["field"], "kinds");
    assert!(error["allowed"]["items"]
        .as_array()
        .unwrap()
        .contains(&json!("wonder")));
}
#[test]
fn an_end_time_only_clears_the_corresponding_recorded_match() {
    let live = super::super::games::Live::heard(
        &json!({"status":"associated","phase":"active","sessionId":"a","matchId":"m"}),
    )
    .unwrap()
    .unwrap();
    assert!(live.includes("a"));
    assert!(!live.includes("other"));
}
#[test]
fn a_block_or_a_failed_lookup_cannot_look_like_no_games() {
    let mut game = multiplayer();
    game.match_ids.push("unknown".into());
    let mut links = stats::Links::default();
    assert_eq!(
        list_page(std::slice::from_ref(&game), &links, &json!({}), 2, None),
        Err(IN_PROGRESS)
    );
    links.unavailable = true;
    assert_eq!(
        list_page(&[game], &links, &json!({}), 2, None),
        Err("unavailable")
    );
    assert_eq!(
        list_page(&[], &links, &json!({}), 2, None).unwrap()["games"],
        json!([])
    );
}

#[test]
fn the_last_human_after_a_dropout_still_waits() {
    let mut game = multiplayer();
    game.saves = 2;
    game.players[1].human = Some(false);
    assert_eq!(readable(&game, false, game.at), Err(IN_PROGRESS));
    assert_eq!(owner_for(&game, None), None);
    game.practice = true;
    assert!(readable(&game, false, game.at).is_ok());
}

#[test]
fn a_rehost_needs_a_completion_covering_the_newest_save() {
    let mut game = multiplayer();
    game.at = 600_000;
    game.match_ids = vec!["undated".into(), "previous".into()];
    let mut links = stats::Links::default();
    links.insert(&json!({"id":"undated","completedAt":null}));
    links.insert(&json!({"id":"previous","completedAt":299_999}));
    let page = |links: &stats::Links, now| {
        list_page(std::slice::from_ref(&game), links, &json!({}), now, None)
    };
    assert_eq!(page(&links, game.at + WAIT - 1), Err(IN_PROGRESS));
    assert_eq!(
        page(&links, game.at + WAIT).unwrap()["games"][0]["matchId"],
        "previous"
    );
    links.insert(&json!({"id":"previous","completedAt":300_000}));
    assert_eq!(
        page(&links, game.at).unwrap()["games"][0]["matchId"],
        "previous"
    );
}

#[test]
fn private_filters_never_probe_hidden_games() {
    let mut game = multiplayer();
    game.players[0].steam_id = Some(17);
    for filter in [
        json!({"mode":"squad"}),
        json!({"mode":"duel"}),
        json!({"leader":"rome-trajan"}),
        json!({"leader":"missing","anyPlayer":true}),
    ] {
        let page = list_page(
            std::slice::from_ref(&game),
            &stats::Links::default(),
            &filter,
            2,
            Some(17),
        )
        .unwrap();
        assert_eq!(page["games"], json!([]));
        assert_eq!(
            page["leftOut"],
            json!({"inProgress":0,"tooRecent":1,"unavailable":0})
        );
    }
    let page = list_page(
        &[game],
        &stats::Links::default(),
        &json!({"practice":true}),
        2,
        None,
    )
    .unwrap();
    assert_eq!(page["leftOut"]["tooRecent"], 0);
}

#[test]
fn old_and_undated_links_keep_the_winner_after_the_wait() {
    for ended in [json!(null), json!(1)] {
        let mut game = multiplayer();
        game.at = 600_000;
        game.match_ids.push("older".into());
        let mut links = stats::Links::default();
        links.insert(&json!({"id":"older","completedAt":ended,"participants":[{"placement":1,"leaderId":"rome-trajan"}]}));
        let page = list_page(&[game], &links, &json!({}), 600_000 + WAIT, None).unwrap();
        assert_eq!(page["games"][0]["matchId"], "older");
        assert_eq!(page["games"][0]["result"]["winnerSlots"], json!([1]));
    }
}
#[tokio::test]
async fn negotiated_result_shapes() {
    let (port, server) = open();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for &version in http::VERSIONS {
        let modern = version == "2026-07-28";
        for method in [
            if modern {
                "server/discover"
            } else {
                "initialize"
            },
            "ping",
            "tools/list",
            "tools/call",
            "unknown",
        ] {
            let mut params = match method {
                "initialize" => {
                    json!({"protocolVersion":version,"capabilities":{},"clientInfo":{"name":"fixture","version":"1"}})
                }
                "tools/call" => json!({"name":"status","arguments":{}}),
                _ => json!({}),
            };
            let mut req = client
                .post(format!("http://127.0.0.1:{port}/mcp"))
                .bearer_auth(KEY)
                .header("mcp-protocol-version", version);
            if modern {
                params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion":version,"io.modelcontextprotocol/clientCapabilities":{}});
                req = req.header("mcp-method", method);
                if method == "tools/call" {
                    req = req.header("mcp-name", "status");
                }
            }
            let response = req
                .json(&json!({"jsonrpc":"2.0","id":4,"method":method,"params":params}))
                .send()
                .await
                .unwrap();
            if modern && method == "ping" {
                assert_eq!(response.status(), 404);
            }
            let body = response.json::<Value>().await.unwrap();
            assert_eq!(body["id"], 4);
            if method == "unknown" || (modern && method == "ping") {
                assert_eq!(body["error"]["code"], -32601);
                continue;
            }
            let r = &body["result"];
            assert!(r.is_object(), "{body}");
            if modern {
                assert_eq!(r["resultType"], "complete");
                assert!(r["_meta"]["io.modelcontextprotocol/serverInfo"]["version"].is_string());
            } else {
                assert!(r.get("resultType").is_none());
            }
            if modern && matches!(method, "server/discover" | "tools/list") {
                assert_eq!(r["ttlMs"], 0);
                assert_eq!(r["cacheScope"], "private");
            } else {
                assert!(r.get("ttlMs").is_none() && r.get("cacheScope").is_none());
            }
            match method {
                "initialize" => assert_eq!(r["protocolVersion"], version),
                "server/discover" => assert_eq!(r["supportedVersions"], json!(http::VERSIONS)),
                "tools/list" => assert!(r["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|t| t["inputSchema"]["type"] == "object")),
                "tools/call" => {
                    assert_eq!(r["content"][0]["text"], r#"{"playing":false}"#);
                    assert_eq!(r["structuredContent"], json!({"playing":false}));
                }
                _ => {}
            }
        }
    }
    server.close().await;
}

#[tokio::test]
#[ignore = "interactive synthetic loopback server for client compatibility checks"]
async fn client_fixture() {
    let key = std::env::var("CIVUP_TEST_MCP_KEY").unwrap();
    assert!(key.len() >= 32);
    let (port, server) = http::listen(0, &key, Fixture::service(CLEAR, CLEAR)).unwrap();
    let root = tempfile::tempdir().unwrap();
    apps::fixture(root.path(), port, &key);
    println!("fixture-config={}", root.path().display());
    println!("fixture-port={port}");
    tokio::task::spawn_blocking(|| std::io::stdin().read_line(&mut String::new()).unwrap())
        .await
        .unwrap();
    server.close().await;
}

#[tokio::test]
async fn no_header_negotiates_legacy_and_explicit_retired_version_is_rejected() {
    let (port, server) = open();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let rpc = |method: &str, params: Value| {
        client
            .post(format!("http://127.0.0.1:{port}/mcp"))
            .bearer_auth(KEY)
            .json(&json!({"jsonrpc":"2.0","id":9,"method":method,"params":params}))
    };
    let init = rpc("initialize", json!({"protocolVersion":"2025-06-18"}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    let list = rpc("tools/list", json!({}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(list["result"]["tools"].is_array());
    assert!(list["result"].get("resultType").is_none());
    let old = rpc("tools/list", json!({}))
        .header("mcp-protocol-version", "2025-03-26")
        .send()
        .await
        .unwrap();
    assert_eq!(old.status(), 400);
    assert_eq!(old.json::<Value>().await.unwrap()["error"]["code"], -32022);
    server.close().await;
}
