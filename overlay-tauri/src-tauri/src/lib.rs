pub mod hit_test;
mod win32_overlay;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hit_test::{should_capture_cursor, HitRect};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

const HIT_PADDING_PX: f64 = 6.0;
const HIT_TICK_MS: u64 = 30;

#[derive(Default)]
struct HitTestState {
    rects: Vec<HitRect>,
    dragging: bool,
}

struct SharedHitState(Arc<Mutex<HitTestState>>);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BridgeConfig {
    port: u16,
    token: String,
    pid: Option<u32>,
}

#[tauri::command]
fn update_hit_rects(
    state: State<'_, SharedHitState>,
    rects: Vec<HitRect>,
    dragging: Option<bool>,
) {
    if let Ok(mut guard) = state.0.lock() {
        guard.rects = rects;
        if let Some(d) = dragging {
            guard.dragging = d;
        }
    }
}

#[tauri::command]
fn set_dragging(state: State<'_, SharedHitState>, dragging: bool) {
    if let Ok(mut guard) = state.0.lock() {
        guard.dragging = dragging;
    }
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

#[tauri::command]
fn read_bridge_config() -> Option<BridgeConfig> {
    if let Some(path) = bridge_config_path() {
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(cfg) = serde_json::from_str::<BridgeConfig>(&raw) {
                if cfg.port > 0 && !cfg.token.is_empty() {
                    return Some(cfg);
                }
            }
        }
    }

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

    None
}

#[tauri::command]
fn focus_orca_window() -> bool {
    win32_overlay::bring_orca_to_foreground()
}

#[tauri::command]
fn shutdown_overlay(app: AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared_hit = Arc::new(Mutex::new(HitTestState::default()));
    let hit_for_thread = Arc::clone(&shared_hit);

    tauri::Builder::default()
        .manage(SharedHitState(shared_hit))
        .invoke_handler(tauri::generate_handler![
            update_hit_rects,
            set_dragging,
            read_bridge_config,
            focus_orca_window,
            shutdown_overlay,
        ])
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_ignore_cursor_events(true);

                #[cfg(target_os = "windows")]
                {
                    if let Ok(hwnd) = window.hwnd() {
                        win32_overlay::configure_no_activate_overlay(hwnd.0);
                        let _ = win32_overlay::position_to_primary_work_area(hwnd.0);

                        let hwnd_addr = hwnd.0 as usize;
                        let win_clone = window.clone();
                        std::thread::spawn(move || {
                            let mut last_capturing = false;
                            loop {
                                std::thread::sleep(Duration::from_millis(HIT_TICK_MS));
                                let raw_ptr = hwnd_addr as *mut std::ffi::c_void;
                                let Some((rel_x, rel_y)) =
                                    win32_overlay::cursor_pos_relative_to_window(raw_ptr)
                                else {
                                    continue;
                                };
                                let scale = win_clone.scale_factor().unwrap_or(1.0).max(0.5);
                                let lx = (rel_x as f64) / scale;
                                let ly = (rel_y as f64) / scale;

                                let should_capture = match hit_for_thread.lock() {
                                    Ok(guard) => should_capture_cursor(
                                        lx,
                                        ly,
                                        &guard.rects,
                                        guard.dragging,
                                        HIT_PADDING_PX,
                                    ),
                                    Err(_) => false,
                                };

                                if should_capture != last_capturing {
                                    if win_clone.set_ignore_cursor_events(!should_capture).is_ok() {
                                        last_capturing = should_capture;
                                    }
                                }
                            }
                        });
                    }
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Orca Liquid Glass overlay");
}
