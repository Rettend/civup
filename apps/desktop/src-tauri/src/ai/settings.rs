use super::{
    apps::{self, Action, Client},
    http, Service,
};
use crate::{account, companion::model};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Serialize;
use serde_json::json;
use std::path::PathBuf;
use tauri::Manager;
use tokio::sync::Mutex;

type Result<T> = std::result::Result<T, &'static str>;
#[derive(Serialize, Clone)]
pub struct State {
    on: bool,
    running: bool,
    port: u16,
    error: Option<&'static str>,
    apps: Vec<apps::App>,
}
pub struct Settings(std::sync::Arc<Mutex<Switch>>);
struct Switch {
    file: PathBuf,
    records: PathBuf,
    state: State,
    server: Option<http::Server>,
}
fn identity(id: &str) -> (&'static str, u16) {
    if id == "app.civup.desktop" {
        ("civup", 47631)
    } else {
        ("civup-dev", 47632)
    }
}
fn credential() -> Result<keyring::Entry> {
    keyring::Entry::new(account::APP_ID, "ai-mcp").map_err(|_| "key_unavailable")
}
fn legacy() -> Result<keyring::Entry> {
    keyring::Entry::new(
        account::APP_ID,
        &format!("{}:ai-mcp", account::service_origin()),
    )
    .map_err(|_| "key_unavailable")
}
fn migrate(entry: &keyring::Entry, old: &keyring::Entry) -> Result<()> {
    let value = match old.get_password() {
        Ok(value) => value,
        Err(keyring::Error::NoEntry) => return Ok(()),
        _ => return Err("key_unavailable"),
    };
    if URL_SAFE_NO_PAD.decode(&value).is_ok_and(|b| b.len() == 32) {
        match entry.get_password() {
            Err(keyring::Error::NoEntry) => {
                entry.set_password(&value).map_err(|_| "key_unavailable")?
            }
            Ok(_) => {}
            Err(_) => return Err("key_unavailable"),
        }
    }
    forget(old)
}
fn forget(entry: &keyring::Entry) -> Result<()> {
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        _ => Err("key_unavailable"),
    }
}
fn key(create: bool) -> Result<String> {
    let entry = credential()?;
    if create {
        migrate(&entry, &legacy()?)?;
    }
    stored_key(&entry, create)
}
fn stored_key(entry: &keyring::Entry, create: bool) -> Result<String> {
    match entry.get_password() {
        Ok(value) if URL_SAFE_NO_PAD.decode(&value).is_ok_and(|b| b.len() == 32) => {
            return Ok(value)
        }
        Err(keyring::Error::NoEntry) if create => {}
        _ => return Err("key_unavailable"),
    }
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| "key_unavailable")?;
    let value = URL_SAFE_NO_PAD.encode(random);
    entry.set_password(&value).map_err(|_| "key_unavailable")?;
    Ok(value)
}
impl Switch {
    fn sync(&mut self, action: Action) {
        self.state.apps = apps::sync(
            &self.records,
            identity(account::APP_ID).0,
            self.state.port,
            action,
        );
    }
    fn resume(&mut self, existing: Result<String>) -> Option<String> {
        match existing {
            Ok(secret) => Some(secret),
            Err(_) => {
                self.state.on = false;
                self.state.error = model::persist(&self.file, &false)
                    .err()
                    .map(|_| "storage_failed");
                None
            }
        }
    }
    fn start(&mut self, app: &tauri::AppHandle, secret: Result<String>) {
        let result = secret.and_then(|secret| {
            self.server = Some(
                http::listen(
                    self.state.port,
                    &secret,
                    Service::Desktop(app.clone(), Default::default()),
                )
                .map_err(|e| {
                    if e.kind() == std::io::ErrorKind::AddrInUse {
                        "port_taken"
                    } else {
                        "listen_failed"
                    }
                })?
                .1,
            );
            self.sync(Action::Connect(&secret));
            Ok(())
        });
        if result.is_err() {
            self.state.apps.clear();
        }
        self.state.error = result.err();
    }
    fn read(&self) -> State {
        let running = self.server.as_ref().is_some_and(http::Server::running);
        let mut state = self.state.clone();
        state.running = running;
        if !running {
            for app in &mut state.apps {
                app.connected = false;
            }
            if state.on {
                state.error.get_or_insert("listen_failed");
            }
        }
        state
    }
    async fn disable(
        &mut self,
        revoke: impl FnOnce() -> Result<()>,
        cleanup: impl FnOnce(&mut Self),
    ) {
        self.stop().await;
        let revoked = revoke();
        self.state.on = false;
        let persisted = model::persist(&self.file, &false).map_err(|_| "storage_failed");
        self.state.error = revoked.and(persisted).err();
        cleanup(self);
    }
    async fn stop(&mut self) {
        if let Some(server) = self.server.take() {
            server.close().await;
        }
    }
}

