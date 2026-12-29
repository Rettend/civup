use super::*;
use Client::*;

const URL: &str = "http://127.0.0.1:47631/mcp";
const DEV: &str = "http://127.0.0.1:47632/mcp";
const ALL: [Client; 3] = [Opencode, ClaudeCode, Codex];

fn sample(client: Client) -> &'static str {
    match client{
        Opencode=>"\u{feff}{\r\n// café: , { }\r\n\"mcp\": {\"servers\": { /* x */ \"other\": {\"type\":\"local\",}, }},\r\n\"nested\":{\"civup\":42},\r\n}\r\n",
        ClaudeCode=>"{\r\n \"mcpServers\" : { \"other\" : {\"type\":\"stdio\"} }, \"projects\": { \"civup\": {} }\r\n}\r\n",
        Codex=>"# other\r\n[mcp_servers.other]\r\ncommand = 'tool' # comment\r\n[projects.'civup']\r\ntrust_level = 'trusted'\r\n"
    }
}

#[test]
fn round_trip_preserves_unrelated_bytes_and_separate_installations() {
    for c in ALL {
        let src = sample(c);
        let on = c.edit(src, "civup", URL, Some("first")).unwrap();
        assert!(on.contains("Bearer first") && on.contains(URL));
        let both = c.edit(&on, "civup-dev", DEV, Some("second")).unwrap();
        let rotated = c.edit(&both, "civup", URL, Some("third")).unwrap();
        assert!(
            !rotated.contains("Bearer first")
                && rotated.contains("Bearer second")
                && rotated.contains("Bearer third")
        );
        assert_eq!(
            c.edit(&rotated, "civup-dev", DEV, None).unwrap(),
            on.replace("first", "third")
        );
        assert_eq!(c.edit(&on, "civup", URL, None).unwrap(), src);
    }
}
#[test]
fn old_disabled_opencode_entry_stays_disabled() {
    let src = format!(
        r#"{{"mcp":{{"servers":{{"other":{{}},/* keep */"civup":{{"disabled":true,"url":"{URL}","headers":{{"Authorization":"Bearer old"}}}} /* , */}}}}}}"#
    );
    let out = Opencode.edit(&src, "civup", URL, Some("new")).unwrap();
    assert!(
        !out.contains("\"codemode\"")
            && out.contains("Bearer new")
            && out.contains("disabled")
            && !out.contains("old")
    );
    assert_eq!(
        Opencode.edit(&out, "civup", URL, None).unwrap(),
        r#"{"mcp":{"servers":{"other":{}/* keep */ /* , */}}}"#
    );
}
#[test]
fn foreign_entries_are_never_claimed_or_removed() {
    for c in ALL {
        for other in [
            "http://localhost:47631/mcp",
            "http://127.0.0.1:47631.evil/mcp",
            DEV,
            "http://127.0.0.1:47631/other",
            "https://example.org",
        ] {
            let src = c.edit(sample(c), "civup", other, Some("theirs")).unwrap();
            for key in [None, Some("ours")] {
                assert_eq!(c.edit(&src, "civup", URL, key), None);
            }
        }
    }
}
#[test]
fn codex_disjoint_header_table_cannot_absorb_the_next_server() {
    let src=format!("# before\n[mcp_servers.civup]\nurl = '{URL}'\nenabled = false\n# keep\n[mcp_servers.other]\ncommand = 'other'\n[mcp_servers.civup.http_headers]\nAuthorization = 'Bearer old'\n# after\n");
    let out = Codex.edit(&src, "civup", URL, Some("new")).unwrap();
    assert!(
        out.contains("Bearer new")
            && !out.contains("Bearer old")
            && out.contains("enabled = false")
    );
    assert_eq!(
        Codex.edit(&out, "civup", URL, None).unwrap(),
        "# before\n# keep\n[mcp_servers.other]\ncommand = 'other'\n# after\n"
    );
}
#[test]
fn malformed_ambiguous_or_wrong_shaped_configs_are_untouched() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("config");
    let backup = temp.path().join("backup");
    for (client, src) in [
        (Opencode, "{\"mcp\":{} \"x\":1}"),
        (Opencode, "{\"mcp\":{},\"m\\u0063p\":{}}"),
        (Opencode, "{\"mcp\":{\"servers\":[]}}"),
        (ClaudeCode, "{\"mcpServers\":{},}"),
        (ClaudeCode, "{"),
        (Codex, "[invalid"),
        (Codex, "mcp_servers = 1"),
    ] {
        fs::write(&path, src).unwrap();
        let target = Target {
            client,
            path: path.clone(),
        };
        for key in [Some("new"), None] {
            assert_eq!(
                target.apply(&backup, "civup", URL, key, || {}),
                None,
                "{src}"
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), src);
            assert!(!backup.exists());
        }
    }
}
#[test]
fn concurrent_edits_and_new_files_win_over_civup() {
    for client in ALL {
        let temp = tempfile::tempdir().unwrap();
        let target = Target {
            client,
            path: temp.path().join("config"),
        };
        let backup = temp.path().join("backup");
        for _ in 0..2 {
            assert_eq!(
                target.apply(&backup, "civup", URL, Some("new"), || {
                    fs::write(
                        &target.path,
                        format!(
                            "{}\n",
                            read(&target.path)
                                .unwrap()
                                .unwrap_or_else(|| sample(client).into())
                        ),
                    )
                    .unwrap();
                }),
                None
            );
            assert!(!Record::load(&backup).unwrap().unwrap().registered);
            assert!(!fs::read_to_string(&target.path).unwrap().contains(URL));
        }
    }
}
#[test]
fn registry_never_contains_keys_or_file_contents_and_rechecks_do_not_write() {
    for client in ALL {
        let temp = tempfile::tempdir().unwrap();
        let target = Target {
            client,
            path: temp.path().join("config"),
        };
        let backup = temp.path().join("private/previous");
        let src = sample(client);
        fs::write(&target.path, src).unwrap();
        assert_eq!(
            target.apply(&backup, "civup", URL, Some("new"), || {}),
            Some(true)
        );
        let info = fs::read_to_string(&backup).unwrap();
        assert!(!info.contains("Bearer") && !info.contains("other") && !info.contains("new"));
        assert_eq!(fs::read_dir(backup.parent().unwrap()).unwrap().count(), 1);
        assert_eq!(
            target.apply(&backup, "civup", URL, Some("new"), || panic!(
                "rewrote unchanged config"
            )),
            Some(false)
        );
        assert_eq!(target.apply(&backup, "civup", URL, None, || {}), Some(true));
        assert!(!backup.exists());
        assert_eq!(fs::read_to_string(&target.path).unwrap(), src);
    }
}
#[test]
fn claude_respects_the_user_config_writer_lock() {
    let temp = tempfile::tempdir().unwrap();
    let target = Target {
        client: ClaudeCode,
        path: temp.path().join(".claude.json"),
    };
    let lock = temp.path().join(".claude.json.lock");
    fs::create_dir(&lock).unwrap();
    assert_eq!(
        target.apply(
            &temp.path().join("backup"),
            "civup",
            URL,
            Some("new"),
            || {}
        ),
        None
    );
    assert!(lock.exists() && !target.path.exists());
}
#[test]
fn a_new_install_gets_a_user_file_only_after_opt_in() {
    for client in ALL {
        let temp = tempfile::tempdir().unwrap();
        let target = Target {
            client,
            path: temp.path().join("app/config"),
        };
        let backup = temp.path().join("previous");
        assert_eq!(
            target.apply(&backup, "civup", URL, None, || {}),
            Some(false)
        );
        assert!(!target.path.exists());
        assert_eq!(
            target.apply(&backup, "civup", URL, Some("new"), || {}),
            Some(true)
        );
        assert!(fs::read_to_string(&target.path)
            .unwrap()
            .contains("Bearer new"));
        assert!(Record::load(&backup).unwrap().unwrap().registered);
    }
}

