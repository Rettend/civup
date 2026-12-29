//! Non-consuming Windows background down/up hooks. No keyboard logging: only
//! the configured virtual key's pressed bit survives the callback.
#[cfg(all(windows, feature = "discord-social"))]
use std::sync::atomic::AtomicU32;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
#[derive(Default)]
pub struct KeyState {
    // Key identity, pressed bit and lock state are one CAS transaction. A hook
    // that read an old binding must retry against the new key before writing.
    binding: AtomicU64,
    safety_release: AtomicBool,
    available: AtomicBool,
    stopping: AtomicBool,
    #[cfg(all(windows, feature = "discord-social"))]
    thread_id: AtomicU32,
}
impl KeyState {
    const PRESSED: u64 = 1 << 32;
    const LOCKED: u64 = 1 << 33;
    pub fn configure(&self, key: u32) {
        let _ = self
            .binding
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |old| {
                Some((old & Self::LOCKED) | u64::from(key))
            });
        self.safety_release.store(true, Ordering::Release);
    }
    pub fn release(&self) {
        self.binding.fetch_and(!Self::PRESSED, Ordering::AcqRel);
        self.safety_release.store(true, Ordering::Release);
    }
    pub fn take_safety_release(&self) -> bool {
        self.safety_release.swap(false, Ordering::AcqRel)
    }
    pub fn pressed(&self) -> bool {
        self.available.load(Ordering::Acquire)
            && self.binding.load(Ordering::Acquire) & (Self::PRESSED | Self::LOCKED)
                == Self::PRESSED
    }
    pub fn available(&self) -> bool {
        self.available.load(Ordering::Acquire)
    }
    pub fn locked(&self) -> bool {
        self.binding.load(Ordering::Acquire) & Self::LOCKED != 0
    }
    #[cfg(any(test, all(windows, feature = "discord-social")))]
    fn transition(&self, key: u32, down: bool) {
        let _ = self
            .binding
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |old| {
                (old as u32 == key).then_some(if down && old & Self::LOCKED == 0 {
                    old | Self::PRESSED
                } else {
                    old & !Self::PRESSED
                })
            });
    }
    #[cfg(any(test, all(windows, feature = "discord-social")))]
    fn lock(&self, locked: bool) {
        let _ = self
            .binding
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |old| {
                Some(
                    (old & !(Self::PRESSED | Self::LOCKED)) | if locked { Self::LOCKED } else { 0 },
                )
            });
        self.safety_release.store(true, Ordering::Release);
    }
}
pub fn mouse_button(key: u32) -> bool {
    matches!(key, 1 | 2 | 4..=6)
}
pub struct Ptt {
    pub state: Arc<KeyState>,
    pub mouse: bool,
    #[cfg(all(windows, feature = "discord-social"))]
    thread: Option<std::thread::JoinHandle<()>>,
    #[cfg(all(windows, feature = "discord-social"))]
    thread_id: u32,
}
impl Ptt {
    pub fn start(key: u32) -> Self {
        let state = Arc::new(KeyState::default());
        state.configure(key);
        let mouse = mouse_button(key);
        #[cfg(all(windows, feature = "discord-social"))]
        {
            let cloned = state.clone();
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            let thread = std::thread::Builder::new()
                .name("voice-key".into())
                .spawn(move || windows::run(cloned, mouse, tx))
                .ok();
            let thread_id = rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap_or(0);
            Self {
                state,
                mouse,
                thread,
                thread_id,
            }
        }
        #[cfg(not(all(windows, feature = "discord-social")))]
        Self { state, mouse }
    }
}
impl Drop for Ptt {
    fn drop(&mut self) {
        self.state.release();
        self.state.available.store(false, Ordering::Release);
        self.state.stopping.store(true, Ordering::Release);
        #[cfg(all(windows, feature = "discord-social"))]
        {
            let id = if self.thread_id != 0 {
                self.thread_id
            } else {
                self.state.thread_id.load(Ordering::Acquire)
            };
            if id != 0 {
                unsafe {
                    windows_sys::Win32::UI::WindowsAndMessaging::PostThreadMessageW(
                        id,
                        windows_sys::Win32::UI::WindowsAndMessaging::WM_QUIT,
                        0,
                        0,
                    );
                }
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
}
#[cfg(all(windows, feature = "discord-social"))]
mod windows {
    use super::*;
    use std::{
        ptr,
        sync::{mpsc::SyncSender, Mutex, OnceLock},
    };
    use windows_sys::Win32::{
        Foundation::*,
        System::{
            LibraryLoader::GetModuleHandleW, RemoteDesktop::*, Threading::GetCurrentThreadId,
        },
        UI::WindowsAndMessaging::*,
    };
    static STATE: OnceLock<Mutex<Option<Arc<KeyState>>>> = OnceLock::new();
    fn state(f: impl FnOnce(&KeyState)) {
        if let Ok(guard) = STATE.get_or_init(Default::default).lock() {
            if let Some(s) = guard.as_ref() {
                f(s);
            }
        }
    }
    unsafe extern "system" fn keyboard(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
        if code >= 0 {
            let event = &*(l as *const KBDLLHOOKSTRUCT);
            if event.flags & LLKHF_INJECTED == 0 {
                let message = w as u32;
                if matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN | WM_KEYUP | WM_SYSKEYUP) {
                    state(|s| {
                        s.transition(event.vkCode, matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN))
                    });
                }
            }
        }
        CallNextHookEx(ptr::null_mut(), code, w, l)
    }
    unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
        if code >= 0 {
            let event = &*(l as *const MSLLHOOKSTRUCT);
            if event.flags & LLMHF_INJECTED == 0 {
                let (key, down) = match w as u32 {
                    WM_LBUTTONDOWN => (1, true),
                    WM_LBUTTONUP => (1, false),
                    WM_RBUTTONDOWN => (2, true),
                    WM_RBUTTONUP => (2, false),
                    WM_MBUTTONDOWN => (4, true),
                    WM_MBUTTONUP => (4, false),
                    WM_XBUTTONDOWN | WM_XBUTTONUP => (
                        if event.mouseData >> 16 == 1 { 5 } else { 6 },
                        w as u32 == WM_XBUTTONDOWN,
                    ),
                    _ => (0, false),
                };
                if key != 0 {
                    state(|s| s.transition(key, down));
                }
            }
        }
        CallNextHookEx(ptr::null_mut(), code, w, l)
    }
    unsafe extern "system" fn window(hwnd: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        if message == WM_WTSSESSION_CHANGE {
            if w as u32 == WTS_SESSION_LOCK {
                state(|s| s.lock(true));
            } else if w as u32 == WTS_SESSION_UNLOCK {
                state(|s| s.lock(false));
            }
        } else if message == WM_POWERBROADCAST {
            state(|s| s.release());
        }
        DefWindowProcW(hwnd, message, w, l)
    }
    pub fn run(state: Arc<KeyState>, mouse_key: bool, ready: SyncSender<u32>) {
        unsafe {
            let mut message: MSG = std::mem::zeroed();
            PeekMessageW(&mut message, ptr::null_mut(), 0, 0, PM_NOREMOVE); // Create queue before publishing thread ID.
            let id = GetCurrentThreadId();
            state.thread_id.store(id, Ordering::Release);
            let Ok(mut guard) = STATE.get_or_init(Default::default).lock() else {
                return;
            };
            if guard.is_some() {
                let _ = ready.send(0);
                return;
            }
            *guard = Some(state.clone());
            drop(guard);
            let module = GetModuleHandleW(ptr::null());
            let name: Vec<u16> = "CivUpVoiceKeyRelease\0".encode_utf16().collect();
            let class = WNDCLASSW {
                lpfnWndProc: Some(window),
                hInstance: module,
                lpszClassName: name.as_ptr(),
                ..std::mem::zeroed()
            };
            RegisterClassW(&class);
            let hwnd = CreateWindowExW(
                0,
                name.as_ptr(),
                name.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                // Unshown top-level window: message-only windows do not receive
                // WM_POWERBROADCAST. Never set WS_VISIBLE or call ShowWindow.
                ptr::null_mut(),
                ptr::null_mut(),
                module,
                ptr::null(),
            );
            let registered = !hwnd.is_null()
                && WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) != 0;
            let hook = if mouse_key {
                SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), module, 0)
            } else {
                SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), module, 0)
            };
            state
                .available
                .store(registered && !hook.is_null(), Ordering::Release);
            let _ = ready.send(id);
            if state.available() && !state.stopping.load(Ordering::Acquire) {
                while GetMessageW(&mut message, ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
            state.release();
            state.available.store(false, Ordering::Release);
            if !hook.is_null() {
                UnhookWindowsHookEx(hook);
            }
            if registered {
                WTSUnRegisterSessionNotification(hwnd);
            }
            if !hwnd.is_null() {
                DestroyWindow(hwnd);
            }
            if let Ok(mut guard) = STATE.get_or_init(Default::default).lock() {
                *guard = None;
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_transition_that_read_the_old_binding_must_retry_after_reconfiguration() {
        let state = KeyState::default();
        state.available.store(true, Ordering::Release);
        state.configure(0x56);
        let old = state.binding.load(Ordering::Acquire);
        state.configure(0x42);
        assert!(state
            .binding
            .compare_exchange(
                old,
                old | KeyState::PRESSED,
                Ordering::AcqRel,
                Ordering::Acquire
            )
            .is_err());
        state.transition(0x56, true);
        state.transition(0x56, false);
        assert!(!state.pressed());
    }
    #[test]
    fn old_key_transition_overlapping_rebind_cannot_press_new_binding() {
        let state = Arc::new(KeyState::default());
        state.available.store(true, Ordering::Release);
        for _ in 0..1000 {
            state.configure(0x56);
            std::thread::scope(|scope| {
                scope.spawn(|| state.transition(0x56, true));
                state.configure(0x42);
            });
            state.transition(0x56, false);
            assert!(!state.pressed());
        }
    }
    #[test]
    fn power_release_is_owner_visible_even_when_suspend_and_resume_precede_poll() {
        let state = KeyState::default();
        state.available.store(true, Ordering::Release);
        state.configure(5);
        assert!(state.take_safety_release());
        state.transition(5, true);
        state.release(); // WM_POWERBROADCAST on suspend and resume uses this path.
        state.release();
        assert!(!state.pressed());
        assert!(state.take_safety_release());
        assert!(!state.take_safety_release());
    }
    #[test]
    fn mouse_up_lock_reconfigure_and_shutdown_release_transmission() {
        let s = KeyState::default();
        s.available.store(true, Ordering::Release);
        s.configure(5);
        s.transition(5, true);
        assert!(s.pressed());
        s.transition(5, false);
        assert!(!s.pressed());
        s.transition(5, true);
        s.lock(true);
        assert!(!s.pressed());
        s.transition(5, true);
        assert!(!s.pressed());
        s.lock(false);
        assert!(!s.pressed());
        s.transition(5, true);
        s.configure(6);
        assert!(!s.pressed());
        s.transition(6, true);
        assert!(s.pressed());
        s.release();
        assert!(!s.pressed());
    }
}
