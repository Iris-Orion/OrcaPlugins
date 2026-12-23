pub mod window_bounds;
mod win32_overlay;

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use window_bounds::{clamp_bounds_to_work_area, logical_to_physical, LogicalBounds, WorkArea};

const SMOKE_TEST_TIMEOUT_MS: u64 = 4000;
const HANDSHAKE_SHOW_TIMEOUT_MS: u64 = 3500;
const BRIDGE_CLOSE_TIMEOUT_MS: u64 = 200;

struct LaunchState {
    smoke_test: bool,
    frontend_ready: Arc<AtomicBool>,
}

#[derive(Default)]
struct BoundsCoalescer {
    pending: Mutex<Option<LogicalBounds>>,
    scheduled: AtomicBool,
    last_physical: Mutex<Option<(i32, i32, i32, i32)>>,
}

struct OutsideClickState {
    active: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BridgeConfig {
    port: u16,
    token: String,
    pid: Option<u32>,
}

fn bridge_config_path() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("ORCA_LIQUID_BRIDGE_FILE") {
        if !custom.trim().is_empty() {
            return Some(PathBuf::from(custom));
        }
    }
    std::env::var("LOCALAPPDATA")
        .ok()
        .map(|base| PathBuf::from(base).join("orca-liquid-notify").join("bridge.json"))
}

fn load_bridge_config() -> Option<BridgeConfig> {
    if let (Ok(port_str), Ok(token)) = (
        std::env::var("ORCA_LIQUID_BRIDGE_PORT"),
        std::env::var("ORCA_LIQUID_BRIDGE_TOKEN"),
    ) {
        if let Ok(port) = port_str.parse::<u16>() {
            if port > 0 && !token.is_empty() {
                return Some(BridgeConfig {
                    port,
                    token,
                    pid: None,
                });
            }
        }
    }

    if let Some(path) = bridge_config_path() {
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(cfg) = serde_json::from_str::<BridgeConfig>(&raw) {
                if cfg.port > 0 && !cfg.token.is_empty() {
                    return Some(cfg);
                }
            }
        }
    }

    None
}

/// Sends a best-effort `POST /action/overlay-closed` (<= 250ms total timeout) to the local
/// plugin bridge so the status bar immediately reflects `Off`, then returns.
fn notify_bridge_closed_best_effort() {
    let Some(cfg) = load_bridge_config() else {
        return;
    };
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), cfg.port);
    let timeout = Duration::from_millis(BRIDGE_CLOSE_TIMEOUT_MS);
    if let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) {
        let _ = stream.set_write_timeout(Some(timeout));
        let _ = stream.set_read_timeout(Some(timeout));
        let req = format!(
            "POST /action/overlay-closed HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
            cfg.port, cfg.token
        );
        if stream.write_all(req.as_bytes()).is_ok() {
            let _ = stream.flush();
            let mut buf = [0u8; 256];
            let _ = stream.read(&mut buf);
        }
    }
}

fn hard_exit_now() -> ! {
    notify_bridge_closed_best_effort();
    std::process::exit(0);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DragResult {
    bounds: LogicalBounds,
    work_area: WorkArea,
}

fn resolve_work_area_for_point(
    window: &WebviewWindow,
    logical_point: Option<(f64, f64)>,
) -> WorkArea {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);

    #[cfg(target_os = "windows")]
    {
        let phys_rect = if let Some((lx, ly)) = logical_point {
            let px = (lx * scale).round() as i32;
            let py = (ly * scale).round() as i32;
            win32_overlay::get_monitor_work_area_for_point(px, py)
        } else if let Ok(hwnd) = window.hwnd() {
            win32_overlay::get_monitor_work_area_for_window(hwnd.0)
        } else {
            None
        }
        .or_else(win32_overlay::get_primary_work_area_physical);

        if let Some((left, top, width, height)) = phys_rect {
            return WorkArea {
                x: (left as f64) / scale,
                y: (top as f64) / scale,
                width: (width as f64) / scale,
                height: (height as f64) / scale,
                scale_factor: scale,
            };
        }
    }

    if let Ok(Some(monitor)) = window.primary_monitor() {
        let wa = monitor.work_area();
        return WorkArea {
            x: (wa.position.x as f64) / scale,
            y: (wa.position.y as f64) / scale,
            width: (wa.size.width as f64) / scale,
            height: (wa.size.height as f64) / scale,
            scale_factor: scale,
        };
    }

    WorkArea {
        x: 0.0,
        y: 0.0,
        width: 1920.0,
        height: 1040.0,
        scale_factor: scale,
    }
}

