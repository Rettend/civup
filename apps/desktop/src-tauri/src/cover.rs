//! While Civ covers the main window, its page rests as it does in the tray.

use std::{
    iter,
    ptr::null_mut,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, WebviewWindow};
use tokio::{sync::Notify, time::timeout};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND, POINT, RECT},
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
    System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::{
        Accessibility::{SetWinEventHook, HWINEVENTHOOK},
        WindowsAndMessaging::{
            GetCursorPos, GetForegroundWindow, GetWindow, GetWindowThreadProcessId,
            EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MOVESIZEEND, EVENT_SYSTEM_MOVESIZESTART,
            GW_HWNDPREV, WINEVENT_OUTOFCONTEXT,
        },
    },
};

/// Switching to Civ and straight back should find the page still drawn.
const SETTLE: Duration = Duration::from_secs(10);
/// The only event for a window moved by a shortcut also fires for every mouse move.
const RECHECK: Duration = Duration::from_secs(1);

static COVERED_SINCE: Mutex<Option<Instant>> = Mutex::new(None);
pub static CHANGED: Notify = Notify::const_new();

/// Must be called on the main thread, whose message loop delivers the events.
pub fn watch(app: AppHandle) {
    for (first, last) in [
        (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
        (EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND),
    ] {
        let flags = WINEVENT_OUTOFCONTEXT;
        unsafe { SetWinEventHook(first, last, null_mut(), Some(changed), 0, 0, flags) };
    }
    tauri::async_runtime::spawn(async move {
        loop {
            next_check().await;
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || super::follow_window(&handle));
        }
    });
}

async fn next_check() {
    // An administrator's window can take over without an event.
    let covered = COVERED_SINCE.lock().unwrap().is_some();
    let failed = !super::PAGE.settled();
    if covered || failed || civ_in_front().is_some() {
        let _ = timeout(RECHECK, CHANGED.notified()).await;
    } else {
        CHANGED.notified().await;
    }
}

unsafe extern "system" fn changed(
    _: HWINEVENTHOOK,
    _: u32,
    _: HWND,
    _: i32,
    _: i32,
    _: u32,
    _: u32,
) {
    *COVERED_SINCE.lock().unwrap() = None;
    CHANGED.notify_one();
}

pub fn covered(window: &WebviewWindow) -> bool {
    let hidden = hidden_by_civ(window).unwrap_or(false);
    rests(&mut COVERED_SINCE.lock().unwrap(), hidden, Instant::now())
}

fn rests(since: &mut Option<Instant>, hidden: bool, now: Instant) -> bool {
    if !hidden {
        *since = None;
        return false;
    }
    now - *since.get_or_insert(now) >= SETTLE
}

fn hidden_by_civ(window: &WebviewWindow) -> Option<bool> {
    let civ = civ_in_front()?;
    let main = window.hwnd().ok()?.0;
    let screens: Vec<RECT> = window
        .available_monitors()
        .ok()?
        .iter()
        .map(|screen| {
            let (at, size) = (screen.position(), screen.size());
            RECT {
                left: at.x,
                top: at.y,
                right: at.x + size.width as i32,
                bottom: at.y + size.height as i32,
            }
        })
        .collect();
    let mut mouse = POINT::default();
    if unsafe { GetCursorPos(&mut mouse) } == 0 {
        return None;
    }
    Some(is_above(civ, main) && hides(frame(civ)?, frame(main)?, &screens, mouse))
}

fn civ_in_front() -> Option<HWND> {
    unsafe {
        let window = GetForegroundWindow();
        let mut pid = 0;
        GetWindowThreadProcessId(window, &mut pid);
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let mut path = [0; 1024];
        let mut length = path.len() as u32;
        let found = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length) != 0;
        CloseHandle(process);
        (found && is_civ(&String::from_utf16_lossy(&path[..length as usize]))).then_some(window)
    }
}