#[test]
fn config_results_report_conflicts_and_restart_only_for_changed_sessions() {
    let temp = tempfile::tempdir().unwrap();
    let targets = || {
        ALL.map(|client| Target {
            client,
            path: temp.path().join(client.name()).join("config.json"),
        })
    };
    let sync = || {
        apply_all(
            targets(),
            temp.path(),
            "civup",
            47631,
            Action::Connect("abc"),
        )
    };
    let first = sync();
    assert_eq!(
        serde_json::to_value(first).unwrap(),
        json!([{"name":"OpenCode","connected":true},{"name":"Claude Code","connected":true,"restart":true},{"name":"Codex","connected":true,"restart":true}])
    );
    assert!(sync().iter().all(|a| a.connected && a.restart.is_none()));
    let file = targets()[0].path.clone();
    let other = fs::read_to_string(&file).unwrap().replace(URL, DEV);
    fs::write(&file, &other).unwrap();
    let results = sync();
    assert!(!results[0].connected && results[1].connected && results[2].connected);
    assert_eq!(fs::read_to_string(file).unwrap(), other);
}

#[test]
fn reconnect_changes_only_a_port_previously_registered_by_this_installation() {
    let temp = tempfile::tempdir().unwrap();
    let targets = || {
        ALL.map(|client| Target {
            client,
            path: temp.path().join(client.name()).join("config.json"),
        })
    };
    let sync = |port| {
        apply_all(
            targets(),
            temp.path(),
            "civup",
            port,
            Action::Connect("same"),
        )
    };
    assert!(sync(40001).iter().all(|a| a.connected));
    assert!(sync(40002).iter().all(|a| a.connected));
    for t in targets() {
        let src = fs::read_to_string(&t.path).unwrap();
        assert!(src.contains(":40002/mcp") && !src.contains(":40001/mcp"));
        fs::write(t.path, src.replace(":40002/", ":41111/")).unwrap();
    }
    assert!(sync(40003).iter().all(|a| !a.connected));
}

