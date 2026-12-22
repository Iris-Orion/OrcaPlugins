#[cfg(target_os = "windows")]
use std::ffi::c_void;

#[cfg(target_os = "windows")]
use windows_sys::Win32::{
    Foundation::{BOOL, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::{
        BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC,
        GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, ReleaseDC, SelectObject,
        SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HALFTONE, MONITORINFO, MONITOR_DEFAULTTONEAREST, SRCCOPY,
    },
    UI::{
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
            MOD_SHIFT, VK_LBUTTON, VK_RBUTTON,
        },
        Shell::{DefSubclassProc, SetWindowSubclass},
        WindowsAndMessaging::{
            EnumWindows, GetCursorPos, GetForegroundWindow, GetMessageW, GetSystemMetrics,
            GetWindowLongPtrW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW, IsIconic,
            IsWindowVisible, SetForegroundWindow, SetWindowDisplayAffinity, SetWindowLongPtrW,
            SetWindowPos, ShowWindow, SystemParametersInfoW, GWL_EXSTYLE, HWND_TOPMOST,
            MA_NOACTIVATE, MSG, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
            SM_YVIRTUALSCREEN, SPI_GETWORKAREA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, WDA_EXCLUDEFROMCAPTURE, WM_HOTKEY,
            WM_MOUSEACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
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
        let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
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

#[cfg(target_os = "windows")]
fn monitor_work_area_from_hmonitor(hmon: isize) -> Option<(i32, i32, i32, i32)> {
    if hmon == 0 {
        return None;
    }
    unsafe {
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(hmon as *mut c_void, &mut info) == 0 {
            return None;
        }
        let r = info.rcWork;
        let width = (r.right - r.left).max(320);
        let height = (r.bottom - r.top).max(240);
        Some((r.left, r.top, width, height))
    }
}

#[cfg(target_os = "windows")]
pub fn get_monitor_work_area_for_window(hwnd_raw: *mut c_void) -> Option<(i32, i32, i32, i32)> {
    let hwnd = hwnd_raw as HWND;
    unsafe {
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        monitor_work_area_from_hmonitor(hmon as isize)
    }
}

#[cfg(target_os = "windows")]
pub fn get_monitor_work_area_for_point(phys_x: i32, phys_y: i32) -> Option<(i32, i32, i32, i32)> {
    unsafe {
        let hmon = MonitorFromPoint(POINT { x: phys_x, y: phys_y }, MONITOR_DEFAULTTONEAREST);
        monitor_work_area_from_hmonitor(hmon as isize)
    }
}

#[cfg(target_os = "windows")]
pub fn get_virtual_screen_bounds_physical() -> (i32, i32, i32, i32) {
    unsafe {
        let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(320);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(240);
        (left, top, width, height)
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

/// Captures the real Windows desktop pixels directly behind `hwnd` as downsampled RGBA8.
/// Because `WDA_EXCLUDEFROMCAPTURE` is set on `hwnd`, the overlay itself is excluded cleanly
/// with zero flicker.
#[cfg(target_os = "windows")]
pub fn capture_window_backdrop_rgba(
    hwnd_raw: *mut c_void,
    max_dim: i32,
) -> Option<(u32, u32, Vec<u8>)> {
    let hwnd = hwnd_raw as HWND;
    unsafe {
        let mut wr = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetWindowRect(hwnd, &mut wr) == 0 {
            return None;
        }
        let src_w = (wr.right - wr.left).max(1);
        let src_h = (wr.bottom - wr.top).max(1);
        let cap = max_dim.max(32);
        let (dst_w, dst_h) = if src_w <= cap && src_h <= cap {
            (src_w, src_h)
        } else if src_w >= src_h {
            (cap, ((src_h as f64 * cap as f64) / src_w as f64).round().max(1.0) as i32)
        } else {
            (((src_w as f64 * cap as f64) / src_h as f64).round().max(1.0) as i32, cap)
        };

        let screen_dc = GetDC(std::ptr::null_mut());
        if screen_dc.is_null() {
            return None;
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return None;
        }

        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = dst_w;
        bmi.bmiHeader.biHeight = -dst_h; // top-down DIB
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        let hbm = CreateDIBSection(
            mem_dc,
            &bmi,
            DIB_RGB_COLORS,
            &mut bits_ptr,
            std::ptr::null_mut(),
            0,
        );
        if hbm.is_null() || bits_ptr.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return None;
        }

        let old_obj = SelectObject(mem_dc, hbm);
        let blt_ok = if dst_w == src_w && dst_h == src_h {
            BitBlt(mem_dc, 0, 0, dst_w, dst_h, screen_dc, wr.left, wr.top, SRCCOPY) != 0
        } else {
            SetStretchBltMode(mem_dc, HALFTONE);
            StretchBlt(
                mem_dc,
                0,
                0,
                dst_w,
                dst_h,
                screen_dc,
                wr.left,
                wr.top,
                src_w,
                src_h,
                SRCCOPY,
            ) != 0
        };

        let mut out = if blt_ok {
            let byte_len = (dst_w as usize) * (dst_h as usize) * 4;
            let src_slice = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len);
            let mut rgba = vec![0u8; byte_len];
            // Convert BGRA -> RGBA with full alpha
            for (dst_px, src_px) in rgba.chunks_exact_mut(4).zip(src_slice.chunks_exact(4)) {
                dst_px[0] = src_px[2];
                dst_px[1] = src_px[1];
                dst_px[2] = src_px[0];
                dst_px[3] = 255;
            }
            Some(rgba)
        } else {
            None
        };

        SelectObject(mem_dc, old_obj);
        DeleteObject(hbm);
        DeleteDC(mem_dc);
        ReleaseDC(std::ptr::null_mut(), screen_dc);

        out.take().map(|rgba| (dst_w as u32, dst_h as u32, rgba))
    }
}

#[cfg(not(target_os = "windows"))]
pub fn capture_window_backdrop_rgba(
    _hwnd_raw: *mut c_void,
    _max_dim: i32,
) -> Option<(u32, u32, Vec<u8>)> {
    None
}

/// Smoothly drags a `WS_EX_NOACTIVATE` window across all monitors at ~120Hz using global
/// `GetCursorPos` and `GetAsyncKeyState(VK_LBUTTON)`, never losing capture and never stealing
/// focus. Clamps cleanly into the target monitor's work area upon release.
#[cfg(target_os = "windows")]
pub fn run_native_window_drag(hwnd_raw: *mut c_void) -> Option<(i32, i32, i32, i32)> {
    let hwnd = hwnd_raw as HWND;
    unsafe {
        let mut start_pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut start_pt) == 0 {
            return None;
        }
        let mut wr = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetWindowRect(hwnd, &mut wr) == 0 {
            return None;
        }
        let win_w = (wr.right - wr.left).max(1);
        let win_h = (wr.bottom - wr.top).max(1);
        let (vs_l, vs_t, vs_w, vs_h) = get_virtual_screen_bounds_physical();
        let vs_min_x = vs_l;
        let vs_max_x = (vs_l + vs_w - win_w).max(vs_min_x);
        let vs_min_y = vs_t;
        let vs_max_y = (vs_t + vs_h - win_h).max(vs_min_y);

        let mut cur_x = wr.left;
        let mut cur_y = wr.top;

        while (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0 {
            let mut pt = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut pt) != 0 {
                let next_x = (wr.left + (pt.x - start_pt.x)).clamp(vs_min_x, vs_max_x);
                let next_y = (wr.top + (pt.y - start_pt.y)).clamp(vs_min_y, vs_max_y);
                if next_x != cur_x || next_y != cur_y {
                    cur_x = next_x;
                    cur_y = next_y;
                    let _ = SetWindowPos(
                        hwnd,
                        HWND_TOPMOST,
                        cur_x,
                        cur_y,
                        0,
                        0,
                        SWP_NOSIZE | SWP_NOACTIVATE,
                    );
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(8));
        }

        // Snap final release position inside the nearest monitor's work area so the capsule
        // never lands in a dead zone between monitors of different heights or behind a taskbar.
        let center_x = cur_x + win_w / 2;
        let center_y = cur_y + win_h / 2;
        if let Some((wa_l, wa_t, wa_w, wa_h)) = get_monitor_work_area_for_point(center_x, center_y)
        {
            let clamped_x = cur_x.clamp(wa_l, (wa_l + wa_w - win_w).max(wa_l));
            let clamped_y = cur_y.clamp(wa_t, (wa_t + wa_h - win_h).max(wa_t));
            if clamped_x != cur_x || clamped_y != cur_y {
                cur_x = clamped_x;
                cur_y = clamped_y;
                let _ = SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    cur_x,
                    cur_y,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
        }

        Some((cur_x, cur_y, win_w, win_h))
    }
}

#[cfg(not(target_os = "windows"))]
pub fn run_native_window_drag(_hwnd_raw: *mut c_void) -> Option<(i32, i32, i32, i32)> {
    None
}

/// Watches for a mouse button press (left or right) outside `hwnd` while `active` is true,
/// then invokes `on_outside_click` and exits. Runs at 60Hz only while a surface is open.
#[cfg(target_os = "windows")]
pub fn spawn_outside_click_watcher<F>(
    hwnd_raw: *mut c_void,
    active: std::sync::Arc<std::sync::atomic::AtomicBool>,
    on_outside_click: F,
) where
    F: FnOnce() + Send + 'static,
{
    let hwnd_addr = hwnd_raw as usize;
    std::thread::spawn(move || unsafe {
        let hwnd = hwnd_addr as HWND;
        let mut prev_l = (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0;
        let mut prev_r = (GetAsyncKeyState(VK_RBUTTON as i32) as u16 & 0x8000) != 0;

        while active.load(std::sync::atomic::Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(16));
            if !active.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            let cur_l = (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0;
            let cur_r = (GetAsyncKeyState(VK_RBUTTON as i32) as u16 & 0x8000) != 0;
            let pressed_now = (cur_l && !prev_l) || (cur_r && !prev_r);
            prev_l = cur_l;
            prev_r = cur_r;

            if pressed_now {
                let mut pt = POINT { x: 0, y: 0 };
                let mut wr = RECT {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                };
                if GetCursorPos(&mut pt) != 0 && GetWindowRect(hwnd, &mut wr) != 0 {
                    let inside =
                        pt.x >= wr.left && pt.x <= wr.right && pt.y >= wr.top && pt.y <= wr.bottom;
                    if !inside {
                        active.store(false, std::sync::atomic::Ordering::SeqCst);
                        on_outside_click();
                        break;
                    }
                }
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
pub fn spawn_outside_click_watcher<F>(
    _hwnd_raw: *mut c_void,
    _active: std::sync::Arc<std::sync::atomic::AtomicBool>,
    _on_outside_click: F,
) where
    F: FnOnce() + Send + 'static,
{
}

#[cfg(target_os = "windows")]
pub fn is_orca_foreground() -> bool {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return false;
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return false;
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if copied <= 0 {
            return false;
        }
        let title = String::from_utf16_lossy(&buf[..copied as usize]).to_lowercase();
        title.contains("orca") && !title.contains("liquid glass notify")
    }
}

#[cfg(not(target_os = "windows"))]
pub fn is_orca_foreground() -> bool {
    false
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
