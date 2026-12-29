//! Only one of CivUp and CivUp Dev runs: both would show an overlay and save each game twice.
//! A second start of the same app is left to the single instance plugin.
use std::time::{Duration, Instant};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::Threading::{
        CreateEventW, CreateMutexW, OpenEventW, OpenMutexW, ReleaseMutex, SetEvent,
        WaitForSingleObject, EVENT_MODIFY_STATE, INFINITE, SYNCHRONIZATION_SYNCHRONIZE,
    },
    UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, MessageBoxW, ASFW_ANY, MB_ICONWARNING, MB_SETFOREGROUND,
    },
};

const APPS: [(&str, &str); 2] = [
    ("app.civup.desktop", "CivUp"),
    ("app.civup.desktop.dev", "CivUp Dev"),
];
/// A quit gives clean-up five seconds before it exits anyway.
const QUIT_WAIT: Duration = Duration::from_secs(8);

/// Marks this app as running for as long as it is held.
pub struct Running {
    mutex: usize,
    show: usize,
}

impl Drop for Running {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.mutex as HANDLE);
            CloseHandle(self.show as HANDLE);
        }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// A message before there is any window to show it in.
pub fn tell(title: &str, message: &str) {
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide(message).as_ptr(),
            wide(title).as_ptr(),
            MB_ICONWARNING | MB_SETFOREGROUND,
        );
    }
}

/// None when the other app is still running after `wait`. Unless quiet, it is asked to show itself.
fn claim(apps: [&str; 2], own: &str, wait: Duration, quiet: bool) -> Option<Running> {
    let other = apps.into_iter().find(|id| *id != own)?;
    let until = Instant::now() + wait;
    let mut asked = quiet;
    loop {
        unsafe {
            // Held around the check and the create, so that two starts can't both find nothing.
            let lock = CreateMutexW(
                std::ptr::null(),
                0,
                wide(&format!("{}.start", apps[0])).as_ptr(),
            );
            WaitForSingleObject(lock, INFINITE);
            let name = wide(&format!("{other}.running"));
            let running = OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, name.as_ptr());
            let claimed = running.is_null().then(|| {
                // The event first, so that whoever sees the mutex can signal it.
                let show = wide(&format!("{own}.show"));
                let show = CreateEventW(std::ptr::null(), 0, 0, show.as_ptr());
                let mutex = wide(&format!("{own}.running"));
                Running {
                    mutex: CreateMutexW(std::ptr::null(), 0, mutex.as_ptr()) as usize,
                    show: show as usize,
                }
            });
            if !running.is_null() {
                CloseHandle(running);
            }
            ReleaseMutex(lock);
            CloseHandle(lock);
            if claimed.is_some() {
                return claimed;
            }
            if !asked {
                asked = true;
                let name = wide(&format!("{other}.show"));
                let show = OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr());
                if !show.is_null() {
                    AllowSetForegroundWindow(ASFW_ANY);
                    SetEvent(show);
                    CloseHandle(show);
                }
            }
        }
        if Instant::now() >= until {
            return None;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

// The single-instance plugin exits on an existing mutex even if its window is unresponsive.
pub fn can_resume(id: &str) -> bool {
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_FILE_NOT_FOUND},
        UI::WindowsAndMessaging::{FindWindowW, SendMessageTimeoutW, SMTO_ABORTIFHUNG, WM_NULL},
    };
    let mutex = wide(&format!("{id}-sim"));
    let class = wide(&format!("{id}-sic"));
    let title = wide(&format!("{id}-siw"));
    unsafe {
        let instance = OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, mutex.as_ptr());
        if instance.is_null() {
            return GetLastError() == ERROR_FILE_NOT_FOUND;
        }
        CloseHandle(instance);
        let window = FindWindowW(class.as_ptr(), title.as_ptr());
        !window.is_null()
            && SendMessageTimeoutW(
                window,
                WM_NULL,
                0,
                0,
                SMTO_ABORTIFHUNG,
                2000,
                std::ptr::null_mut(),
            ) != 0
    }
}

/// Claims this app's place among CivUp's two, or says why it can't start.
pub fn start(own: &str, quiet: bool) -> Option<Running> {
    // A start with Windows gives way to the other app without a word.
    let wait = if quiet { Duration::ZERO } else { QUIT_WAIT };
    let running = claim(APPS.map(|(id, _)| id), own, wait, quiet);
    if running.is_none() && !quiet {
        let name = |mine| {
            let found = APPS.iter().find(|(id, _)| (*id == own) == mine);
            found.map_or("CivUp", |(_, name)| name)
        };
        let (this, other) = (name(true), name(false));
        tell(
            this,
            &format!("{other} is still running. Close it, then open {this}."),
        );
    }
    running
}

impl Running {
    pub fn listen(self, app: tauri::AppHandle, show: fn(&tauri::AppHandle)) {
        std::thread::spawn(move || {
            // The whole value, or only the handle is kept and the rest is dropped here.
            let running = self;
            while unsafe { WaitForSingleObject(running.show as HANDLE, INFINITE) } == 0 {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || show(&handle));
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    fn names(test: &str) -> [String; 2] {
        ["live", "dev"].map(|app| format!("app.civup.{test}-{app}-{}", std::process::id()))
    }
    const NOW: Duration = Duration::ZERO;

    #[test]
    fn an_instance_lock_without_a_responsive_window_is_not_a_healthy_restart() {
        let id = &names("recovery")[0];
        assert!(can_resume(id));
        unsafe {
            let mutex = CreateMutexW(std::ptr::null(), 0, wide(&format!("{id}-sim")).as_ptr());
            assert!(!mutex.is_null());
            assert!(!can_resume(id));
            CloseHandle(mutex);
        }
        assert!(can_resume(id));
    }
    #[test]
    fn the_second_app_signals_the_first_and_does_not_start() {
        let names = names("second");
        let apps = [names[0].as_str(), names[1].as_str()];
        let first = claim(apps, apps[0], NOW, false).expect("Nothing else is running");
        assert!(claim(apps, apps[1], NOW, true).is_none());
        assert_ne!(
            unsafe { WaitForSingleObject(first.show as HANDLE, 0) },
            0,
            "a quiet start shows nothing"
        );
        assert!(claim(apps, apps[1], NOW, false).is_none());
        assert_eq!(unsafe { WaitForSingleObject(first.show as HANDLE, 0) }, 0);
        // A second start of the same app goes on to the single instance plugin.
        assert!(claim(apps, apps[0], NOW, false).is_some());
    }

    #[test]
    fn the_second_app_starts_once_the_first_has_quit() {
        let names = names("quit");
        let apps = [names[0].as_str(), names[1].as_str()];
        let first = claim(apps, apps[0], NOW, false).expect("Nothing else is running");
        std::thread::scope(|scope| {
            let second =
                scope.spawn(|| claim(apps, apps[1], Duration::from_secs(30), false).is_some());
            std::thread::sleep(Duration::from_millis(300));
            assert!(!second.is_finished());
            drop(first);
            assert!(second.join().unwrap());
        });
    }

    #[test]
    fn of_two_apps_started_at_once_only_one_runs() {
        let names = names("race");
        let apps = [names[0].as_str(), names[1].as_str()];
        for _ in 0..200 {
            let ready = Barrier::new(2);
            let held = std::thread::scope(|scope| {
                apps.map(|own| {
                    let ready = &ready;
                    scope.spawn(move || {
                        ready.wait();
                        claim(apps, own, NOW, false)
                    })
                })
                .map(|start| start.join().unwrap())
            });
            assert_eq!(held.iter().flatten().count(), 1);
        }
    }
}