#[test]
fn missing_parents_and_last_member_preserve_neighbor_comments() {
    let src = "{\r\n  // foreign\r\n  \"other\": [1,2,],\r\n}\r\n";
    let out = Opencode.edit(src, "civup", URL, Some("new")).unwrap();
    assert!(out.contains("\"mcp\":{\"civup\":") && out.ends_with(&src[1..]));
    let only = format!(r#"{{"mcpServers":{{"first":{{}} , "civup":{{"url":"{URL}"}}}}}}"#);
    assert_eq!(
        ClaudeCode.edit(&only, "civup", URL, None).unwrap(),
        r#"{"mcpServers":{"first":{}  }}"#
    );
}
#[test]
fn codex_inline_server_keeps_sibling_entries() {
    let src = format!(
        "[mcp_servers]\r\nother={{command=\"test\"}}\r\ncivup = {{ url = '{URL}' }}\r\n# next\r\n"
    );
    let new = Codex.edit(&src, "civup", URL, Some("new")).unwrap();
    assert!(new.contains("Bearer new"));
    assert_eq!(
        Codex.edit(&new, "civup", URL, None).unwrap(),
        "[mcp_servers]\r\nother={command=\"test\"}\r\n# next\r\n"
    );
}

#[test]
fn existing_opencode_registration_wins_over_empty_jsonc_but_conflicts_block_edits() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("opencode.jsonc");
    let other = path.with_extension("json");
    let target = || Target {
        client: Opencode,
        path: path.clone(),
    };
    let owned = Opencode.edit("{}", "civup", URL, Some("old")).unwrap();
    fs::write(&path, "{ /* untouched */ }").unwrap();
    fs::write(&other, &owned).unwrap();
    assert_eq!(target().select("civup", URL).unwrap().path, other);
    fs::write(&path, &owned).unwrap();
    assert!(target().select("civup", URL).is_none());
    fs::write(&other, owned.replace(URL, DEV)).unwrap();
    assert!(target().select("civup", URL).is_none());
}
#[test]
fn executable_detection_recognizes_windows_shims_without_launching_them() {
    let temp = tempfile::tempdir().unwrap();
    let bins = [temp.path().to_path_buf()];
    assert!(!installed("opencode", &bins));
    fs::write(temp.path().join("opencode.cmd"), "").unwrap();
    assert!(installed("opencode", &bins));
    assert!(!installed("codex", &bins));
    fs::write(temp.path().join("codex.exe"), "").unwrap();
    assert!(installed("codex", &bins));
}

