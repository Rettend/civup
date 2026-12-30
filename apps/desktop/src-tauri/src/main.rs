#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
mod account;
mod companion;
#[cfg(windows)]
mod cover;
mod discord;
mod locale;
mod notifications;
#[cfg(windows)]
mod one_app;
mod overlay;
mod protocol;
mod shutdown;
#[cfg(windows)]
mod startup;
mod transport;
mod updates;

#[derive(Default)]
struct LocalFiles(Mutex<Option<PathBuf>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalSave {
    name: String,
    bytes: u64,
    modified_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalInventory {
    save_folder: Option<String>,
    game_folder: Option<String>,
    saves: Vec<LocalSave>,
    truncated: bool,
}

fn collect_saves(root: &Path) -> (Vec<LocalSave>, bool) {
    let mut saves = Vec::new();
    let mut pending = vec![(root.to_path_buf(), 0)];
    let mut inspected = 0;
    let mut truncated = false;
    while let Some((folder, depth)) = pending.pop() {
        let Ok(entries) = fs::read_dir(&folder) else {
            continue;
        };
        for entry in entries.flatten() {
            inspected += 1;
            if inspected > 5000 {
                saves.sort_by(save_order);
                return (saves, true);
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            // Do not follow symlinks/junctions outside the selected directory.
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() && depth < 2 {
                pending.push((entry.path(), depth + 1));
                continue;
            }
            if !kind.is_file() || !is_save(&entry.path()) {
                continue;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            saves.push(LocalSave {
                name: entry
                    .path()
                    .strip_prefix(root)
                    .unwrap_or(&entry.path())
                    .to_string_lossy()
                    .into_owned(),
                bytes: metadata.len(),
                modified_at: metadata
                    .modified()
                    .ok()
                    .and_then(|v| v.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |v| v.as_secs()),
            });
            if saves.len() > 500 {
                truncated = true;
                saves.sort_by(save_order);
                saves.truncate(500);
            }
        }
    }
    saves.sort_by(save_order);
    (saves, truncated)
}
fn save_order(a: &LocalSave, b: &LocalSave) -> std::cmp::Ordering {
    b.modified_at
        .cmp(&a.modified_at)
        .then_with(|| a.name.cmp(&b.name))
}

fn is_save(path: &Path) -> bool {
    path.extension()
        .is_some_and(|v| v.to_string_lossy().eq_ignore_ascii_case("Civ6Save"))
}

fn discover_game() -> Option<PathBuf> {
    // Discovery is read-only. Alternate Steam libraries can be selected when the
    // managed game integration is installed; a missing result is not an error.
    ["ProgramFiles(x86)", "ProgramFiles"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(|base| PathBuf::from(base).join("Steam/steamapps/common/Sid Meier's Civilization VI"))
        .find(|path| {
            path.join("Base/Binaries/Win64Steam/CivilizationVI.exe")
                .is_file()
        })
}

#[tauri::command]
async fn local_inventory(state: tauri::State<'_, LocalFiles>) -> Result<LocalInventory, String> {
    let root = state
        .0
        .lock()
        .map_err(|_| "Could not read the save folder.")?
        .clone();
    let save_root = root.clone();
    let (saves, truncated) = tauri::async_runtime::spawn_blocking(move || {
        save_root.as_deref().map(collect_saves).unwrap_or_default()
    })
    .await
    .map_err(|_| "Could not read the save folder.")?;
    Ok(LocalInventory {
        save_folder: root.map(|v| v.to_string_lossy().into_owned()),
        game_folder: discover_game().map(|v| v.to_string_lossy().into_owned()),
        saves,
        truncated,
    })
}

#[tauri::command]
async fn choose_save_folder(app: tauri::AppHandle) -> Result<bool, String> {
    let folder = rfd::AsyncFileDialog::new()
        .set_title(locale::text(
            &locale::current(&app),
            "folder",
            &app.package_info().name,
        ))
        .pick_folder()
        .await;
    let Some(folder) = folder else {
        return Ok(false);
    };
    let path = folder
        .path()
        .canonicalize()
        .map_err(|_| "Could not open that folder.")?;
    let config = app
        .path()
        .app_config_dir()
        .map_err(|_| "Could not save the folder preference.")?;
    fs::create_dir_all(&config).map_err(|_| "Could not save the folder preference.")?;
    fs::write(
        config.join("save-folder.txt"),
        path.to_string_lossy().as_bytes(),
    )
    .map_err(|_| "Could not save the folder preference.")?;
    *app.state::<LocalFiles>()
        .0
        .lock()
        .map_err(|_| "Could not save the folder preference.")? = Some(path);
    Ok(true)
}

fn valid_external(url: &str) -> bool {
    let Ok(url) = tauri::Url::parse(url) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if !account::service_origin().is_empty()
        && url.origin().ascii_serialization() == account::service_origin()
        && url.path().starts_with("/web/session/")
        && url.query().is_none()
        && url.fragment().is_none()
    {
        let id = url.path().trim_start_matches("/web/session/");
        return !id.is_empty()
            && id.len() <= 128
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    }
    if url.port().is_some() {
        return false;
    }
    match url.scheme() {
        "https" => matches!(
            url.host_str(),
            Some(
                "discord.com"
                    | "discord.gg"
                    | "www.twitch.tv"
                    | "twitch.tv"
                    | "www.youtube.com"
                    | "youtube.com"
                    | "youtu.be"
            )
        ),
        "steam" => {
            url.host_str() == Some("joinlobby")
                && url.path().starts_with("/289070/")
                && url
                    .path()
                    .split('/')
                    .skip(2)
                    .all(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
        }
        _ => false,
    }
}

#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !valid_external(&url) {
        return Err("This link cannot be opened from the app.".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "Could not open the link.".into())
}

/// Whether the page should be drawn, and what WebView2 last confirmed: nothing after a failure.
struct PageState {
    wanted: AtomicBool,
    confirmed: Mutex<Option<bool>>,
}

static PAGE: PageState = PageState::new();

impl PageState {
    const fn new() -> Self {
        Self {
            wanted: AtomicBool::new(true),
            confirmed: Mutex::new(Some(true)),
        }
    }

    fn settled(&self) -> bool {
        *self.confirmed.lock().unwrap() == Some(self.wanted.load(Ordering::SeqCst))
    }

    /// Goes by the latest request, as others can come in before and while this runs.
    fn settle(&self, mut set: impl FnMut(bool) -> bool) {
        while !self.settled() {
            let shown = self.wanted.load(Ordering::SeqCst);
            let done = set(shown);
            *self.confirmed.lock().unwrap() = done.then_some(shown);
            if !done {
                return;
            }
        }
    }
}

/// A window nobody can see stops drawing and lets WebView2 give memory back. The page keeps running.
fn set_page_shown(window: &tauri::WebviewWindow, shown: bool) {
    #[cfg(windows)]
    if PAGE.wanted.swap(shown, Ordering::SeqCst) != shown {
        // Its loop tries again until the page is settled.
        cover::CHANGED.notify_one();
    }
    if PAGE.settled() {
        return;
    }
    #[cfg(windows)]
    let _ = window.with_webview(|webview| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW as LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL as NORMAL,
        };
        use windows_core::Interface;
        let controller = webview.controller();
        PAGE.settle(|shown| {
            if controller.SetIsVisible(shown).is_err() {
                return false;
            }
            // Older WebView2 runtimes cannot set a memory target.
            if let Ok(view) = controller
                .CoreWebView2()
                .and_then(|v| v.cast::<ICoreWebView2_19>())
            {
                let _ = view.SetMemoryUsageTargetLevel(if shown { NORMAL } else { LOW });
            }
            true
        });
    });
}

fn follow_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let shown = window.is_visible().unwrap_or(true) && !window.is_minimized().unwrap_or(false);
        #[cfg(windows)]
        let shown = shown && !cover::covered(&window);
        set_page_shown(&window, shown);
    }
}

fn create_main(app: &tauri::AppHandle, saves: bool) -> tauri::Result<()> {
    // Created here rather than by Tauri, to give the page its server's storage.
    let mut config = app.config().app.windows[0].clone();
    if saves {
        config.visible = false;
        config.focus = false;
        config.url = tauri::WebviewUrl::App("saves".into());
    }
    let mut window = tauri::WebviewWindowBuilder::from_config(app, &config)?;
    if let Some(data) = account::webview_dir(app) {
        if let Err(error) = fs::create_dir_all(&data) {
            if saves {
                return Err(error.into());
            }
            #[cfg(windows)]
            {
                let name = &app.package_info().name;
                let message = format!("{name} can't create its data folder, so it couldn't start.");
                one_app::tell(name, &message);
            }
            std::process::exit(1);
        }
        window = window.data_directory(data);
    }
    window.build()?;
    Ok(())
}

// Called on the recorder thread. WebView2 creation must stay off the event thread.
fn show_saves(app: &tauri::AppHandle) -> tauri::Result<bool> {
    let window = match app.get_webview_window("main") {
        Some(window) => window,
        None => {
            create_main(app, true)?;
            let Some(window) = app.get_webview_window("main") else {
                return Ok(false);
            };
            window
        }
    };
    if !companion::civ_closed() {
        return Ok(false);
    }
    let url = window.url()?;
    if url.path() != "/saves" {
        let Ok(saves) = url.join("/saves") else {
            return Ok(false);
        };
        window.navigate(saves)?;
    }
    let _ = tauri::Emitter::emit(app, "companion-changed", serde_json::json!({}));
    if !companion::civ_closed() {
        return Ok(false);
    }
    window.show()?;
    if window.is_minimized()? && companion::civ_closed() {
        window.unminimize()?;
    }
    let shown = window.is_visible()? && !window.is_minimized()?;
    if shown {
        set_page_shown(&window, true);
    }
    Ok(shown)
}

fn show_main(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = create_main(&app, false) {
                eprintln!("[window] {error}");
            }
        });
        return;
    };
    set_page_shown(&window, true);
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