impl Settings {
    fn launch(switch: Switch, run: impl FnOnce(&mut Switch) + Send + 'static) -> Self {
        let work = switch.state.on || apps::pending(&switch.records);
        let state = std::sync::Arc::new(Mutex::new(switch));
        if work {
            let mut guard = state.clone().try_lock_owned().unwrap();
            tauri::async_runtime::spawn_blocking(move || run(&mut guard));
        }
        Self(state)
    }
}
fn remove_backups(root: &std::path::Path) {
    if !root
        .symlink_metadata()
        .is_ok_and(|m| m.is_dir() && !m.is_symlink())
    {
        return;
    }
    let backup = root.join("ai-config-backups");
    if backup
        .symlink_metadata()
        .is_ok_and(|m| m.is_dir() || m.is_symlink())
    {
        let _ = std::fs::remove_dir_all(backup);
    }
}
#[cfg(windows)]
pub fn uninstall(exe: &std::path::Path) {
    if let Some(local) = dirs::data_local_dir() {
        apps::uninstall(
            &local.join(account::APP_ID).join("ai-connections"),
            identity(account::APP_ID).0,
            exe,
        );
    }
}

pub fn setup(app: &tauri::AppHandle) -> std::result::Result<(), tauri::Error> {
    let local = app.path().app_local_data_dir()?;
    let root = local.join("ai-exports");
    let file = app.path().app_config_dir()?.join("ai.json");
    let on = model::load::<bool>(&file, 32) == Some(true);
    let port = identity(account::APP_ID).1;
    let switch = Switch {
        records: local.join("ai-connections"),
        file,
        state: State {
            on,
            running: false,
            port,
            error: None,
            apps: vec![],
        },
        server: None,
    };
    let previous = super::export::previous(&root);
    tauri::async_runtime::spawn_blocking(move || {
        remove_backups(&local);
        if !previous.is_empty() {
            civup_native::quietly(|| super::export::cleanup(previous));
        }
    });
    let handle = app.clone();
    app.manage(Settings::launch(switch, move |switch| {
        if on {
            if let Some(secret) = switch.resume(key(false)) {
                switch.start(&handle, Ok(secret));
                return;
            }
        }
        if apps::pending(&switch.records) {
            switch.sync(Action::Remove);
        }
    }));
    Ok(())
}
fn main_only(window: &tauri::WebviewWindow) -> Result<()> {
    if window.label() != "main" {
        return Err("unavailable");
    }
    Ok(())
}
#[tauri::command]
pub async fn ai_tools_state(settings: tauri::State<'_, Settings>) -> Result<State> {
    Ok(settings.0.lock().await.read())
}
#[tauri::command]
pub async fn ai_tools_enable(
    window: tauri::WebviewWindow,
    settings: tauri::State<'_, Settings>,
    on: bool,
) -> Result<State> {
    main_only(&window)?;
    let mut switch = settings.0.lock().await;
    if !on {
        switch
            .disable(
                || {
                    let revoked = credential().and_then(|entry| forget(&entry));
                    let retired = legacy().and_then(|entry| forget(&entry));
                    revoked.and(retired)
                },
                |sw| sw.sync(Action::Remove),
            )
            .await;
    } else {
        if !switch.state.on {
            model::persist(&switch.file, &true).map_err(|_| "storage_failed")?;
            switch.state.on = true;
        }
        if !switch.read().running {
            switch.start(window.app_handle(), key(true));
        } else {
            switch.sync(Action::Connect(&key(false)?));
        }
    }
    Ok(switch.read())
}