#[test]
fn a_config_is_replaced_instead_of_truncated_in_place() {
    for client in ALL {
        let temp = tempfile::tempdir().unwrap();
        let target = Target {
            client,
            path: temp.path().join("config"),
        };
        let original = sample(client);
        fs::write(&target.path, original).unwrap();
        let previous = temp.path().join("original");
        fs::hard_link(&target.path, &previous).unwrap();
        assert_eq!(
            target.apply(
                &temp.path().join("backup"),
                "civup",
                URL,
                Some("new"),
                || {}
            ),
            Some(true)
        );
        assert_eq!(fs::read_to_string(previous).unwrap(), original);
        assert!(fs::read_to_string(&target.path).unwrap().contains(URL));
    }
}
#[test]
fn record_failure_does_not_replace_the_original() {
    let temp = tempfile::tempdir().unwrap();
    let target = Target {
        client: Opencode,
        path: temp.path().join("opencode.jsonc"),
    };
    let src = sample(Opencode);
    fs::write(&target.path, src).unwrap();
    assert_eq!(
        target.apply(temp.path(), "civup", URL, Some("new"), || {}),
        None
    );
    assert_eq!(fs::read_to_string(target.path).unwrap(), src);
}

#[cfg(windows)]
#[test]
fn an_open_config_that_denies_replacement_stays_intact() {
    use std::os::windows::fs::OpenOptionsExt;
    let temp = tempfile::tempdir().unwrap();
    let target = Target {
        client: Opencode,
        path: temp.path().join("opencode.jsonc"),
    };
    let src = sample(Opencode);
    fs::write(&target.path, src).unwrap();
    let _reader = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&target.path)
        .unwrap();
    assert_eq!(
        target.apply(
            &temp.path().join("backup"),
            "civup",
            URL,
            Some("new"),
            || {}
        ),
        None
    );
    assert_eq!(fs::read_to_string(&target.path).unwrap(), src);
}