#[cfg(windows)]
static STARTED: AtomicBool = AtomicBool::new(false);

fn main() {
    #[cfg(windows)]
    if std::env::args_os()
        .skip(1)
        .eq([std::ffi::OsString::from("--uninstall-integrations")])
    {
        startup::uninstall();
        return;
    }
    #[cfg(windows)]
    if let Some(code) = companion::import::run(std::env::args_os().skip(1)) {
        std::process::exit(code);
    }
    #[cfg(windows)]
    let quiet = startup::asked_quiet(std::env::args_os());
    #[cfg(windows)]
    let parent = startup::update_parent();
    #[cfg(windows)]
    if parent.is_some_and(|pid| !startup::resume(pid)) {
        return;
    }
    #[cfg(not(windows))]
    let quiet = false;
    #[cfg(windows)]
    let Some(running) = one_app::start(account::APP_ID, quiet) else {
        if quiet && parent.is_some() {
            startup::start_failed();
        }
        return;
    };
    #[cfg(windows)]
    if parent.is_some() {
        let original = std::panic::take_hook();
        let startup_thread = std::thread::current().id();
        std::panic::set_hook(Box::new(move |info| {
            if std::thread::current().id() == startup_thread && !STARTED.load(Ordering::Acquire) {
                startup::start_failed();
            }
            original(info);
        }));
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            #[cfg(windows)]
            if startup::asked_quiet(&args) {
                return;
            }
            show_main(app);
            protocol::dispatch(app, args);
        }))
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Updates::default())
        .plugin(tauri_plugin_notification::init())
        .manage(LocalFiles::default())
        .manage(account::AccountState::default())
        .manage(transport::Transport::default())
        .manage(protocol::Links::default())
        .manage(locale::NativeLocale::default())
        .manage(shutdown::Shutdown::default())
        .manage(companion::SharedMatch::default())
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                // The tray keeps the app and the overlay running; Quit there ends both.
                tauri::WindowEvent::CloseRequested { api, .. }
                    if window.app_handle().tray_by_id("main").is_some() =>
                {
                    api.prevent_close();
                    let _ = window.hide();
                    follow_window(window.app_handle());
                }
                // Minimising and restoring arrive as size changes.
                tauri::WindowEvent::Resized(_)
                | tauri::WindowEvent::Moved(_)
                | tauri::WindowEvent::Focused(true) => {
                    follow_window(window.app_handle());
                }
                tauri::WindowEvent::Destroyed => {
                    shutdown::prepare_exit(window.app_handle().clone(), None);
                }
                _ => {}
            }
        })
        .setup(move |app| {
            if !quiet {
                create_main(app.handle(), false)?;
            }
            #[cfg(windows)]
            running.listen(app.handle().clone(), show_main);
            app.manage(
                companion::Companion::new(app.handle())
                    .map_err(|error| std::io::Error::other(error.code))?,
            );
            companion::ai::settings::setup(app.handle())?;
            companion::start_supervisor(app.handle().clone());
            companion::find_game(app.handle().clone());
            #[cfg(windows)]
            cover::watch(app.handle().clone());
            discord::start(app.handle());
            updates::bind_shutdown(app.handle(), shutdown::prepare_application_update)
                .map_err(|_| std::io::Error::other("Update shutdown is already configured."))?;
            if let Ok(path) = app.path().app_config_dir() {
                if let Ok(saved) = fs::read_to_string(path.join("language.txt")) {
                    *app.state::<locale::NativeLocale>().0.lock().unwrap() = saved;
                }
            }
            let menu = locale::menu(app.handle())?;
            if let Some(icon) = app.default_window_icon().cloned() {
                tauri::tray::TrayIconBuilder::with_id("main")
                    .icon(icon)
                    .tooltip(&app.package_info().name)
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_tray_icon_event(|tray, event| {
                        if let tauri::tray::TrayIconEvent::Click {
                            button: tauri::tray::MouseButton::Left,
                            button_state: tauri::tray::MouseButtonState::Up,
                            ..
                        } = event
                        {
                            show_main(tray.app_handle());
                        }
                    })
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "open" => show_main(app),
                        "overlay" => companion::show_overlay(app.clone()),
                        #[cfg(any(debug_assertions, feature = "devtools"))]
                        "devtools" => {
                            show_main(app);
                            if let Some(window) = app.get_webview_window("main") {
                                window.open_devtools();
                            }
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .build(app)?;
            }
            let saved = app
                .path()
                .app_config_dir()
                .ok()
                .and_then(|v| fs::read_to_string(v.join("save-folder.txt")).ok())
                .map(PathBuf::from)
                .filter(|v| v.is_dir());
            let default = dirs::document_dir()
                .map(|v| v.join("My Games/Sid Meier's Civilization VI/Saves"))
                .filter(|v| v.is_dir());
            *app.state::<LocalFiles>().0.lock().unwrap() = saved.or(default);
            protocol::register(&app.package_info().name)
                .map_err(|_| "Could not register app links")?;
            #[cfg(windows)]
            startup::follow_app();
            protocol::dispatch(app.handle(), std::env::args().skip(1));
            #[cfg(windows)]
            STARTED.store(true, Ordering::Release);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            local_inventory,
            choose_save_folder,
            open_external,
            #[cfg(windows)]
            startup::start_with_windows,
            #[cfg(windows)]
            startup::set_start_with_windows,
            notifications::notification_permission,
            notifications::notification_request_permission,
            notifications::notification_show,
            account::account_session,
            account::account_begin,
            account::account_prepare,
            account::account_sign_out,
            account::account_unlink_steam,
            account::account_cancel,
            discord::discord_snapshot,
            discord::discord_action,
            protocol::current_match_links,
            locale::native_set_locale,
            transport::client_request,
            transport::client_prepare,
            transport::client_cancel,
            transport::client_socket_open,
            transport::client_socket_send,
            transport::client_socket_ack,
            transport::client_socket_close,
            updates::update_status,
            updates::update_check,
            updates::update_download,
            updates::update_cancel,
            updates::update_install,
            companion::ai::settings::ai_tools_state,
            companion::ai::settings::ai_tools_enable,
            companion::ai::settings::ai_tools_copy_setup,
            companion::companion_state,
            companion::analysis::companion_analysis,
            companion::analysis::companion_match_analyses,
            companion::analysis::companion_match_recording,
            companion::analysis::companion_save_requests,
            companion::analysis::companion_send_save,
            companion::companion_preferences,
            companion::companion_enable_capture,
            companion::companion_mod_check,
            companion::companion_choose_source,
            companion::archive::companion_delete_old_copy,
            companion::archive::companion_storage_preview,
            companion::archive::companion_set_storage,
            companion::archive::companion_move_archive,
            companion::archive::companion_cancel_archive_move,
            companion::companion_forget_source,
            companion::companion_export,
            companion::games::companion_games,
            companion::games::companion_game_saves,
            companion::games::companion_analyze_game,
            companion::games::companion_add_game,
            companion::games::companion_export_game,
            companion::games::companion_delete_game,
            companion::companion_cancel_export,
            companion::companion_export_history,
            companion::companion_remove_history,
            companion::companion_discard_history,
            companion::companion_associate,
            companion::automatic_recording::companion_auto_recording,
            companion::automatic_recording::companion_seat_leaders,
            companion::companion_visible_session,
            companion::companion_lobby_changed,
            companion::companion_prepare_approval,
            companion::companion_approve_association,
            companion::companion_upload,
            companion::companion_resume_finished_game,
            companion::companion_upload_recovery,
            companion::companion_recover_upload,
            companion::companion_cancel_upload,
            companion::companion_bge_auto,
            companion::companion_component,
            companion::companion_choose_game,
            companion::companion_game_enable,
            companion::companion_game,
            companion::live_pace,
            companion::companion_set_pace_match,
            overlay::pace_overlay_bounds,
            companion::pace_overlay,
            companion::pace_overlay_auto
        ])
        .build(tauri::generate_context!())
        .expect("Could not start the desktop client")
        .run(|app, event| match event {
            // After a quiet start the overlay can be the only window. Its closing is not Quit.
            tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } if app.get_webview_window("main").is_none() => api.prevent_exit(),
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                #[cfg(windows)]
                if updates::handing_over(app) {
                    api.prevent_exit();
                    return;
                }
                if shutdown::prepare_exit(app.clone(), code) {
                    api.prevent_exit();
                }
            }
            tauri::RunEvent::Exit => {
                shutdown::emergency_stop(app);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn external_links_are_not_a_shell_or_file_opener() {
        for value in [
            "file:///C:/Windows/notepad.exe",
            "https://discord.com.evil.test/",
            "https://evil.test/",
            "javascript:alert(1)",
            "steam://install/289070",
            "https://user@discord.com/",
        ] {
            assert!(!valid_external(value), "{value}");
        }
        assert!(valid_external("steam://joinlobby/289070/123/456"));
        assert!(valid_external("https://discord.com/channels/123/456"));
    }
    #[test]
    fn the_page_changes_only_once_webview2_has_done_it() {
        let page = PageState::new();
        for (wanted, works, calls) in [
            (true, true, 0),
            (false, true, 1),
            (false, true, 0),
            (true, false, 1),
            (true, false, 1),
            (true, true, 1),
            (true, true, 0),
            (false, false, 1),
            (true, true, 1),
        ] {
            let mut called = 0;
            page.wanted.store(wanted, Ordering::SeqCst);
            page.settle(|shown| {
                assert_eq!(shown, wanted);
                called += 1;
                works
            });
            assert_eq!((called, page.settled()), (calls, works));
        }
    }
    #[test]
    fn quick_changes_end_in_the_last_one() {
        let page = PageState::new();
        let mut calls = vec![];
        for shown in [false, true, false] {
            page.wanted.store(shown, Ordering::SeqCst);
        }
        for _ in 0..3 {
            page.settle(|shown| {
                calls.push(shown);
                true
            });
        }
        assert_eq!(calls, [false]);

        page.wanted.store(true, Ordering::SeqCst);
        page.settle(|shown| {
            page.wanted.store(false, Ordering::SeqCst);
            calls.push(shown);
            true
        });
        assert_eq!(calls, [false, true, false]);
        assert!(page.settled());
    }
    #[test]
    fn saves_only() {
        assert!(is_save(Path::new("AutoSave.Civ6Save")));
        assert!(!is_save(Path::new("secret.txt")));
    }
    #[test]
    fn save_inventory_keeps_newest_after_more_than_five_hundred_entries() {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).unwrap();
        let root = std::env::temp_dir().join(format!(
            "civup-save-inventory-{}",
            u64::from_le_bytes(random)
        ));
        fs::create_dir(&root).unwrap();
        for index in 0..510u64 {
            let file = fs::File::create(root.join(format!("save-{index:04}.Civ6Save"))).unwrap();
            file.set_times(fs::FileTimes::new().set_modified(
                std::time::UNIX_EPOCH + std::time::Duration::from_secs(1000 + index),
            ))
            .unwrap();
        }
        let (saves, truncated) = collect_saves(&root);
        assert!(truncated);
        assert_eq!(saves.len(), 500);
        assert_eq!(saves.first().unwrap().modified_at, 1509);
        assert_eq!(saves.last().unwrap().modified_at, 1010);
        assert!(saves
            .windows(2)
            .all(|pair| pair[0].modified_at >= pair[1].modified_at));
        fs::remove_dir_all(root).unwrap();
    }
}