fn is_civ(path: &str) -> bool {
    let name = path.rsplit('\\').next().unwrap_or_default();
    ["CivilizationVI.exe", "CivilizationVI_DX12.exe"]
        .iter()
        .any(|civ| name.eq_ignore_ascii_case(civ))
}

/// A window pinned on top can stay above the one in front.
fn is_above(top: HWND, window: HWND) -> bool {
    iter::successors(Some(window), |below| {
        let next = unsafe { GetWindow(*below, GW_HWNDPREV) };
        (!next.is_null()).then_some(next)
    })
    .skip(1)
    .take(10_000)
    .any(|above| above == top)
}

/// The part of a window that can be seen, without its invisible resize borders.
fn frame(window: HWND) -> Option<RECT> {
    let mut frame = RECT::default();
    let result = unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            (&raw mut frame).cast(),
            size_of::<RECT>() as u32,
        )
    };
    (result == 0).then_some(frame)
}

/// The mouse counts because pointing at the taskbar shows the window while Civ stays in front.
fn hides(civ: RECT, window: RECT, screens: &[RECT], mouse: POINT) -> bool {
    let seen: Vec<RECT> = screens
        .iter()
        .map(|screen| RECT {
            left: window.left.max(screen.left),
            top: window.top.max(screen.top),
            right: window.right.min(screen.right),
            bottom: window.bottom.min(screen.bottom),
        })
        .filter(|part| part.left < part.right && part.top < part.bottom)
        .collect();
    let mouse = RECT {
        left: mouse.x,
        top: mouse.y,
        right: mouse.x + 1,
        bottom: mouse.y + 1,
    };
    !seen.is_empty()
        && seen.iter().chain([&mouse]).all(|part| {
            civ.left <= part.left
                && civ.top <= part.top
                && civ.right >= part.right
                && civ.bottom >= part.bottom
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{ptr::null, sync::atomic::Ordering};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, SetWindowPos, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        WS_POPUP,
    };

    const SCREEN: RECT = rect(0, 0, 1920, 1080);
    const WINDOW: RECT = rect(300, 100, 1674, 982);

    const fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
        RECT {
            left,
            top,
            right,
            bottom,
        }
    }

    fn hides_with_mouse_inside(civ: RECT, window: RECT, screens: &[RECT]) -> bool {
        let mouse = POINT {
            x: (civ.left + civ.right) / 2,
            y: (civ.top + civ.bottom) / 2,
        };
        hides(civ, window, screens, mouse)
    }

    #[test]
    fn civ_must_cover_the_whole_window() {
        for (civ, window, hidden) in [
            (SCREEN, WINDOW, true),
            (SCREEN, rect(0, 0, 1920, 1020), true),
            (rect(0, 0, 1920, 1020), rect(0, 0, 1920, 1020), true),
            (rect(200, 50, 1800, 1000), WINDOW, true),
            (WINDOW, WINDOW, true),
            (rect(301, 100, 1674, 982), WINDOW, false),
            (rect(300, 101, 1674, 982), WINDOW, false),
            (rect(300, 100, 1673, 982), WINDOW, false),
            (rect(300, 100, 1674, 981), WINDOW, false),
            (rect(0, 0, 1280, 720), WINDOW, false),
            (rect(1700, 100, 1900, 900), WINDOW, false),
        ] {
            assert_eq!(
                hides_with_mouse_inside(civ, window, &[SCREEN]),
                hidden,
                "{:?}",
                (civ.left, civ.top, civ.right, civ.bottom)
            );
        }
    }

    #[test]
    fn a_window_on_another_screen_stays_live() {
        let left = rect(-2560, -200, 0, 1240);
        let screens = [SCREEN, left];
        let there = rect(-2000, 0, -700, 900);
        assert!(!hides_with_mouse_inside(SCREEN, there, &screens));
        assert!(hides_with_mouse_inside(left, there, &screens));
        assert!(!hides_with_mouse_inside(left, WINDOW, &screens));
        let across = rect(-500, 100, 800, 900);
        assert!(!hides_with_mouse_inside(SCREEN, across, &screens));
        assert!(!hides_with_mouse_inside(left, across, &screens));
        assert!(hides_with_mouse_inside(SCREEN, across, &[SCREEN]));
    }

    #[test]
    fn only_the_part_on_a_screen_counts() {
        let low = rect(0, 0, 1280, 720);
        assert!(hides_with_mouse_inside(low, WINDOW, &[low]));
        assert!(hides_with_mouse_inside(
            SCREEN,
            rect(-400, 700, 900, 1500),
            &[SCREEN]
        ));
        assert!(!hides_with_mouse_inside(
            SCREEN,
            rect(2200, 100, 3400, 900),
            &[SCREEN]
        ));
        assert!(!hides_with_mouse_inside(SCREEN, WINDOW, &[]));
    }

    #[test]
    fn pointing_outside_civ_keeps_the_window_live() {
        let civ = rect(0, 0, 1920, 1020);
        for (x, y, hidden) in [
            (0, 0, true),
            (1919, 1019, true),
            (900, 1020, false),
            (1920, 500, false),
            (-1, 500, false),
        ] {
            assert_eq!(hides(civ, WINDOW, &[SCREEN], POINT { x, y }), hidden);
        }
    }

    #[test]
    fn rests_after_ten_quiet_seconds_and_wakes_at_once() {
        let start = Instant::now();
        let mut since = None;
        for (second, hidden, resting) in [
            (0, false, false),
            (1, true, false),
            (10, true, false),
            (11, true, true),
            (500, true, true),
            (501, false, false),
            (502, true, false),
            (511, true, false),
            (512, true, true),
        ] {
            let now = start + Duration::from_secs(second);
            assert_eq!(rests(&mut since, hidden, now), resting, "second {second}");
        }
    }

    #[test]
    fn an_event_wakes_a_resting_window() {
        let start = Instant::now();
        *COVERED_SINCE.lock().unwrap() = Some(start);
        unsafe { changed(null_mut(), EVENT_SYSTEM_FOREGROUND, null_mut(), 0, 0, 0, 0) };
        let now = start + SETTLE;
        assert!(!rests(&mut COVERED_SINCE.lock().unwrap(), true, now));
    }

    #[tokio::test]
    async fn a_failed_change_is_tried_again_without_an_event() {
        crate::PAGE.wanted.store(false, Ordering::SeqCst);
        crate::PAGE.settle(|_| false);
        timeout(RECHECK * 5, next_check()).await.unwrap();
        crate::PAGE.settle(|_| true);
        assert!(crate::PAGE.settled());
    }

    #[test]
    fn only_civ_counts() {
        assert!(is_civ(r"D:\Games\Win64Steam\CivilizationVI.exe"));
        assert!(is_civ(r"D:\Games\Win64Steam\civilizationvi_dx12.EXE"));
        assert!(!is_civ(r"D:\CivilizationVI.exe\LaunchPad.exe"));
        assert!(!is_civ(r"D:\Games\NotCivilizationVI.exe"));
        assert!(!is_civ(""));
    }

    #[test]
    fn knows_which_window_is_on_top() {
        unsafe {
            let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let hidden = || {
                CreateWindowExW(
                    0,
                    class.as_ptr(),
                    null(),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    null(),
                )
            };
            let (first, second) = (hidden(), hidden());
            assert!(!first.is_null() && !second.is_null());
            for (top, below) in [(first, second), (second, first)] {
                let keep = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
                SetWindowPos(below, top, 0, 0, 0, 0, keep);
                assert!(is_above(top, below) && !is_above(below, top));
            }
            assert!(!is_above(first, first));
            DestroyWindow(first);
            DestroyWindow(second);
        }
    }
}