fn config(client: Client, port: u16, key: &str) -> String {
    let name = identity(account::APP_ID).0;
    let entry = client.entry(&format!("http://127.0.0.1:{port}/mcp"), key);
    let config = match client {
        Client::Opencode => json!({"mcp":{(name):entry}}),
        Client::ClaudeCode => json!({"mcpServers":{(name):entry}}),
        Client::Codex => json!({"mcp_servers":{(name):entry}}),
    };
    format!("{config:#}")
}
fn setup_text(port: u16, secret: &str) -> String {
    format!("Add the CivUp MCP server to my user settings, not to a project, so my key isn't shared:\r\n\r\nhttp://127.0.0.1:{port}/mcp\r\nAuthorization: Bearer {secret}\r\n\r\nOpenCode (user opencode.json)\r\n{}\r\n\r\nClaude Code (user scope)\r\n{}",config(Client::Opencode,port,secret),config(Client::ClaudeCode,port,secret))
}
#[tauri::command]
pub async fn ai_tools_copy_setup(
    window: tauri::WebviewWindow,
    settings: tauri::State<'_, Settings>,
) -> Result<()> {
    main_only(&window)?;
    let switch = settings.0.lock().await;
    if !switch.read().running {
        return Err("unavailable");
    }
    clipboard(&window, &setup_text(switch.state.port, &key(false)?))
}
const PRIVATE_FORMATS: [&str; 2] = ["CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"];
#[cfg(windows)]
fn clipboard(window: &tauri::WebviewWindow, text: &str) -> Result<()> {
    use windows_sys::Win32::{
        Foundation::GlobalFree,
        System::{DataExchange::*, Memory::*},
    };
    let hwnd = window.hwnd().map_err(|_| "clipboard_failed")?;
    let data: Vec<_> = text.encode_utf16().chain([0]).collect();
    unsafe {
        let mem = GlobalAlloc(GMEM_MOVEABLE, data.len() * 2);
        if mem.is_null() {
            return Err("clipboard_failed");
        }
        let ptr = GlobalLock(mem);
        if ptr.is_null() {
            GlobalFree(mem);
            return Err("clipboard_failed");
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr.cast(), data.len());
        GlobalUnlock(mem);
        if OpenClipboard(hwnd.0) == 0 {
            GlobalFree(mem);
            return Err("clipboard_failed");
        }
        let success = EmptyClipboard() != 0
            && PRIVATE_FORMATS.iter().all(|format| {
                let name: Vec<u16> = format.encode_utf16().chain([0]).collect();
                let id = RegisterClipboardFormatW(name.as_ptr());
                if id == 0 {
                    return false;
                }
                let flag = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, 4);
                if flag.is_null() {
                    return false;
                }
                if SetClipboardData(id, flag).is_null() {
                    GlobalFree(flag);
                    return false;
                }
                true
            })
            && !SetClipboardData(13, mem).is_null();
        CloseClipboard();
        if !success {
            GlobalFree(mem);
            return Err("clipboard_failed");
        }
    }
    Ok(())
}
#[cfg(not(windows))]
fn clipboard(_: &tauri::WebviewWindow, _: &str) -> Result<()> {
    Err("clipboard_failed")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upgrading_preserves_manual_setup_and_retires_the_old_address_key() {
        let mock = || {
            keyring::Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()))
        };
        let (current, old) = (mock(), mock());
        let manual = stored_key(&old, true).unwrap();
        migrate(&current, &old).unwrap();
        assert_eq!(stored_key(&current, false).unwrap(), manual);
        assert!(stored_key(&old, false).is_err());
        stored_key(&old, true).unwrap();
        migrate(&current, &old).unwrap();
        assert_eq!(stored_key(&current, false).unwrap(), manual);
        assert!(stored_key(&old, false).is_err());
    }
    #[test]
    fn disabling_revokes_the_installation_key_and_reenabling_creates_another() {
        let entry =
            keyring::Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
        let original = stored_key(&entry, true).unwrap();
        assert_eq!(stored_key(&entry, true).unwrap(), original);
        forget(&entry).unwrap();
        assert!(stored_key(&entry, false).is_err());
        assert_ne!(stored_key(&entry, true).unwrap(), original);
        assert_eq!(identity("app.civup.desktop"), ("civup", 47631));
        assert_eq!(identity("app.civup.desktop.dev"), ("civup-dev", 47632));
    }
    #[test]
    fn setup_uses_the_two_clients_remote_formats_and_state_has_no_secret() {
        let parse = |client| {
            serde_json::from_str::<serde_json::Value>(&config(client, 12345, "synthetic")).unwrap()
        };
        let both = setup_text(12345, "synthetic");
        assert!(
            both.starts_with("Add the CivUp MCP server to my user settings")
                && both.contains("http://127.0.0.1:12345/mcp\r\nAuthorization: Bearer synthetic")
        );
        assert_eq!(
            PRIVATE_FORMATS,
            ["CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"]
        );
        assert!(
            both.contains(&config(Client::Opencode, 12345, "synthetic"))
                && both.contains(&config(Client::ClaudeCode, 12345, "synthetic"))
        );
        let opencode = parse(Client::Opencode);
        let claude = parse(Client::ClaudeCode);
        let remote = &opencode["mcp"][identity(account::APP_ID).0];
        let http = &claude["mcpServers"][identity(account::APP_ID).0];
        assert!(remote.get("codemode").is_none());
        assert_eq!(remote["type"], "remote");
        assert_eq!(http["type"], "http");
        for server in [remote, http] {
            assert_eq!(server["url"], "http://127.0.0.1:12345/mcp");
            assert_eq!(server["headers"]["Authorization"], "Bearer synthetic");
        }
        let state = State {
            on: true,
            running: true,
            port: 12345,
            error: None,
            apps: vec![],
        };
        assert_eq!(
            serde_json::to_value(state).unwrap(),
            json!({"on":true,"running":true,"port":12345,"error":null,"apps":[]})
        );
    }
    #[tokio::test]
    async fn disable_closes_listener_and_revokes_even_when_saving_settings_fails() {
        let d = tempfile::tempdir().unwrap();
        let (port, server) = super::super::tests::open();
        let mut switch = Switch {
            file: d.path().join("blocked/ai.json"),
            records: d.path().join("records"),
            server: Some(server),
            state: State {
                on: true,
                running: true,
                error: None,
                port,
                apps: vec![],
            },
        };
        std::fs::write(d.path().join("blocked"), "file").unwrap();
        let key =
            keyring::Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
        stored_key(&key, true).unwrap();
        switch
            .disable(
                || {
                    let _free = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
                    forget(&key)
                },
                |sw| {
                    assert!(stored_key(&key, false).is_err());
                    assert!(!sw.read().running && !sw.state.on);
                    assert_eq!(sw.state.error, Some("storage_failed"));
                },
            )
            .await;
    }
    #[tokio::test]
    async fn startup_skips_idle_clients_and_serializes_background_work_before_commands() {
        let dir = tempfile::tempdir().unwrap();
        let make = |on| Switch {
            records: dir.path().join("records"),
            file: dir.path().join("settings"),
            server: None,
            state: State {
                on,
                running: false,
                port: 47631,
                error: None,
                apps: vec![],
            },
        };
        let idle = Settings::launch(make(false), |s| s.state.error = Some("unexpected"));
        assert!(idle.0.lock().await.state.error.is_none());
        let (send, recv) = std::sync::mpsc::channel();
        let busy = Settings::launch(make(true), move |s| {
            recv.recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            s.state.error = Some("finished");
        });
        assert!(busy.0.try_lock().is_err());
        send.send(()).unwrap();
        assert_eq!(busy.0.lock().await.state.error, Some("finished"));
        let retry = make(false);
        std::fs::create_dir(&retry.records).unwrap();
        std::fs::write(retry.records.join("Codex.json"), "{}").unwrap();
        let pending = Settings::launch(retry, |s| s.state.error = Some("retried"));
        assert_eq!(pending.0.lock().await.state.error, Some("retried"));
    }
    #[test]
    fn stale_on_setting_with_no_credential_cannot_restart_access() {
        let d = tempfile::tempdir().unwrap();
        let mut switch = Switch {
            file: d.path().join("ai.json"),
            records: d.path().join("records"),
            server: None,
            state: State {
                on: true,
                running: false,
                error: None,
                port: 47631,
                apps: vec![],
            },
        };
        model::persist(&switch.file, &true).unwrap();
        let entry =
            keyring::Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
        assert!(switch.resume(stored_key(&entry, false)).is_none());
        assert!(!switch.state.on);
        assert!(stored_key(&entry, false).is_err());
        assert_eq!(model::load::<bool>(&switch.file, 32), Some(false));
    }
    #[test]
    fn retired_backup_cleanup_leaves_siblings_and_link_targets_alone() {
        use std::fs;
        let d = tempfile::tempdir().unwrap();
        let backup = d.path().join("ai-config-backups");
        let keep = d.path().join("ai-config-backups-other");
        fs::create_dir(&backup).unwrap();
        fs::create_dir(&keep).unwrap();
        fs::write(backup.join("old"), "old").unwrap();
        fs::write(keep.join("data"), "keep").unwrap();
        fn link(path: &std::path::Path, target: &std::path::Path) {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                assert!(std::process::Command::new("cmd.exe")
                    .creation_flags(0x08000000)
                    .args(["/d", "/c", "mklink", "/J"])
                    .arg(path)
                    .arg(target)
                    .output()
                    .unwrap()
                    .status
                    .success());
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, path).unwrap();
        }
        link(&backup.join("nested"), &keep);
        remove_backups(d.path());
        assert!(!backup.exists());
        link(&backup, &keep);
        remove_backups(d.path());
        assert_eq!(fs::read_to_string(keep.join("data")).unwrap(), "keep");
    }
}