fn resolve_primary_work_area(window: &WebviewWindow) -> WorkArea {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);

    #[cfg(target_os = "windows")]
    if let Some((left, top, width, height)) = win32_overlay::get_primary_work_area_physical() {
        return WorkArea {
            x: (left as f64) / scale,
            y: (top as f64) / scale,
            width: (width as f64) / scale,
            height: (height as f64) / scale,
            scale_factor: scale,
        };
    }

    resolve_work_area_for_point(window, None)
}

fn apply_clamped_window_bounds(
    window: &WebviewWindow,
    requested: LogicalBounds,
    show: bool,
) -> LogicalBounds {
    let center = (
        requested.x + requested.width * 0.5,
        requested.y + requested.height * 0.5,
    );
    let wa = resolve_work_area_for_point(window, Some(center));
    let clamped = clamp_bounds_to_work_area(requested, wa);
    let (phys_x, phys_y, phys_w, phys_h) = logical_to_physical(clamped, wa.scale_factor);

    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = window.hwnd() {
        win32_overlay::set_window_bounds_atomic(hwnd.0, phys_x, phys_y, phys_w, phys_h, show);
        return clamped;
    }

    let _ = window.set_size(tauri::PhysicalSize::new(phys_w as u32, phys_h as u32));
    let _ = window.set_position(tauri::PhysicalPosition::new(phys_x, phys_y));
    if show {
        let _ = window.show();
    }
    clamped
}

#[tauri::command]
fn is_smoke_test(state: State<'_, LaunchState>) -> bool {
    state.smoke_test
}

#[tauri::command]
fn get_work_area(window: WebviewWindow, x: Option<f64>, y: Option<f64>) -> WorkArea {
    match (x, y) {
        (Some(lx), Some(ly)) if lx.is_finite() && ly.is_finite() => {
            resolve_work_area_for_point(&window, Some((lx, ly)))
        }
        _ => resolve_primary_work_area(&window),
    }
}

#[tauri::command]
async fn set_window_bounds(
    app: AppHandle,
    window: WebviewWindow,
    coalescer: State<'_, Arc<BoundsCoalescer>>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<LogicalBounds, String> {
    let center = (x + width * 0.5, y + height * 0.5);
    let wa = resolve_work_area_for_point(&window, Some(center));
    let clamped = clamp_bounds_to_work_area(
        LogicalBounds {
            x,
            y,
            width,
            height,
        },
        wa,
    );

    if let Ok(mut guard) = coalescer.pending.lock() {
        *guard = Some(clamped);
    }

    if !coalescer.scheduled.swap(true, Ordering::SeqCst) {
        let coalescer_clone = Arc::clone(coalescer.inner());
        let win_clone = window.clone();
        let _ = app.run_on_main_thread(move || {
            loop {
                let next = coalescer_clone
                    .pending
                    .lock()
                    .ok()
                    .and_then(|mut g| g.take());
                let Some(bounds) = next else {
                    coalescer_clone.scheduled.store(false, Ordering::SeqCst);
                    let recheck = coalescer_clone
                        .pending
                        .lock()
                        .ok()
                        .map(|g| g.is_some())
                        .unwrap_or(false);
                    if recheck && !coalescer_clone.scheduled.swap(true, Ordering::SeqCst) {
                        continue;
                    }
                    break;
                };

                let c = (
                    bounds.x + bounds.width * 0.5,
                    bounds.y + bounds.height * 0.5,
                );
                let wa_now = resolve_work_area_for_point(&win_clone, Some(c));
                let phys = logical_to_physical(bounds, wa_now.scale_factor);
                let should_apply = coalescer_clone
                    .last_physical
                    .lock()
                    .ok()
                    .map(|mut last| {
                        if *last == Some(phys) {
                            false
                        } else {
                            *last = Some(phys);
                            true
                        }
                    })
                    .unwrap_or(true);

                if should_apply {
                    #[cfg(target_os = "windows")]
                    if let Ok(hwnd) = win_clone.hwnd() {
                        win32_overlay::set_window_bounds_atomic(
                            hwnd.0, phys.0, phys.1, phys.2, phys.3, false,
                        );
                        continue;
                    }
                    let _ = win_clone.set_size(tauri::PhysicalSize::new(
                        phys.2 as u32,
                        phys.3 as u32,
                    ));
                    let _ = win_clone.set_position(tauri::PhysicalPosition::new(phys.0, phys.1));
                }
            }
        });
    }

    Ok(clamped)
}

#[tauri::command]
fn frontend_ready(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, LaunchState>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
) -> bool {
    state.frontend_ready.store(true, Ordering::SeqCst);

    if state.smoke_test {
        println!("SMOKE_TEST_OK");
        let _ = std::io::stdout().flush();
        app.exit(0);
        return true;
    }

    let target_pt = match (x, y) {
        (Some(lx), Some(ly)) if lx.is_finite() && ly.is_finite() => Some((lx, ly)),
        _ => None,
    };
    let wa = if target_pt.is_some() {
        resolve_work_area_for_point(&window, target_pt)
    } else {
        resolve_primary_work_area(&window)
    };
    let default_w = width.unwrap_or(28.0);
    let default_h = height.unwrap_or(28.0);
    let initial = LogicalBounds {
        x: x.unwrap_or(wa.x + wa.width - default_w - 24.0),
        y: y.unwrap_or(wa.y + 18.0),
        width: default_w,
        height: default_h,
    };
    apply_clamped_window_bounds(&window, initial, true);
    true
}

