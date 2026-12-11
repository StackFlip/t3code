<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="88" height="88" alt="Pear Code logo" />
</p>

<h1 align="center">Pear Code</h1>

<p align="center">An unofficial fork based on the MIT-licensed T3 Code source code, adding native Linux iOS Simulator (xsim) support in the Device Panel and full Agent device control.</p>

<p align="center">
  <a href="./PEARCODE.md"><strong>Pear Code Notes</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./LICENSE">MIT License</a> ·
  <a href="./TRADEMARK.md">Trademark Policy</a>
</p>

> **Unofficial fork notice:** Pear Code is maintained by StackFlip at [StackFlip/t3code](https://github.com/StackFlip/t3code). It is an unofficial derivative based on the MIT-licensed source code of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

## Overview

Pear Code runs your local coding agents (Claude Code, Codex, OpenCode, Antigravity, and ACP agents) in one desktop and web workspace, while bringing native Linux iOS Simulator support directly into the built-in Device Panel and Agent MCP toolkit.

Instead of requiring a Mac or Xcode for every UI loop, Pear Code detects your local `xsim` simulator toolchain on Linux, streams the simulator display live into the Device Panel, routes pointer/keyboard/orientation input back to `xsim-serve`, and exposes session-scoped agent automation through the standard `device_*` MCP tools.

## What Pear Code adds

- **Native Linux iOS Simulator in the Device Panel:** Automatically detects `xsim` on Linux (`XTOOLBOX_XSIM_BIN`, `XSIM_BIN`, `xtoolbox which xsim` / `xtoolbox which simctl`, or `PATH`) and runs an in-process loopback `serve-sim` bridge (`XsimServeSimBridge`) over `xsim-serve`'s Unix domain socket (`serve.sock`).
- **Live streaming and interactive input:** Repackages `xsim-serve` MJPEG frames into AVCC `seed` frames (`tag=4`) and forwards `/stream.mjpeg` directly. Translates Device Panel WebSocket touch, HID keyboard, hardware button, and orientation messages into `xsim-serve`'s 6-byte big-endian `InputEvent` and `/control/orientation` endpoints.
- **Full Agent control:** Supports `device_list`, `device_open`, `device_screenshot`, and `device_close` over MCP. `device_open` binds a session-scoped `agent-device` launcher backed by `xsim-agent-cli.mjs` so agents can inspect and drive the open simulator with `apps`, `open`, `snapshot -i`, `press`, `tap`, `fill`, `type`, `home`, `lock`, `appSwitcher`, `rotate`, `screenshot`, `clipboard`, `shake`, and `close`.
- **Zero external Node hub downloads on Linux iOS-only hosts:** When `xsim` is available on Linux without an Android SDK, Pear Code serves iOS simulators directly without downloading or spawning `expo-device-hub` or `agent-device`. When both `xsim` and the Android SDK are present, Pear Code runs both side by side and routes `/vendor/serve-sim/*` to `xsim`.
- **Linux `xcrun simctl` translation:** Translates Device Panel `xcrun simctl` actions (appearance, location, privacy, URL open, app launch/terminate, push) directly to `xsim simctl` on Linux.

## Quick start (from source)

### Prerequisites

- Node.js `26.14.0` and `pnpm`
- On Linux for iOS Simulators: `xsim` installed via `xtoolbox` (or on `PATH`), with `xsim-serve` state in `XSIM_STATE_DIR` (defaults to `$XTOOLBOX_HOME/xsim/state` or `~/.local/share/xtoolbox/xsim/state`)

### Environment variables for `xsim`

| Variable                          | Purpose                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| `XTOOLBOX_XSIM_BIN` or `XSIM_BIN` | Explicit path to the `xsim` or `xsim-simctl` executable (overrides `xtoolbox which` and `PATH`) |
| `XTOOLBOX_BIN`                    | Explicit path to `xtoolbox` for `xtoolbox which xsim` / `simctl` resolution                     |
| `XSIM_STATE_DIR`                  | Root state directory containing `devices/<udid>/session.json` and `serve.sock`                  |
| `XTOOLBOX_HOME`                   | Fallback root when `XSIM_STATE_DIR` is unset (`$XTOOLBOX_HOME/xsim/state`)                      |

### Install and run locally

```bash
git clone https://github.com/StackFlip/t3code.git pearcode
cd pearcode
pnpm install --frozen-lockfile
vp dev
```

Build the server and web client:

```bash
vp run --filter t3 build
vp run --filter @t3tools/web build
```

Run the Linux `xsim` device and MCP tests:

```bash
vp test run \
  apps/server/src/device/XsimRuntime.test.ts \
  apps/server/src/device/XsimServeSimBridge.test.ts \
  apps/server/src/device/LocalDeviceHost.test.ts \
  apps/server/src/device/DeviceService.test.ts \
  apps/server/src/mcp/McpDeviceToolkit.test.ts
```

## Architecture notes

See [PEARCODE.md](./PEARCODE.md) for a concise summary of the Pear Code integration seams (`XsimRuntime`, `XsimServeSimBridge`, `XsimAgentCli`, and `LocalDeviceHost`).

## License and trademarks

- Source code is licensed under the [MIT License](./LICENSE).
- See [TRADEMARK.md](./TRADEMARK.md) for T3 Tools, Inc.'s trademark policy. Pear Code uses its own name, icons, and branding and is an unofficial fork not affiliated with T3 Tools, Inc.
