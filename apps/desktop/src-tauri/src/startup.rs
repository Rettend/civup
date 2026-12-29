//! "Start with Windows": the player's Run entry, which Task Manager and Windows settings also switch.
use std::{
    ffi::OsStr,
    io,
    path::Path,
    time::{Duration, Instant},
};
use winreg::{
    enums::{HKEY_CURRENT_USER, KEY_SET_VALUE},
    RegKey, RegValue,
};

use crate::account::{APP_ID, APP_NAME};

/// Windows starts the app with this: tray and recording only, no window.
const QUIET: &str = "--background";
const WINDOWS: &str = r"Software\Microsoft\Windows\CurrentVersion";
const RUN: &str = "Run";
const APPROVED: &str = r"Explorer\StartupApproved\Run";

pub fn asked_quiet(args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> bool {
    args.into_iter().any(|arg| arg.as_ref() == QUIET)
}

const RECOVER_AFTER: Duration = Duration::from_secs(40);
const EXIT_LIMIT: Duration = Duration::from_secs(45);
const PARENT_WAIT: Duration = Duration::from_secs(60);

pub fn start_failed() {
    crate::one_app::tell(
        APP_NAME,
        "CivUp could not start. Open it from the Start menu.",
    );
}

fn wait_for_parent(pid: u32, timeout: Duration) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };
    unsafe {
        let parent = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if parent.is_null() {
            return pid != 0 && GetLastError() == ERROR_INVALID_PARAMETER;
        }
        let result = WaitForSingleObject(parent, timeout.as_millis() as u32);
        CloseHandle(parent);
        result == WAIT_OBJECT_0
    }
}

pub fn update_parent() -> Option<u32> {
    std::env::args_os()
        .nth(1)?
        .to_str()?
        .strip_prefix("--wait-for-update=")?
        .parse()
        .ok()
}

pub fn resume(pid: u32) -> bool {
    if !wait_for_parent(pid, PARENT_WAIT) || !crate::one_app::can_resume(APP_ID) {
        start_failed();
        return false;
    }
    true
}

fn recovery_args(pid: u32, hidden: bool) -> Vec<String> {
    let mut args = vec![format!("--wait-for-update={pid}")];
    if hidden {
        args.push(QUIET.to_owned());
    }
    args
}

fn needs_recovery(ended: std::sync::mpsc::Receiver<()>, wait: Duration) -> bool {
    ended.recv_timeout(wait).is_err()
}

// The updater exits the process on success. A returned or dropped task needs a replacement.
pub fn watch_update(hidden: bool) -> io::Result<std::sync::mpsc::Sender<()>> {
    let exe = tauri::utils::platform::current_exe()?;
    let (active, ended) = std::sync::mpsc::channel();
    let started = Instant::now();
    std::thread::Builder::new().spawn(move || {
        if !needs_recovery(ended, RECOVER_AFTER.saturating_sub(started.elapsed())) {
            return;
        }
        if std::process::Command::new(exe)
            .args(recovery_args(std::process::id(), hidden))
            .spawn()
            .is_err()
        {
            start_failed();
        }
        std::process::exit(1);
    })?;
    // Neither the event loop nor a stuck process exit can extend this deadline.
    if let Err(e) = std::thread::Builder::new().spawn(move || {
        std::thread::sleep(EXIT_LIMIT.saturating_sub(started.elapsed()));
        unsafe {
            use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
            TerminateProcess(GetCurrentProcess(), 1);
        }
    }) {
        let _ = active.send(());
        return Err(e);
    }
    Ok(active)
}

fn command(exe: &Path) -> String {
    format!("\"{}\" {QUIET}", dunce::simplified(exe).display())
}

fn found<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn value(windows: &str, key: &str, name: &str) -> io::Result<Option<RegValue>> {
    let path = format!(r"{windows}\{key}");
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey(path);
    found(key.and_then(|key| key.get_raw_value(name)))
}

fn remove(windows: &str, key: &str, name: &str) -> io::Result<()> {
    let path = format!(r"{windows}\{key}");
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(path, KEY_SET_VALUE);
    found(key.and_then(|key| key.delete_value(name))).map(drop)
}

fn write(windows: &str, name: &str, exe: &Path) -> io::Result<()> {
    let path = format!(r"{windows}\{RUN}");
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(path)?;
    key.set_value(name, &command(exe))
}

fn is_on(windows: &str, name: &str) -> io::Result<bool> {
    if value(windows, RUN, name)?.is_none() {
        return Ok(false);
    }
    // Windows keeps a switched-off entry and marks it here with an odd first byte.
    let mark = value(windows, APPROVED, name)?;
    Ok(mark.is_none_or(|mark| mark.bytes.first().is_none_or(|byte| byte & 1 == 0)))
}

fn switch(windows: &str, name: &str, exe: Option<&Path>) -> io::Result<()> {
    match exe {
        Some(exe) => write(windows, name, exe)?,
        None => remove(windows, RUN, name)?,
    }
    // An old mark would keep a new entry from starting.
    remove(windows, APPROVED, name)
}

/// The entry moves with the app. The player's switch stays as it is.
fn follow(windows: &str, name: &str, exe: &Path) -> io::Result<()> {
    if value(windows, RUN, name)?.is_some() {
        write(windows, name, exe)?;
    }
    Ok(())
}

