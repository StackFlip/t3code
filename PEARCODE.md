# Pear Code

**Pear Code** (`StackFlip/t3code`) is an unofficial fork based on the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code. It is maintained by StackFlip and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

## What Pear Code Adds

Pear Code adds native Linux **xsim** iOS Simulator support in both the **Device Panel** and **Agent Device Control**:

- **Discovery (`xtoolbox` / `xsim`):** Resolves `xsim` via `XTOOLBOX_XSIM_BIN` / `XSIM_BIN`, `xtoolbox which xsim` / `xtoolbox which simctl`, or `PATH`, alongside `XSIM_STATE_DIR` / `XTOOLBOX_HOME/xsim/state` (`~/.local/share/xtoolbox/xsim/state`).
- **Loopback `serve-sim` Bridge (`XsimServeSimBridge`):** Speaks to `xsim-serve` over its Unix domain socket (`serve.sock`) and exposes the Device Panel's `/vendor/serve-sim/*` HTTP, AVCC seed/MJPEG stream, RFC 6455 WebSocket touch/keyboard/button/orientation channel, and AX endpoints.
- **Agent Automation (`agent-device` / `XsimAgentCli`):** Leases an isolated session per `(threadId, deviceId)` via the standard `device_list`, `device_open`, `device_screenshot`, and `device_close` MCP tools and binds a generated `agent-device` launcher CLI for `apps`, `open`, `snapshot -i`, `press`, `fill`, `type`, `home`, `lock`, `rotate`, `appSwitcher`, `screenshot`, and `close`.
