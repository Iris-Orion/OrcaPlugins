# Orca Liquid Glass Notify

Global Windows desktop notification overlay for Orca coding agents, bot `needs-you` items, and automations.

## Modules

- `orca-plugin/`: Orca Manifest v2 `trusted-worker` bridge plugin (`id: "liquid-notify"`) with a `127.0.0.1` authenticated HTTP + SSE bridge, status bar keepalive item, workspace/agent event aggregation, bot `needs-you` and automation polling, and overlay lifecycle management.
- `overlay-tauri/`: Tauri v2 + React 19 + Tailwind CSS v4 + Liquid Glass UI v3.4 transparent frameless desktop overlay with `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` + `WM_MOUSEACTIVATE` non-focus-stealing behavior, Win32 30ms selective click-through hit-testing, draggable horizontal/vertical auto-orienting capsule with idle micro-dot mode, NIPPON COLORS status tinting, and `GlassToaster(gather={false})` critical alerts.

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
npm run build
cd src-tauri
cargo test
cargo build --release
```

## Loading in Orca

```powershell
orca plugin dev load "C:\dev\orca-liquid-notify\orca-plugin" --json
```

Review the requested capabilities (`agent:read`, `workspace:read`, `workspace:write`, `terminal:read`, `trusted-worker`) and approve with the `--approve ap1-...` command printed by Orca.