fn remove_owned(windows: &str, name: &str, exe: &Path) {
    use winreg::enums::KEY_QUERY_VALUE;
    let Ok(run) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(format!(r"{windows}\{RUN}"), KEY_QUERY_VALUE | KEY_SET_VALUE)
    else {
        return;
    };
    if run.get_value::<String, _>(name).ok().as_deref() == Some(command(exe).as_str()) {
        let _ = run.delete_value(name);
    }
}

pub fn uninstall() {
    if APP_ID != "app.civup.desktop" {
        return;
    }
    let Ok(exe) = tauri::utils::platform::current_exe() else {
        return;
    };
    remove_owned(WINDOWS, APP_NAME, &exe);
    crate::protocol::unregister(&exe);
    crate::companion::ai::settings::uninstall(&exe);
}

pub fn follow_app() {
    // A debug build needs the dev server, so it never takes over an entry by itself.
    if cfg!(debug_assertions) {
        return;
    }
    if let Ok(exe) = tauri::utils::platform::current_exe() {
        if let Err(error) = follow(WINDOWS, APP_NAME, &exe) {
            eprintln!("[startup] {error}");
        }
    }
}

#[tauri::command]
pub fn start_with_windows() -> Result<bool, &'static str> {
    is_on(WINDOWS, APP_NAME).map_err(|_| "Could not read the Windows startup setting.")
}

#[tauri::command]
pub fn set_start_with_windows(enabled: bool) -> Result<bool, &'static str> {
    let failed = "Could not change the Windows startup setting.";
    let exe = tauri::utils::platform::current_exe().map_err(|_| failed)?;
    switch(WINDOWS, APP_NAME, enabled.then_some(exe.as_path())).map_err(|_| failed)?;
    start_with_windows()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestKey(String);
    impl Drop for TestKey {
        fn drop(&mut self) {
            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(&self.0);
        }
    }

    #[test]
    fn the_switch_follows_windows_and_the_app() {
        let key = TestKey(format!(
            r"Software\CivUp startup test {}",
            std::process::id()
        ));
        let (windows, name) = (key.0.as_str(), "app.civup.test");
        let first = Path::new(r"C:\A folder\first.exe");
        let second = Path::new(r"\\?\C:\second.exe");
        let entry = || {
            let path = format!(r"{windows}\{RUN}");
            let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey(path);
            key.and_then(|key| key.get_value::<String, _>(name)).ok()
        };
        write(windows, name, first).unwrap();
        remove_owned(windows, name, second);
        assert_eq!(entry(), Some(command(first)));
        remove_owned(windows, name, first);
        assert_eq!(entry(), None);
        let mark = |first: u8| {
            let path = format!(r"{windows}\{APPROVED}");
            let (key, _) = RegKey::predef(HKEY_CURRENT_USER)
                .create_subkey(path)
                .unwrap();
            let mut bytes = vec![0; 12];
            bytes[0] = first;
            let value = RegValue {
                bytes: bytes.into(),
                vtype: winreg::enums::REG_BINARY,
            };
            key.set_raw_value(name, &value).unwrap();
        };

        assert!(!is_on(windows, name).unwrap());
        follow(windows, name, first).unwrap();
        switch(windows, name, None).unwrap();
        assert_eq!(entry(), None, "off stays off");

        switch(windows, name, Some(first)).unwrap();
        assert!(is_on(windows, name).unwrap());
        assert_eq!(entry().unwrap(), r#""C:\A folder\first.exe" --background"#);

        mark(3);
        assert!(!is_on(windows, name).unwrap(), "Task Manager turned it off");
        follow(windows, name, second).unwrap();
        assert_eq!(entry().unwrap(), r#""C:\second.exe" --background"#);
        assert!(!is_on(windows, name).unwrap());
        mark(2);
        assert!(is_on(windows, name).unwrap());

        mark(3);
        switch(windows, name, Some(first)).unwrap();
        assert!(is_on(windows, name).unwrap(), "on in CivUp is on");
        switch(windows, name, None).unwrap();
        assert!(!is_on(windows, name).unwrap());
    }

    #[test]
    fn both_interrupted_and_stalled_shutdown_start_recovery_unless_cancelled_before_shutdown() {
        let (task, ended) = std::sync::mpsc::channel();
        drop(task);
        assert!(needs_recovery(ended, Duration::from_secs(1)));
        let (_stuck, ended) = std::sync::mpsc::channel();
        assert!(needs_recovery(ended, Duration::ZERO));
        let (cancel, ended) = std::sync::mpsc::channel();
        cancel.send(()).unwrap();
        assert!(!needs_recovery(ended, Duration::ZERO));
    }
    #[test]
    fn restart_waits_longer_than_the_shutdown_deadline_and_refuses_a_live_pid() {
        assert!(RECOVER_AFTER < EXIT_LIMIT && EXIT_LIMIT < PARENT_WAIT);
        assert!(!wait_for_parent(std::process::id(), Duration::ZERO));
        assert!(!wait_for_parent(0, Duration::ZERO));
    }
    #[test]
    fn recovery_waits_for_the_old_process_and_only_restores_a_visible_window_if_it_was_open() {
        assert_eq!(
            recovery_args(12, true),
            ["--wait-for-update=12", "--background"]
        );
        assert_eq!(recovery_args(12, false), ["--wait-for-update=12"]);
    }
    #[test]
    fn only_windows_startup_is_quiet() {
        assert!(asked_quiet(["app.exe", "--background"]));
        assert!(!asked_quiet(["app.exe", "civup://match/session-1"]));
    }
}