#[tauri::command]
fn read_bridge_config() -> Option<BridgeConfig> {
    load_bridge_config()
}

#[tauri::command]
async fn capture_backdrop(window: WebviewWindow) -> Result<tauri::ipc::Response, String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd_addr = window
            .hwnd()
            .map(|h| h.0 as usize)
            .map_err(|e| format!("hwnd failed: {e}"))?;
        let captured = tauri::async_runtime::spawn_blocking(move || {
            win32_overlay::capture_window_backdrop_rgba(hwnd_addr as *mut std::ffi::c_void, 256)
        })
        .await
        .map_err(|e| format!("capture task join failed: {e}"))?;

        if let Some((w, h, rgba)) = captured {
            let mut buf = Vec::with_capacity(8 + rgba.len());
            buf.extend_from_slice(&w.to_le_bytes());
            buf.extend_from_slice(&h.to_le_bytes());
            buf.extend_from_slice(&rgba);
            return Ok(tauri::ipc::Response::new(buf));
        }
        return Ok(tauri::ipc::Response::new(Vec::<u8>::new()));
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
        Ok(tauri::ipc::Response::new(Vec::<u8>::new()))
    }
}

#[tauri::command]
async fn start_capsule_drag(
    window: WebviewWindow,
    coalescer: State<'_, Arc<BoundsCoalescer>>,
) -> Result<Option<DragResult>, String> {
    #[cfg(target_os = "windows")]
    {
        let hwnd_addr = window
            .hwnd()
            .map(|h| h.0 as usize)
            .map_err(|e| format!("hwnd failed: {e}"))?;
        let final_phys = tauri::async_runtime::spawn_blocking(move || {
            win32_overlay::run_native_window_drag(hwnd_addr as *mut std::ffi::c_void)
        })
        .await
        .map_err(|e| format!("drag task join failed: {e}"))?;

        if let Some((px, py, pw, ph)) = final_phys {
            if let Ok(mut last) = coalescer.last_physical.lock() {
                *last = Some((px, py, pw, ph));
            }
            // Query scale factor AFTER drag finishes in case the window moved to a monitor with different DPI.
            let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
            let center_x = px + pw / 2;
            let center_y = py + ph / 2;
            let wa_phys = win32_overlay::get_monitor_work_area_for_point(center_x, center_y)
                .or_else(win32_overlay::get_primary_work_area_physical)
                .unwrap_or((0, 0, 1920, 1040));
            let work_area = WorkArea {
                x: (wa_phys.0 as f64) / scale,
                y: (wa_phys.1 as f64) / scale,
                width: (wa_phys.2 as f64) / scale,
                height: (wa_phys.3 as f64) / scale,
                scale_factor: scale,
            };
            let bounds = LogicalBounds {
                x: (px as f64 / scale).round(),
                y: (py as f64 / scale).round(),
                width: (pw as f64 / scale).round(),
                height: (ph as f64 / scale).round(),
            };
            return Ok(Some(DragResult { bounds, work_area }));
        }
        return Ok(None);
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, coalescer);
        Ok(None)
    }
}

#[tauri::command]
fn set_surface_open(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, OutsideClickState>,
    open: bool,
) {
    if !open {
        state.active.store(false, Ordering::SeqCst);
        return;
    }
    if state.active.swap(true, Ordering::SeqCst) {
        return;
    }
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = window.hwnd() {
        let active_clone = Arc::clone(&state.active);
        let app_clone = app.clone();
        win32_overlay::spawn_outside_click_watcher(hwnd.0, active_clone, move || {
            let _ = app_clone.emit("outside-click", ());
        });
    }
}

#[tauri::command]
fn is_orca_foreground() -> bool {
    win32_overlay::is_orca_foreground()
}

#[tauri::command]
fn focus_orca_window() -> bool {
    win32_overlay::bring_orca_to_foreground()
}

#[tauri::command]
fn hard_exit_overlay() {
    hard_exit_now();
}

#[tauri::command]
fn shutdown_overlay(app: AppHandle) {
    app.exit(0);
}

