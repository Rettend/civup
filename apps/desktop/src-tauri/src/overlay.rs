//! The pace window over Civ. Clicks go through to the game except on its header and comparison switch.
use tauri::Manager;

const LABEL: &str = "pace";
const WIDTH: f64 = 300.0;
const HEIGHT: f64 = 246.0;
const HEADER: f64 = 42.0;
const NEAR: i32 = 150;
const SETTLED: std::time::Duration = std::time::Duration::from_millis(500);
const FILE: &str = "pace-overlay.json";
/// Keeps the page see-through from its first frame.
const CLEAR: &str = "new MutationObserver((_, seen) => {
  if (!document.documentElement) return
  document.documentElement.classList.add('pace-window')
  seen.disconnect()
}).observe(document, { childList: true })";

#[derive(Clone, Copy, serde::Deserialize)]
pub struct Bounds {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

impl Bounds {
    fn valid(self) -> bool {
        0.0 <= self.left
            && self.left < self.right
            && self.right <= WIDTH
            && HEADER <= self.top
            && self.top < self.bottom
            && self.bottom <= HEIGHT
    }
    fn contains(self, cursor: (i32, i32), origin: (i32, i32), scale: f64) -> bool {
        let x = (f64::from(cursor.0) - f64::from(origin.0)) / scale;
        let y = (f64::from(cursor.1) - f64::from(origin.1)) / scale;
        (self.left..self.right).contains(&x) && (self.top..self.bottom).contains(&y)
    }
}

static SWITCH: std::sync::Mutex<Option<Bounds>> = std::sync::Mutex::new(None);

fn set_switch(bounds: Option<Bounds>) {
    *SWITCH.lock().unwrap_or_else(|e| e.into_inner()) = bounds;
}

#[tauri::command]
pub fn pace_overlay_bounds(window: tauri::WebviewWindow, bounds: Option<Bounds>) -> Result<(), ()> {
    if window.label() != LABEL {
        return Err(());
    }
    if bounds.is_some_and(|b| !b.valid()) {
        set_switch(None);
        return Err(());
    }
    set_switch(bounds);
    Ok(())
}

#[test]
fn the_switch_uses_logical_client_coordinates() {
    let b = Bounds {
        left: 157.25,
        top: 201.0,
        right: 287.0,
        bottom: 233.0,
    };
    assert!(b.valid());
    assert!(!Bounds { top: f64::NAN, ..b }.valid());
    assert!(!Bounds { right: 301.0, ..b }.valid());
    assert!(!Bounds { bottom: 200.0, ..b }.valid());
    let over = |x, y| b.contains((x, y), (-600, 10), 2.0);
    assert!(!over(-286, 412));
    assert!(over(-285, 412));
    assert!(over(-27, 475));
    assert!(!over(-26, 475));
    assert!(!over(-27, 476));
}
pub fn open(app: &tauri::AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(LABEL).is_some() {
        return Ok(());
    }
    set_switch(None);
    let mut builder =
        tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App("pace-overlay".into()))
            .title("Pace")
            .initialization_script(CLEAR)
            .inner_size(WIDTH, HEIGHT)
            .resizable(false)
            .decorations(false)
            .shadow(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .focusable(false);
    // The two windows share the page's storage.
    if let Some(data) = crate::account::webview_dir(app) {
        builder = builder.data_directory(data);
    }
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let size = monitor.size().to_logical::<f64>(monitor.scale_factor());
        builder = builder.position((size.width - WIDTH - 16.0).max(0.0), 96.0);
    }
    let window = builder.build()?;
    if let Some((x, y)) = saved(app) {
        window.set_position(tauri::PhysicalPosition::new(x, y))?;
    }
    window.set_ignore_cursor_events(true)?;
    remember_position(&window);
    #[cfg(windows)]
    follow_cursor(window);
    Ok(())
}

pub fn close(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.close();
    }
}

fn file(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    Some(app.path().app_config_dir().ok()?.join(FILE))
}

