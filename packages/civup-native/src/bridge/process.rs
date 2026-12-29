use super::{BridgeError, BridgeResult};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct ProcessIdentity {
    pub pid: u32,
    pub created_100ns: u64,
    pub executable: PathBuf,
}
impl ProcessIdentity {
    pub fn created_ms(&self) -> u64 {
        self.created_100ns.saturating_sub(116_444_736_000_000_000) / 10_000
    }
}
pub(super) trait ProcessVerifier: Send {
    fn inspect(&self, pid: u32, trusted: &Path) -> BridgeResult<ProcessIdentity>;
    fn foreground(&self, _expected: &ProcessIdentity) -> Option<bool> {
        None
    }
}
#[derive(Default)]
pub(super) struct WindowsProcessVerifier {
    #[cfg(windows)]
    last: std::sync::Mutex<Option<VerifiedProcess>>,
}
#[cfg(windows)]
struct VerifiedProcess {
    identity: ProcessIdentity,
    handle: ProcessHandle,
}
// Windows kernel handles are transferable between threads. Store the opaque
// handle value, not a Rust pointer; no unsafe Send/Sync implementation is needed.
#[cfg(windows)]
struct ProcessHandle(usize);
#[cfg(windows)]
impl Drop for ProcessHandle {
    fn drop(&mut self) {
        #[link(name = "kernel32")]
        extern "system" {
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        unsafe {
            CloseHandle(self.0 as *mut _);
        }
    }
}
impl ProcessVerifier for WindowsProcessVerifier {
    #[cfg(not(windows))]
    fn inspect(&self, _pid: u32, _trusted: &Path) -> BridgeResult<ProcessIdentity> {
        Err(BridgeError::Unsupported)
    }
    #[cfg(windows)]
    fn inspect(&self, pid: u32, trusted: &Path) -> BridgeResult<ProcessIdentity> {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStringExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
            fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
            fn CompareStringOrdinal(
                a: *const u16,
                a_len: i32,
                b: *const u16,
                b_len: i32,
                ignore_case: i32,
            ) -> i32;
            fn GetProcessTimes(
                handle: *mut c_void,
                created: *mut u64,
                exit: *mut u64,
                kernel: *mut u64,
                user: *mut u64,
            ) -> i32;
            fn QueryFullProcessImageNameW(
                handle: *mut c_void,
                flags: u32,
                name: *mut u16,
                size: *mut u32,
            ) -> i32;
        }
        let raw = unsafe { OpenProcess(0x101000, 0, pid) };
        if raw.is_null() {
            let e = std::io::Error::last_os_error();
            return Err(if matches!(e.raw_os_error(), Some(87 | 1168)) {
                BridgeError::ProcessGone
            } else {
                BridgeError::Io(e)
            });
        }
        let h = ProcessHandle(raw as usize);
        match unsafe { WaitForSingleObject(h.0 as *mut _, 0) } {
            0 => return Err(BridgeError::ProcessGone),
            258 => {}
            _ => return Err(std::io::Error::last_os_error().into()),
        }
        let (mut created, mut exit, mut kernel, mut user) = (0, 0, 0, 0);
        if unsafe {
            GetProcessTimes(
                h.0 as *mut _,
                &mut created,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        let mut name = [0u16; 32768];
        let mut len = name.len() as u32;
        if unsafe { QueryFullProcessImageNameW(h.0 as *mut _, 0, name.as_mut_ptr(), &mut len) } == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        let path = std::fs::canonicalize(PathBuf::from(std::ffi::OsString::from_wide(
            &name[..len as usize],
        )))?;
        use std::os::windows::ffi::OsStrExt;
        let actual: Vec<u16> = path.as_os_str().encode_wide().collect();
        let expected: Vec<u16> = trusted.as_os_str().encode_wide().collect();
        if unsafe {
            CompareStringOrdinal(
                actual.as_ptr(),
                actual.len() as i32,
                expected.as_ptr(),
                expected.len() as i32,
                1,
            )
        } != 2
        {
            return Err(BridgeError::UntrustedProcess);
        }
        let identity = ProcessIdentity {
            pid,
            created_100ns: created,
            executable: path,
        };
        if let Ok(mut last) = self.last.lock() {
            *last = Some(VerifiedProcess {
                identity: identity.clone(),
                handle: h,
            });
        }
        Ok(identity)
    }
    #[cfg(windows)]
    fn foreground(&self, expected: &ProcessIdentity) -> Option<bool> {
        use std::ffi::c_void;
        #[link(name = "user32")]
        extern "system" {
            fn GetForegroundWindow() -> *mut c_void;
            fn GetWindowThreadProcessId(window: *mut c_void, pid: *mut u32) -> u32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        }
        let last = self.last.lock().ok()?;
        let verified = last.as_ref()?;
        if &verified.identity != expected {
            return None;
        }
        let handle = verified.handle.0 as *mut c_void;
        if unsafe { WaitForSingleObject(handle, 0) } != 258 {
            return None;
        }
        let window = unsafe { GetForegroundWindow() };
        if window.is_null() {
            return None;
        }
        let mut pid = 0;
        if unsafe { GetWindowThreadProcessId(window, &mut pid) } == 0 || pid == 0 {
            return None;
        }
        if unsafe { WaitForSingleObject(handle, 0) } != 258 {
            return None;
        }
        Some(pid == expected.pid)
    }
}