fn targets(dir: &Path) -> [Target; 3] {
    ALL.map(|client| Target {
        client,
        path: dir.join(client.name()).join("config.json"),
    })
}
#[test]
fn flat_for_v1_unless_servers_already_exists_and_remove_only_created_parents() {
    for (client, source, nested) in [
        (Opencode, "{}", false),
        (Opencode, r#"{"mcp":{}}"#, false),
        (Opencode, r#"{"mcp":{"servers":{}}}"#, true),
        (ClaudeCode, "{}", false),
        (ClaudeCode, r#"{"mcpServers":{}}"#, false),
    ] {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("record");
        let target = Target {
            client,
            path: d.path().join("config.json"),
        };
        fs::write(&target.path, source).unwrap();
        target
            .apply(&file, "civup", URL, Some("new"), || {})
            .unwrap();
        let on = fs::read_to_string(&target.path).unwrap();
        if client == Opencode {
            let value: Value = serde_json::from_str(&on).unwrap();
            assert_eq!(on.contains("\"servers\""), nested);
            if nested {
                assert_eq!(value["mcp"]["servers"]["civup"]["codemode"], true);
            } else {
                assert_eq!(value["mcp"]["civup"]["type"], "remote");
                assert!(!on.contains("codemode"));
            }
        }
        target.apply(&file, "civup", URL, None, || {}).unwrap();
        assert_eq!(fs::read_to_string(&target.path).unwrap(), source);
        assert!(!file.exists());
    }
}

#[test]
fn respecting_removal_survives_restart_but_a_switch_cycle_reconnects() {
    let d = tempfile::tempdir().unwrap();
    let sync = |action| apply_all(targets(d.path()), d.path(), "civup", 47631, action);
    assert!(!pending(d.path()));
    assert!(sync(Action::Connect("new")).iter().all(|a| a.connected));
    for t in targets(d.path()) {
        fs::remove_file(t.path).unwrap();
    }
    assert!(sync(Action::Connect("next")).iter().all(|a| !a.connected));
    assert!(targets(d.path()).iter().all(|t| !t.path.exists()));
    sync(Action::Remove);
    assert!(!pending(d.path()));
    assert!(sync(Action::Connect("fresh")).iter().all(|a| a.connected));
}
#[test]
fn disabled_entries_keep_timeout_headers_and_approvals_on_key_and_port_change() {
    let d = tempfile::tempdir().unwrap();
    let configs=[
        format!(r#"{{"mcp":{{"civup":{{"url":"{URL}", /* user */ "enabled":false,"timeout":2500,"headers":{{"X":"keep","Authorization":"Bearer old"}}}}}}}}"#),
        format!(r#"{{"mcpServers":{{"civup":{{"url":"{URL}","disabled":true,"timeout":2500,"headers":{{"X":"keep","Authorization":"Bearer old"}}}}}}}}"#),
        format!("[mcp_servers.civup]\nurl = \"{URL}\"\nenabled = false\nstartup_timeout_sec = 2\nhttp_headers = {{X='keep',Authorization='Bearer old'}}\n[mcp_servers.civup.tools.games]\napproval_mode = 'prompt'\n")
    ];
    for (t, src) in targets(d.path()).iter().zip(&configs) {
        fs::create_dir_all(t.path.parent().unwrap()).unwrap();
        fs::write(&t.path, src).unwrap();
    }
    for port in [47631, 49000] {
        let apps = apply_all(
            targets(d.path()),
            d.path(),
            "civup",
            port,
            Action::Connect("changed"),
        );
        assert!(apps.iter().all(|a| !a.connected && !a.leftover.is_some()));
        for (t, src) in targets(d.path()).iter().zip(&configs) {
            assert_eq!(
                fs::read_to_string(&t.path).unwrap(),
                src.replace(URL, &endpoint(port))
                    .replace("Bearer old", "Bearer changed")
            );
        }
    }
}
#[test]
fn failed_disconnect_is_reported_then_retried_at_the_recorded_path() {
    let d = tempfile::tempdir().unwrap();
    let sync = |dir: &str, action| {
        apply_all(
            targets(&d.path().join(dir)),
            d.path(),
            "civup",
            47631,
            action,
        )
    };
    sync("old", Action::Connect("new"));
    let old = targets(&d.path().join("old"));
    let contents = old.each_ref().map(|t| fs::read_to_string(&t.path).unwrap());
    for t in &old {
        fs::write(&t.path, "{").unwrap();
    }
    for app in sync("new", Action::Remove) {
        assert_eq!(
            serde_json::to_value(&app).unwrap(),
            json!({"name":app.name,"connected":false,"leftover":true})
        );
    }
    assert!(pending(d.path()));
    for (t, src) in old.iter().zip(contents) {
        fs::write(&t.path, src).unwrap();
    }
    assert!(sync("new", Action::Remove)
        .iter()
        .all(|a| a.leftover.is_none()));
    assert!(!pending(d.path()) && !d.path().join("new").exists());
    for t in old {
        assert!(!fs::read_to_string(t.path).unwrap().contains(URL));
    }
}
#[test]
fn cleans_only_the_staged_file_from_this_record() {
    let d = tempfile::tempdir().unwrap();
    let t = &targets(d.path())[0];
    let file = d.path().join("record");
    t.apply(&file, "civup", URL, Some("key"), || {}).unwrap();
    let tmp = Record::load(&file).unwrap().unwrap().temp();
    let other = tmp.with_file_name(".civup-ai-other.tmp");
    fs::write(&tmp, "stale").unwrap();
    fs::write(&other, "keep").unwrap();
    t.apply(&file, "civup", URL, Some("key"), || {}).unwrap();
    assert!(!tmp.exists() && other.exists());
}

#[test]
fn another_client_installed_later_joins_without_readding_removed_entries() {
    let d = tempfile::tempdir().unwrap();
    let old = targets(d.path()).into_iter().take(1);
    apply_all(old, d.path(), "civup", 47631, Action::Connect("key"));
    fs::write(&targets(d.path())[0].path, "{}").unwrap();
    let apps = apply_all(
        targets(d.path()),
        d.path(),
        "civup",
        47631,
        Action::Connect("key"),
    );
    assert!(!apps[0].connected && apps[1].connected && apps[2].connected);
}

#[cfg(windows)]
#[test]
fn temporary_file_is_private_and_replacement_keeps_the_config_acl() {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::ConvertSecurityDescriptorToStringSecurityDescriptorW, GetFileSecurityW,
            DACL_SECURITY_INFORMATION,
        },
    };
    fn acl(file: &Path) -> String {
        let wide: Vec<_> = file.as_os_str().encode_wide().chain([0]).collect();
        let mut data = [0usize; 4096];
        let mut size = 0;
        let mut text = null_mut();
        unsafe {
            assert_ne!(
                GetFileSecurityW(
                    wide.as_ptr(),
                    DACL_SECURITY_INFORMATION,
                    data.as_mut_ptr().cast(),
                    std::mem::size_of_val(&data) as u32,
                    &mut size
                ),
                0
            );
            assert_ne!(
                ConvertSecurityDescriptorToStringSecurityDescriptorW(
                    data.as_mut_ptr().cast(),
                    1,
                    DACL_SECURITY_INFORMATION,
                    &mut text,
                    &mut size
                ),
                0
            );
            let result = String::from_utf16_lossy(std::slice::from_raw_parts(text, size as usize));
            LocalFree(text.cast());
            // Windows may mark inherited ACEs as automatically inherited.
            result.trim_end_matches('\0').replacen("AI(", "(", 1)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let dst = dir.path().join("settings");
    let tmp = dir.path().join("staged");
    fs::write(&dst, "before").unwrap();
    let mut descriptor = std::ptr::null_mut();
    let policy: Vec<u16> = "D:P(A;;FA;;;OW)(A;;FR;;;SY)\0".encode_utf16().collect();
    let wide: Vec<_> = dst.as_os_str().encode_wide().chain([0]).collect();
    unsafe {
        use windows_sys::Win32::Security::{
            Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW, SetFileSecurityW,
            PROTECTED_DACL_SECURITY_INFORMATION,
        };
        assert_ne!(
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                policy.as_ptr(),
                1,
                &mut descriptor,
                null_mut()
            ),
            0
        );
        let ok = SetFileSecurityW(
            wide.as_ptr(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        );
        LocalFree(descriptor);
        assert_ne!(ok, 0);
    }
    let initial = acl(&dst);
    assert!(initial.starts_with("D:P") && initial.contains(";;;SY"));
    files::write(&dst, &tmp, Some("before"), "after", || {
        let security = acl(&tmp);
        assert!(
            security.starts_with("D:P")
                && security.matches('(').count() == 1
                && security.contains(";;FA;;;")
        );
    })
    .unwrap();
    assert_eq!(acl(&dst), initial);
}

#[test]
fn valid_toml_that_would_change_another_server_is_rejected_before_staging() {
    let dir = tempfile::tempdir().unwrap();
    let target = Target {
        client: Codex,
        path: dir.path().join("config.toml"),
    };
    let src = "[mcp_servers.other]\ncommand = 'keep'\n";
    fs::write(&target.path, src).unwrap();
    let malformed = "key\" }\n[mcp_servers.extra]\ncommand = \"extra\" #";
    let candidate = toml::edit(src, "civup", URL, Some(malformed), "Authorization").unwrap();
    assert_eq!(
        Codex.parse(&candidate).unwrap()["mcp_servers"]["extra"]["command"],
        "extra"
    );
    assert_eq!(
        target.apply(
            &dir.path().join("receipt"),
            "civup",
            URL,
            Some(malformed),
            || panic!("staged")
        ),
        None
    );
    assert_eq!(fs::read_to_string(target.path).unwrap(), src);
}

#[cfg(windows)]
#[test]
fn config_reader_preserves_sharing_errors_for_retry() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config");
    assert_eq!(read(&path).unwrap(), None);
    fs::write(&path, "original").unwrap();
    let writer = fs::OpenOptions::new()
        .write(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    assert_eq!(read_once(&path).unwrap_err().raw_os_error(), Some(32));
    drop(writer);
    assert_eq!(read(&path).unwrap().as_deref(), Some("original"));
}

#[test]
fn continuous_readers_always_see_one_complete_config() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let d = tempfile::tempdir().unwrap();
    let dst = d.path().join("config");
    let tmp = d.path().join("stage");
    let values = ["a".repeat(8192), "b".repeat(8192)];
    fs::write(&dst, &values[0]).unwrap();
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let (ready, started) = std::sync::mpsc::sync_channel(0);
        let reader = scope.spawn(|| {
            let mut ready = Some(ready);
            let mut reads = 0;
            while !done.load(Ordering::Acquire) {
                let text = read(&dst).unwrap().unwrap();
                assert!(values.contains(&text));
                reads += 1;
                if let Some(ready) = ready.take() {
                    ready.send(()).unwrap();
                }
            }
            reads
        });
        started.recv().unwrap();
        let result = (0..200).try_for_each(|i| {
            files::write(
                &dst,
                &tmp,
                Some(&values[i % 2]),
                &values[(i + 1) % 2],
                || {},
            )
        });
        done.store(true, Ordering::Release);
        assert!(reader.join().unwrap() > 0);
        result.unwrap();
    });
}

#[test]
fn interrupted_writes_keep_the_original_or_restore_the_complete_stage() {
    let old = "title = 'before'\n";
    let new = "title = 'after'\nkeep = true\n";
    for (original, stage, expected) in [
        (Some(old), None, old),
        (Some(old), Some(""), old),
        (Some(old), Some("title = 'after'\n"), old),
        (Some(old), Some(new), old),
        (None, Some(new), new),
        (Some(new), None, new),
    ] {
        let d = tempfile::tempdir().unwrap();
        let rec = Record {
            owner: None,
            entry: None,
            path: d.path().join("config.toml"),
            nonce: [1; 16],
            registered: true,
            port: 47631,
            wrapper: false,
            digest: Some(digest(new)),
        };
        if let Some(value) = original {
            fs::write(&rec.path, value).unwrap();
        }
        if let Some(value) = stage {
            fs::write(rec.temp(), value).unwrap();
        }
        files::recover(&rec, Codex).unwrap();
        assert_eq!(fs::read_to_string(&rec.path).unwrap(), expected);
        assert!(!rec.temp().exists());
    }
}

#[test]
fn missing_config_with_truncated_but_parseable_toml_is_not_restored() {
    let d = tempfile::tempdir().unwrap();
    let rec = Record {
        owner: None,
        entry: None,
        path: d.path().join("config.toml"),
        nonce: [1; 16],
        registered: true,
        port: 47631,
        wrapper: false,
        digest: Some(digest("a=1\nb=2")),
    };
    fs::write(rec.temp(), "a=1\n").unwrap();
    assert!(files::recover(&rec, Codex).is_err());
    assert!(!rec.path.exists() && rec.temp().exists());
}

#[test]
fn startup_recovers_a_complete_stage_from_the_previous_build() {
    let d = tempfile::tempdir().unwrap();
    let t = &targets(d.path())[0];
    let file = d.path().join("record");
    t.apply(&file, "civup", URL, Some("key"), || {}).unwrap();
    let rec = Record::load(&file).unwrap().unwrap();
    let expected = fs::read_to_string(&t.path).unwrap();
    fs::rename(&t.path, rec.temp()).unwrap();
    t.apply(&file, "civup", URL, Some("key"), || {}).unwrap();
    assert_eq!(fs::read_to_string(&t.path).unwrap(), expected);
    assert!(!rec.temp().exists());
}

#[test]
fn flat_registration_coexists_with_nested_servers_unless_both_claim_it() {
    let flat = Opencode.entry(URL, "old");
    let mut config = json!({"mcp":{"civup":flat,"servers":{"other":{"enabled":false}}}});
    let src = config.to_string();
    let changed = Opencode.edit(&src, "civup", URL, Some("new")).unwrap();
    assert_eq!(changed, src.replace("Bearer old", "Bearer new"));
    assert_eq!(
        Opencode
            .parse(&Opencode.edit(&changed, "civup", URL, None).unwrap())
            .unwrap(),
        json!({"mcp":{"servers":{"other":{"enabled":false}}}})
    );
    config["mcp"]["servers"]["civup"] = flat;
    for key in [None, Some("new")] {
        assert!(Opencode
            .edit(&config.to_string(), "civup", URL, key)
            .is_none());
    }
}

#[test]
fn environment_credentials_are_never_replaced_or_removed() {
    for (client,src) in [
        (Opencode,json!({"mcp":{"civup":{"url":URL,"headers":{"Authorization":"Bearer {env:CIVUP_SYNTHETIC_9863}"}}}}).to_string()),
        (ClaudeCode,json!({"mcpServers":{"civup":{"url":URL,"headers":{"authorization":"{env:CIVUP_SYNTHETIC_9863}"}}}}).to_string()),
        (Codex,format!("[mcp_servers.civup]\nurl='{URL}'\nbearer_token_env_var='CIVUP_SYNTHETIC_9863'\n"))
    ] {
        for key in [Some("new"),None] {
            let plan=client.plan(&src,"civup",URL,key,None).unwrap();
            assert!(!plan.connected);
            assert_eq!(plan.out,src);
        }
    }
}

#[test]
fn environment_connections_require_the_matching_key() {
    for entry in [
        json!({"headers":{"Authorization":"Bearer {env:TEST}"}}),
        json!({"bearer_token_env_var":"TEST"}),
    ] {
        for value in ["matching", "other"] {
            assert_eq!(
                external_key(&entry, "headers", Some("matching"), |name| (name == "TEST")
                    .then(|| value.to_owned())),
                Some(value == "matching")
            );
        }
    }
}

#[cfg(windows)]
#[test]
fn transient_windows_errors_are_bounded_and_recheck_the_original() {
    let mut tries = 0;
    let result = files::retry(|| {
        tries += 1;
        match tries {
            1 => Err(io::Error::from_raw_os_error(5)),
            2 => Err(io::Error::from_raw_os_error(32)),
            _ => Err::<(), _>(io::ErrorKind::AlreadyExists.into()),
        }
    });
    assert_eq!(tries, 3);
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
    tries = 0;
    let _ = files::retry(|| {
        tries += 1;
        Err::<(), _>(io::Error::from_raw_os_error(32))
    });
    assert_eq!(tries, 33);
}

#[test]
fn uninstall_requires_the_same_executable_and_unchanged_entry() {
    for client in ALL {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let path = root.join("config");
        let target = Target {
            client,
            path: path.clone(),
        };
        let file = receipt(root, client);
        let exe = tauri::utils::platform::current_exe().unwrap();
        assert_eq!(
            target.apply(&file, "civup", URL, Some("original"), || {}),
            Some(true)
        );
        let original = read(&path).unwrap().unwrap();
        uninstall(root, "civup", &root.join("other.exe"));
        assert_eq!(read(&path).unwrap().unwrap(), original);
        let changed = original.replace("original", "changed");
        fs::write(&path, &changed).unwrap();
        uninstall(root, "civup", &exe);
        assert_eq!(read(&path).unwrap().unwrap(), changed);
        assert!(file.exists());
        fs::write(&path, &original).unwrap();
        uninstall(root, "civup", &exe);
        assert!(!read(&path).unwrap().unwrap().contains(URL));
        assert!(!file.exists());
    }
}
