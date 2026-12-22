#[cfg(target_os = "windows")]
use std::ffi::c_void;

#[cfg(target_os = "windows")]
use windows_sys::Win32::{
    Foundation::{BOOL, HWND, LPARAM, LRESULT, RECT, WPARAM},
    UI::{
        Input::KeyboardAndMouse::{
            RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT,
        },
        Shell::{DefSubclassProc, SetWindowSubclass},
        WindowsAndMessaging::{
            EnumWindows, GetMessageW, GetWindowLongPtrW, GetWindowTextLengthW, GetWindowTextW,
            IsIconic, IsWindowVisible, SetForegroundWindow, SetWindowLongPtrW, SetWindowPos,
            ShowWindow, SystemParametersInfoW, GWL_EXSTYLE, HWND_TOPMOST, MA_NOACTIVATE, MSG,
            SPI_GETWORKAREA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_SHOWWINDOW, SW_RESTORE, WM_HOTKEY, WM_MOUSEACTIVATE, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        },
    },
};

#[cfg(target_os = "windows")]
const EMERGENCY_HOTKEY_ID: i32 = 1;
#[cfg(target_os = "windows")]
const VK_Q: u32 = 0x51;

#[cfg(target_os = "windows")]
unsafe extern "system" fn no_activate_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _uid_subclass: usize,
    _dw_ref_data: usize,
) -> LRESULT {
    if msg == WM_MOUSEACTIVATE {
        return MA_NOACTIVATE as LRESULT;
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

#[cfg(target_os = "windows")]
pub fn configure_no_activate_overlay(hwnd_raw: *mut c_void) {
    let hwnd = hwnd_raw as HWND;
    unsafe {
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let desired = ex_style
            | (WS_EX_NOACTIVATE as isize)
            | (WS_EX_TOOLWINDOW as isize)
            | (WS_EX_TOPMOST as isize);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired);
        let _ = SetWindowSubclass(hwnd, Some(no_activate_subclass_proc), 1, 0);
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    }
}

#[cfg(target_os = "windows")]
pub fn get_primary_work_area_physical() -> Option<(i32, i32, i32, i32)> {
    unsafe {
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let ok = SystemParametersInfoW(
            SPI_GETWORKAREA,
            0,
            &mut rect as *mut RECT as *mut c_void,
            0,
        );
        if ok == 0 {
            return None;
        }
        let width = (rect.right - rect.left).max(320);
        let height = (rect.bottom - rect.top).max(240);
        Some((rect.left, rect.top, width, height))
    }
}

/// Atomically moves and resizes the small overlay HWND via a single Win32 `SetWindowPos` call
/// with `SWP_NOACTIVATE` (optionally showing without activating when `show` is true).
#[cfg(target_os = "windows")]
pub fn set_window_bounds_atomic(
    hwnd_raw: *mut c_void,
    phys_x: i32,
    phys_y: i32,
    phys_w: i32,
    phys_h: i32,
    show: bool,
) -> bool {
    let hwnd = hwnd_raw as HWND;
    let flags = if show {
        SWP_NOACTIVATE | SWP_SHOWWINDOW
    } else {
        SWP_NOACTIVATE
    };
    unsafe {
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            phys_x,
            phys_y,
            phys_w.max(1),
            phys_h.max(1),
            flags,
        ) != 0
    }
}

/// Registers system-wide `Ctrl+Shift+Alt+Q` on a lightweight dedicated thread and runs `on_trigger`
/// when pressed from any focused application.
#[cfg(target_os = "windows")]
pub fn spawn_emergency_hotkey_thread<F>(on_trigger: F)
where
    F: FnOnce() + Send + 'static,
{
    std::thread::spawn(move || unsafe {
        let modifiers = MOD_CONTROL | MOD_SHIFT | MOD_ALT | MOD_NOREPEAT;
        if RegisterHotKey(std::ptr::null_mut(), EMERGENCY_HOTKEY_ID, modifiers, VK_Q) == 0 {
            return;
        }
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            if msg.message == WM_HOTKEY && msg.wParam as i32 == EMERGENCY_HOTKEY_ID {
                let _ = UnregisterHotKey(std::ptr::null_mut(), EMERGENCY_HOTKEY_ID);
                on_trigger();
                break;
            }
        }
        let _ = UnregisterHotKey(std::ptr::null_mut(), EMERGENCY_HOTKEY_ID);
    });
}

#[cfg(target_os = "windows")]
struct FindOrcaState {
    found: HWND,
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn enum_orca_windows(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }
    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return 1;
    }
    let mut buf = vec![0u16; (len + 1) as usize];
    let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
    if copied <= 0 {
        return 1;
    }
    let title = String::from_utf16_lossy(&buf[..copied as usize]);
    let lower = title.to_lowercase();
    if lower.contains("orca") && !lower.contains("liquid glass notify") {
        let state = &mut *(lparam as *mut FindOrcaState);
        state.found = hwnd;
        return 0;
    }
    1
}

#[cfg(target_os = "windows")]
pub fn bring_orca_to_foreground() -> bool {
    unsafe {
        let mut state = FindOrcaState {
            found: std::ptr::null_mut(),
        };
        let _ = EnumWindows(
            Some(enum_orca_windows),
            &mut state as *mut FindOrcaState as LPARAM,
        );
        if state.found.is_null() {
            return false;
        }
        if IsIconic(state.found) != 0 {
            let _ = ShowWindow(state.found, SW_RESTORE);
        }
        SetForegroundWindow(state.found) != 0
    }
}

#[cfg(not(target_os = "windows"))]
pub fn bring_orca_to_foreground() -> bool {
    false
}