fn remember_position(window: &tauri::WebviewWindow) {
    let (moved, mut position) = tokio::sync::watch::channel((0, 0));
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            set_switch(None);
        }
        if let tauri::WindowEvent::Moved(at) = event {
            moved.send_replace((at.x, at.y));
        }
    });
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        while position.changed().await.is_ok() {
            while tokio::time::timeout(SETTLED, position.changed())
                .await
                .is_ok_and(|changed| changed.is_ok())
            {}
            let at = *position.borrow();
            if let Some(file) = file(&app) {
                let _ = std::fs::write(file, serde_json::json!(at).to_string());
            }
        }
    });
}

/// Where the player left the window, unless that screen is gone.
fn saved(app: &tauri::AppHandle) -> Option<(i32, i32)> {
    let text = std::fs::read_to_string(file(app)?).ok()?;
    let (x, y) = serde_json::from_str::<(i32, i32)>(&text).ok()?;
    let screens = app.available_monitors().ok()?;
    screens
        .iter()
        .any(|screen| {
            let (at, size) = (screen.position(), screen.size());
            reachable((x, y), (at.x, at.y), (size.width, size.height))
        })
        .then_some((x, y))
}

fn reachable(window: (i32, i32), screen: (i32, i32), size: (u32, u32)) -> bool {
    let within = |at: i32, start: i32, length: u32| {
        let at = i64::from(at) - i64::from(start);
        at >= -100 && at + 100 <= i64::from(length)
    };
    within(window.0, screen.0, size.0) && within(window.1, screen.1, size.1) && window.1 >= screen.1
}

fn on_header(cursor: (i32, i32), window: (i32, i32, i32), scale: f64) -> bool {
    let (left, top, right) = window;
    (left..right).contains(&cursor.0)
        && cursor.1 >= top
        && f64::from(cursor.1 - top) < HEADER * scale
}

/// Windows changes click-through for the whole window.
#[cfg(windows)]
fn follow_cursor(window: tauri::WebviewWindow) {
    use windows_sys::Win32::{
        Foundation::{POINT, RECT},
        UI::{
            HiDpi::GetDpiForWindow,
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON},
            WindowsAndMessaging::{GetCursorPos, GetWindowRect, IsWindow},
        },
    };
    let Ok(handle) = window.hwnd().map(|handle| handle.0 as isize) else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let mut clickable = false;
        let mut wait = 100;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
            let (mut cursor, mut rect) = (POINT { x: 0, y: 0 }, RECT::default());
            let (exists, read, pressed, scale) = unsafe {
                let handle = handle as *mut core::ffi::c_void;
                (
                    IsWindow(handle) != 0,
                    GetWindowRect(handle, &mut rect) != 0 && GetCursorPos(&mut cursor) != 0,
                    GetAsyncKeyState(i32::from(VK_LBUTTON)) < 0,
                    f64::from(GetDpiForWindow(handle)) / 96.0,
                )
            };
            if !exists {
                break;
            }
            let close = (rect.left - NEAR..rect.right + NEAR).contains(&cursor.x)
                && (rect.top - NEAR..rect.bottom + NEAR).contains(&cursor.y);
            wait = if read && close { 30 } else { 100 };
            // A drag that started in Civ or on the header keeps going where it started.
            if !read || pressed {
                continue;
            }
            let over = on_header(
                (cursor.x, cursor.y),
                (rect.left, rect.top, rect.right),
                scale,
            ) || SWITCH.lock().is_ok_and(|bounds| {
                bounds
                    .is_some_and(|b| b.contains((cursor.x, cursor.y), (rect.left, rect.top), scale))
            });
            if over != clickable && window.set_ignore_cursor_events(!over).is_ok() {
                clickable = over;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_header_takes_clicks() {
        let window = (100, 50, 475);
        for (cursor, taken) in [
            ((100, 50), true),
            ((474, 102), true),
            ((475, 60), false),
            ((99, 60), false),
            ((200, 49), false),
            ((200, 103), false),
        ] {
            assert_eq!(on_header(cursor, window, 1.25), taken, "{cursor:?}");
        }
    }

    #[test]
    fn a_window_left_on_a_missing_screen_opens_in_the_usual_place() {
        let screen = ((0, 0), (2560, 1440));
        assert!(reachable((79, 503), screen.0, screen.1));
        assert!(reachable((-60, 0), screen.0, screen.1));
        for lost in [(2600, 100), (100, 1400), (-400, 100), (100, -20)] {
            assert!(!reachable(lost, screen.0, screen.1), "{lost:?}");
        }
    }
}
