# Orca Liquid Glass Notify

Global Windows desktop notification overlay for Orca coding agents, bot `needs-you` items, and automations.

## Modules

- `orca-plugin/`: Orca Manifest v2 `trusted-worker` bridge plugin (`id: "liquid-notify"`) with a `127.0.0.1` authenticated HTTP + SSE bridge, default-`Off` on-demand status bar toggle (`Liquid Notify: Off` -> `Starting...` -> `On`), 4s invisible handshake + circuit breaker (never auto-restarts on failure), and bundled `resources\bin\orca.exe` CLI resolution with `ELECTRON_RUN_AS_NODE` stripped.
- `overlay-tauri/`: Tauri v2 + React 19 + Tailwind CSS v4 + Liquid Glass UI v3.4 strictly bounded small transparent window (`<= 400x480` logical px, single-window inward growth from outer corner, `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` + `WM_MOUSEACTIVATE -> MA_NOACTIVATE`, zero full-screen overlay, zero click-through polling), system tray menu, right-click context menu, `Ctrl+Shift+Alt+Q` global emergency exit hotkey, `GlassToaster(gather={false})`, and hidden `--smoke-test` offline self-check.

## Verification

### Orca Plugin (`orca-plugin/`)
```powershell
cd orca-plugin
npx tsc -p . --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin inspect . --json
```

### Desktop Overlay (`overlay-tauri/`)
```powershell
cd overlay-tauri
npx tsc --noEmit
cd src-tauri; cargo test; cd ..
npx tauri build --no-bundle
.\src-tauri\target\release\orca-liquid-overlay.exe --smoke-test
```

## Loading in Orca

```powershell
orca plugin dev load "C:\dev\orca-liquid-notify\orca-plugin" --json
```

Review the requested capabilities (`agent:read`, `workspace:read`, `workspace:write`, `terminal:read`, `trusted-worker`) and approve with the `--approve ap1-...` command printed by Orca.