fn is_allowed_navigation(url: &tauri::Url) -> bool {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or("");
    if url.as_str() == "about:blank" {
        return true;
    }
    if scheme == "tauri" && host == "localhost" {
        return true;
    }
    if (scheme == "http" || scheme == "https") && host == "tauri.localhost" {
        return true;
    }
    #[cfg(debug_assertions)]
    if scheme == "http" && host == "127.0.0.1" && url.port() == Some(1420) {
        return true;
    }
    false
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let smoke_test = std::env::args().any(|arg| arg == "--smoke-test");
    let frontend_ready_flag = Arc::new(AtomicBool::new(false));
    let ready_for_watchdog = Arc::clone(&frontend_ready_flag);

    let nav_guard = tauri::plugin::Builder::<tauri::Wry, ()>::new("nav-guard")
        .on_navigation(|_webview, url| is_allowed_navigation(url))
        .build();

    let bounds_coalescer = Arc::new(BoundsCoalescer::default());

    tauri::Builder::default()
        .plugin(nav_guard)
        .manage(bounds_coalescer)
        .manage(OutsideClickState {
            active: Arc::new(AtomicBool::new(false)),
        })
        .manage(LaunchState {
            smoke_test,
            frontend_ready: frontend_ready_flag,
        })
        .invoke_handler(tauri::generate_handler![
            is_smoke_test,
            get_work_area,
            set_window_bounds,
            frontend_ready,
            read_bridge_config,
            capture_backdrop,
            start_capsule_drag,
            set_surface_open,
            is_orca_foreground,
            focus_orca_window,
            hard_exit_overlay,
            shutdown_overlay,
        ])
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                // Small bounded window keeps normal cursor input; outside pixels are outside the HWND.
                let _ = window.set_ignore_cursor_events(false);

                #[cfg(target_os = "windows")]
                if let Ok(hwnd) = window.hwnd() {
                    win32_overlay::configure_no_activate_overlay(hwnd.0);
                }
            }

            // Watchdog guarantees invisible failure if React / handshake never completes.
            std::thread::spawn(move || {
                let wait_ms = if smoke_test {
                    SMOKE_TEST_TIMEOUT_MS
                } else {
                    HANDSHAKE_SHOW_TIMEOUT_MS
                };
                std::thread::sleep(Duration::from_millis(wait_ms));
                if !ready_for_watchdog.load(Ordering::SeqCst) {
                    if smoke_test {
                        eprintln!("SMOKE_TEST_TIMEOUT");
                        let _ = std::io::stderr().flush();
                    }
                    std::process::exit(1);
                }
            });

            if !smoke_test {
                // 1. System tray icon with native menu items
                let toggle_item = MenuItem::with_id(
                    app,
                    "toggle-panel",
                    "展开 / 收起通知面板",
                    true,
                    None::<&str>,
                )?;
                let mute_item = MenuItem::with_id(
                    app,
                    "toggle-mute",
                    "切换弹窗静音",
                    true,
                    None::<&str>,
                )?;
                let remote_item = MenuItem::with_id(
                    app,
                    "toggle-remote",
                    "显示 / 隐藏远程服务器",
                    true,
                    None::<&str>,
                )?;
                let reset_item = MenuItem::with_id(
                    app,
                    "reset-position",
                    "重置回主屏右上角",
                    true,
                    None::<&str>,
                )?;
                let quit_item = MenuItem::with_id(
                    app,
                    "quit",
                    "立即退出悬浮窗 (Ctrl+Shift+Alt+Q)",
                    true,
                    None::<&str>,
                )?;

                let menu = Menu::with_items(
                    app,
                    &[&toggle_item, &remote_item, &mute_item, &reset_item, &quit_item],
                )?;

                let mut tray_builder = TrayIconBuilder::with_id("orca-liquid-tray")
                    .menu(&menu)
                    .tooltip("Orca Liquid Glass Notify (Ctrl+Shift+Alt+Q 强制退出)")
                    .show_menu_on_left_click(true)
                    .on_menu_event(|app_handle, event| match event.id.as_ref() {
                        "toggle-panel" => {
                            let _ = app_handle.emit("tray-toggle-panel", ());
                        }
                        "toggle-remote" => {
                            let _ = app_handle.emit("tray-toggle-remote", ());
                        }
                        "toggle-mute" => {
                            let _ = app_handle.emit("tray-toggle-mute", ());
                        }
                        "reset-position" => {
                            let _ = app_handle.emit("tray-reset-position", ());
                        }
                        "quit" => {
                            hard_exit_now();
                        }
                        _ => {}
                    });

                if let Some(icon) = app.default_window_icon() {
                    tray_builder = tray_builder.icon(icon.clone());
                }
                let _tray = tray_builder.build(app)?;

                // 2. Global emergency hotkey: Ctrl+Shift+Alt+Q
                #[cfg(target_os = "windows")]
                win32_overlay::spawn_emergency_hotkey_thread(|| {
                    hard_exit_now();
                });
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Orca Liquid Glass overlay");
}
