// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Loopback Node HTTP/WebSocket bridge for xsim-serve Unix socket.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { HostDevice } from "./DeviceHost.ts";
import {
  asciiToHidSequence,
  attachJpegStreamParser,
  attachXsf0StreamParser,
  buildAvcDecoderConfigRecord,
  encodeWsClientFrame,
  encodeXsimInputEvent,
  parseAvccAccessUnit,
  XSIM_HARDWARE_BUTTON,
  XSIM_XSF0_CODEC_H264,
  XSIM_XSF0_CODEC_MJPEG,
  type XsimAxNode,
  type XsimInputEvent,
  xsimUnixRequest,
  xsimUnixStream,
} from "./XsimRuntime.ts";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const STREAM_IDLE_RESEND_MS = 5_000;
const SSE_HEARTBEAT_MS = 10_000;
const SOCKET_CACHE_TTL_MS = 2_000;
const FOREGROUND_POLL_MS = 2_000;
const DEFAULT_WIDTH = 390;
const DEFAULT_HEIGHT = 844;

const IOS_MSG_TOUCH = 0x03;
const IOS_MSG_BUTTON = 0x04;
const IOS_MSG_KEY = 0x06;
const IOS_MSG_ORIENTATION = 0x07;
const IOS_TAG_SCREEN_CONFIG = 0x82;
const IOS_TAG_INPUT_ADMITTED = 0x83;

interface RefTarget {
  readonly ref: string;
  readonly type: string;
  readonly label: string;
  readonly uniqueId: string | null;
  readonly value: string | null;
  readonly frame: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

interface AgentSessionRecord {
  udid: string;
  refs: Map<string, RefTarget>;
}

export interface XsimServeSimBridgeOptions {
  readonly listSimulators: () => Promise<ReadonlyArray<HostDevice>>;
  readonly resolveSocket: (udid: string) => Promise<string | null>;
  readonly runSimctl: (
    args: ReadonlyArray<string>,
    timeoutMs?: number,
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number }>;
  readonly fetchAx: (udid: string) => Promise<ReadonlyArray<XsimAxNode>>;
}

export interface XsimServeSimBridgeHandle {
  readonly origin: string;
  readonly token: string;
  readonly stop: () => Promise<void>;
}

const StartBootBodySchema = Schema.Struct({
  udid: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
});
const decodeStartBootBody = Schema.decodeUnknownOption(Schema.fromJsonString(StartBootBodySchema));

const AgentRequestSchema = Schema.Struct({
  session: Schema.optionalKey(Schema.String),
  udid: Schema.optionalKey(Schema.String),
  command: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  json: Schema.optionalKey(Schema.Boolean),
  interactive: Schema.optionalKey(Schema.Boolean),
});
const decodeAgentRequest = Schema.decodeUnknownOption(Schema.fromJsonString(AgentRequestSchema));

const RpcRequestSchema = Schema.Struct({
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(
    Schema.Struct({
      command: Schema.optionalKey(Schema.String),
      session: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeRpcRequest = Schema.decodeUnknownOption(Schema.fromJsonString(RpcRequestSchema));

const HealthPayloadSchema = Schema.Struct({
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
  orientation: Schema.optionalKey(Schema.String),
});
const decodeHealthPayload = Schema.decodeUnknownOption(Schema.fromJsonString(HealthPayloadSchema));

const ForegroundPayloadSchema = Schema.Struct({
  bundleId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  bundle_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pid: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  isReactNative: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
});
const decodeForegroundPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(ForegroundPayloadSchema),
);

interface ForegroundState {
  readonly bundleId: string;
  readonly pid?: number;
  readonly isReactNative?: boolean;
}

const WsTouchSchema = Schema.Struct({
  type: Schema.Literals(["begin", "move", "end"]),
  x: Schema.Number,
  y: Schema.Number,
});
const decodeWsTouch = Schema.decodeUnknownOption(Schema.fromJsonString(WsTouchSchema));

const WsButtonSchema = Schema.Struct({
  button: Schema.String,
});
const decodeWsButton = Schema.decodeUnknownOption(Schema.fromJsonString(WsButtonSchema));

const WsKeySchema = Schema.Struct({
  type: Schema.Literals(["down", "up"]),
  usage: Schema.Number,
});
const decodeWsKey = Schema.decodeUnknownOption(Schema.fromJsonString(WsKeySchema));

const WsOrientationSchema = Schema.Struct({
  orientation: Schema.String,
});
const decodeWsOrientation = Schema.decodeUnknownOption(Schema.fromJsonString(WsOrientationSchema));

const isAuthorized = (authHeader: string | undefined, expectedToken: string): boolean => {
  if (!authHeader) return false;
  const expected = `Bearer ${expectedToken}`;
  const a = Buffer.from(authHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.byteLength === b.byteLength && NodeCrypto.timingSafeEqual(a, b);
};

const readBodyUtf8 = (req: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const sendJson = (res: NodeHttp.ServerResponse, status: number, payload: unknown): void => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store, no-transform",
  });
  res.end(body);
};

const AVCC_TAG_KEEPALIVE = 0x00;
const AVCC_TAG_DESCRIPTION = 0x01;
const AVCC_TAG_KEYFRAME = 0x02;
const AVCC_TAG_DELTA = 0x03;
const AVCC_TAG_SEED = 0x04;

const encodeAvccEnvelope = (tag: number, payload: Uint8Array): Buffer => {
  const packet = Buffer.allocUnsafe(5 + payload.byteLength);
  packet.writeUInt32BE(1 + payload.byteLength, 0);
  packet[4] = tag & 0xff;
  if (payload.byteLength > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(packet, 5);
  }
  return packet;
};

const AVCC_KEEPALIVE_PACKET = encodeAvccEnvelope(AVCC_TAG_KEEPALIVE, Buffer.alloc(0));

interface UpstreamInputChannel {
  socketPath: string | null;
  ws: NodeNet.Socket | null;
  wsUnsupportedSocketPath: string | null;
  queue: Promise<void>;
  pendingMove: { x: number; y: number } | null;
  pendingMovePromise: Promise<boolean> | null;
}

const openUpstreamInputWs = (
  socketPath: string,
): Promise<
  | { readonly kind: "open"; readonly socket: NodeNet.Socket }
  | { readonly kind: "unsupported" }
  | { readonly kind: "error" }
> =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (
      result:
        | { readonly kind: "open"; readonly socket: NodeNet.Socket }
        | { readonly kind: "unsupported" }
        | { readonly kind: "error" },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = NodeHttp.request({
      socketPath,
      path: "/ws",
      method: "GET",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": NodeCrypto.randomBytes(16).toString("base64"),
      },
      timeout: 2_000,
    });

    req.on("upgrade", (_res, socket) => {
      if (settled) {
        if (!socket.destroyed) socket.destroy();
        return;
      }
      // Drain incoming pong/close bytes so the upstream socket never blocks.
      socket.on("data", () => {});
      socket.resume();
      finish({ kind: "open", socket });
    });

    req.on("response", (res) => {
      res.resume();
      req.destroy();
      finish({ kind: "unsupported" });
    });

    req.on("timeout", () => {
      req.destroy();
      finish({ kind: "error" });
    });

    req.on("error", () => {
      finish({ kind: "error" });
    });

    req.end();
  });

const encodeWsServerFrame = (opcode: number, payload: Uint8Array): Buffer => {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  return Buffer.concat([header, Buffer.from(payload)]);
};

const toClientOrientation = (orientation: string | undefined): string => {
  const normalized = (orientation ?? "portrait").trim().toLowerCase().replaceAll("-", "_");
  return normalized || "portrait";
};

const toXsimOrientation = (orientation: string): string =>
  orientation.trim().toLowerCase().replaceAll("_", "-") || "portrait";

const parseOrientationArg = (raw: string): string | null => {
  const normalized = raw.trim().toLowerCase().replaceAll("_", "-");
  switch (normalized) {
    case "portrait":
    case "portrait-upside-down":
    case "landscape-left":
    case "landscape-right":
      return normalized;
    default:
      return null;
  }
};

const INTERACTIVE_TYPES = new Set([
  "Button",
  "TextField",
  "SecureTextField",
  "TextView",
  "SearchField",
  "Link",
  "Switch",
  "Toggle",
  "Slider",
  "Stepper",
  "CheckBox",
  "RadioButton",
  "Cell",
  "Tab",
  "MenuItem",
]);

const collectRefTargets = (
  nodes: ReadonlyArray<XsimAxNode>,
  interactiveOnly: boolean,
): ReadonlyArray<RefTarget> => {
  const allVisible: Array<XsimAxNode> = [];
  const visit = (node: XsimAxNode) => {
    const hasSize = node.frame.width > 0 && node.frame.height > 0;
    if (hasSize) allVisible.push(node);
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);

  const selected = interactiveOnly
    ? allVisible.filter(
        (node) =>
          INTERACTIVE_TYPES.has(node.type) || Boolean(node.AXUniqueId) || Boolean(node.AXLabel),
      )
    : allVisible;
  const finalNodes = selected.length > 0 ? selected : allVisible;
  return finalNodes.map((node, index) => ({
    ref: `@e${index + 1}`,
    type: node.type,
    label: node.AXLabel ?? node.AXUniqueId ?? node.type,
    uniqueId: node.AXUniqueId,
    value: node.AXValue,
    frame: node.frame,
  }));
};

const decodeJsonSync = <A>(decode: (input: string) => Option.Option<A>, raw: string): A | null =>
  Option.getOrUndefined(decode(raw)) ?? null;

/** Starts an in-process loopback bridge emulating `serve-sim` and agent automation over `xsim-serve`. */
export async function startXsimServeSimBridge(
  options: XsimServeSimBridgeOptions,
): Promise<XsimServeSimBridgeHandle> {
  const token = NodeCrypto.randomBytes(32).toString("hex");
  const sessions = new Map<string, AgentSessionRecord>();
  const screenSizes = new Map<string, { width: number; height: number; orientation: string }>();
  const activeCleanup = new Set<() => void>();
  const inputChannels = new Map<string, UpstreamInputChannel>();
  const socketCache = new Map<string, { path: string; expiresAt: number }>();
  const foregroundApps = new Map<string, ForegroundState>();
  const appstateListeners = new Map<string, Set<(state: ForegroundState | null) => void>>();

  const invalidateCachedSocket = (udid: string): void => {
    socketCache.delete(udid);
  };

  const resolveCachedSocket = async (udid: string): Promise<string | null> => {
    const cached = socketCache.get(udid);
    if (cached && cached.expiresAt > performance.now()) {
      return cached.path;
    }
    const resolved = await options.resolveSocket(udid);
    if (resolved) {
      socketCache.set(udid, { path: resolved, expiresAt: performance.now() + SOCKET_CACHE_TTL_MS });
    } else {
      socketCache.delete(udid);
    }
    return resolved;
  };

  const setForeground = (udid: string, next: ForegroundState | null): void => {
    const prev = foregroundApps.get(udid);
    if (next === null) {
      if (prev === undefined) return;
      foregroundApps.delete(udid);
    } else {
      if (
        prev !== undefined &&
        prev.bundleId === next.bundleId &&
        prev.pid === next.pid &&
        prev.isReactNative === next.isReactNative
      ) {
        return;
      }
      foregroundApps.set(udid, next);
    }
    const listeners = appstateListeners.get(udid);
    if (listeners) {
      for (const listener of listeners) {
        listener(next);
      }
    }
  };

  const probeForeground = async (udid: string): Promise<ForegroundState | null> => {
    const sock = await resolveCachedSocket(udid);
    if (!sock) return foregroundApps.get(udid) ?? null;
    try {
      const res = await xsimUnixRequest(sock, { path: "/foreground" });
      if (res.status >= 200 && res.status < 300) {
        const parsed = decodeJsonSync(decodeForegroundPayload, res.body.toString("utf8"));
        const rawBundleId = parsed?.bundleId ?? parsed?.bundle_id ?? null;
        const bundleId = typeof rawBundleId === "string" ? rawBundleId.trim() : "";
        const next: ForegroundState | null = bundleId
          ? {
              bundleId,
              ...(typeof parsed?.pid === "number" ? { pid: parsed.pid } : {}),
              ...(typeof parsed?.isReactNative === "boolean"
                ? { isReactNative: parsed.isReactNative }
                : {}),
            }
          : null;
        setForeground(udid, next);
        return next;
      }
      if (res.status >= 500) invalidateCachedSocket(udid);
    } catch {
      invalidateCachedSocket(udid);
    }
    return foregroundApps.get(udid) ?? null;
  };

  const getOrCreateInputChannel = (udid: string): UpstreamInputChannel => {
    let channel = inputChannels.get(udid);
    if (!channel) {
      channel = {
        socketPath: null,
        ws: null,
        wsUnsupportedSocketPath: null,
        queue: Promise.resolve(),
        pendingMove: null,
        pendingMovePromise: null,
      };
      inputChannels.set(udid, channel);
    }
    return channel;
  };

  const sendInputEventsOverChannel = async (
    udid: string,
    events: ReadonlyArray<XsimInputEvent>,
  ): Promise<boolean> => {
    if (events.length === 0) return true;
    const sock = await resolveCachedSocket(udid);
    if (!sock) return false;

    const channel = getOrCreateInputChannel(udid);

    if (channel.ws && channel.socketPath !== sock) {
      if (!channel.ws.destroyed) channel.ws.destroy();
      channel.ws = null;
    }
    if (channel.wsUnsupportedSocketPath && channel.wsUnsupportedSocketPath !== sock) {
      channel.wsUnsupportedSocketPath = null;
    }
    channel.socketPath = sock;

    if (channel.wsUnsupportedSocketPath !== sock) {
      if (!channel.ws || channel.ws.destroyed) {
        const opened = await openUpstreamInputWs(sock);
        if (opened.kind === "open") {
          const ws = opened.socket;
          channel.ws = ws;
          const clearIfCurrent = () => {
            if (channel.ws === ws) channel.ws = null;
          };
          ws.on("close", clearIfCurrent);
          ws.on("end", clearIfCurrent);
          ws.on("error", clearIfCurrent);
        } else if (opened.kind === "unsupported") {
          channel.wsUnsupportedSocketPath = sock;
        }
      }

      if (channel.ws && !channel.ws.destroyed && channel.ws.writable) {
        const framed = Buffer.concat(
          events.map((event) => encodeWsClientFrame(0x02, encodeXsimInputEvent(event))),
        );
        const wrote = await new Promise<boolean>((resolve) => {
          const ws = channel.ws;
          if (!ws || ws.destroyed || !ws.writable) {
            resolve(false);
            return;
          }
          try {
            ws.write(framed, (err) => resolve(!err));
          } catch {
            resolve(false);
          }
        });
        if (wrote) return true;
        if (channel.ws && !channel.ws.destroyed) channel.ws.destroy();
        channel.ws = null;
        invalidateCachedSocket(udid);
      }
    }

    for (const event of events) {
      const payload = encodeXsimInputEvent(event);
      try {
        const res = await xsimUnixRequest(sock, {
          path: "/input",
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: payload,
        });
        if (res.status >= 500) invalidateCachedSocket(udid);
        if (res.status >= 400) return false;
      } catch {
        invalidateCachedSocket(udid);
        return false;
      }
    }
    return true;
  };

  const sendInputEvents = (
    udid: string,
    events: ReadonlyArray<XsimInputEvent>,
  ): Promise<boolean> => {
    const channel = getOrCreateInputChannel(udid);
    const single = events.length === 1 ? events[0] : undefined;
    if (single?.kind === "touchMove") {
      channel.pendingMove = { x: single.x, y: single.y };
      if (!channel.pendingMovePromise) {
        const run = channel.queue.then(async () => {
          channel.pendingMovePromise = null;
          const move = channel.pendingMove;
          channel.pendingMove = null;
          if (!move) return true;
          return sendInputEventsOverChannel(udid, [{ kind: "touchMove", x: move.x, y: move.y }]);
        });
        channel.pendingMovePromise = run;
        channel.queue = run.then(
          () => undefined,
          () => undefined,
        );
      }
      return channel.pendingMovePromise;
    }

    const run = channel.queue.then(() => sendInputEventsOverChannel(udid, events));
    channel.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const getScreenInfo = async (
    udid: string,
  ): Promise<{ width: number; height: number; orientation: string; connected: boolean }> => {
    const sock = await resolveCachedSocket(udid);
    if (!sock) {
      const cached = screenSizes.get(udid);
      return {
        width: cached?.width ?? DEFAULT_WIDTH,
        height: cached?.height ?? DEFAULT_HEIGHT,
        orientation: cached?.orientation ?? "portrait",
        connected: false,
      };
    }
    try {
      const health = await xsimUnixRequest(sock, { path: "/health" });
      if (health.status >= 200 && health.status < 300) {
        const parsed = decodeJsonSync(decodeHealthPayload, health.body.toString("utf8"));
        const width = parsed?.width && parsed.width > 0 ? Math.round(parsed.width) : DEFAULT_WIDTH;
        const height =
          parsed?.height && parsed.height > 0 ? Math.round(parsed.height) : DEFAULT_HEIGHT;
        const orientation = toClientOrientation(parsed?.orientation);
        const info = { width, height, orientation };
        screenSizes.set(udid, info);
        return { ...info, connected: true };
      }
      if (health.status >= 500) invalidateCachedSocket(udid);
    } catch {
      invalidateCachedSocket(udid);
      // Fallback to cached or default screen geometry if health probe races boot teardown.
    }
    const cached = screenSizes.get(udid);
    return {
      width: cached?.width ?? DEFAULT_WIDTH,
      height: cached?.height ?? DEFAULT_HEIGHT,
      orientation: cached?.orientation ?? "portrait",
      connected: true,
    };
  };

  const sendTextViaHid = async (udid: string, text: string): Promise<boolean> => {
    const steps = asciiToHidSequence(text);
    const events: Array<XsimInputEvent> = [];
    for (const step of steps) {
      if (step.shift) events.push({ kind: "keyPress", usage: 0xe1, pressed: true });
      events.push({ kind: "keyPress", usage: step.usage, pressed: true });
      events.push({ kind: "keyPress", usage: step.usage, pressed: false });
      if (step.shift) events.push({ kind: "keyPress", usage: 0xe1, pressed: false });
    }
    if (events.length === 0) return true;
    return sendInputEvents(udid, events);
  };

  const handleWsFrame = async (udid: string, payload: Buffer): Promise<void> => {
    if (payload.byteLength < 1) return;
    const tag = payload[0]!;
    const jsonText = payload.subarray(1).toString("utf8");
    if (tag === IOS_MSG_TOUCH) {
      const msg = decodeJsonSync(decodeWsTouch, jsonText);
      if (!msg) return;
      const kind =
        msg.type === "begin" ? "touchDown" : msg.type === "move" ? "touchMove" : "touchUp";
      void sendInputEvents(udid, [{ kind, x: msg.x, y: msg.y }]).catch(() => undefined);
      return;
    }
    if (tag === IOS_MSG_BUTTON) {
      const msg = decodeJsonSync(decodeWsButton, jsonText);
      if (!msg) return;
      if (msg.button === "home") {
        void sendInputEvents(udid, [{ kind: "home" }]).catch(() => undefined);
        return;
      }
      if (msg.button === "app_switcher") {
        void sendInputEvents(udid, [{ kind: "home" }, { kind: "home" }]).catch(() => undefined);
        return;
      }
      if (msg.button === "lock") {
        void sendInputEvents(udid, [
          { kind: "hardwareButtonTap", button: XSIM_HARDWARE_BUTTON.lock },
        ]).catch(() => undefined);
      }
      return;
    }
    if (tag === IOS_MSG_KEY) {
      const msg = decodeJsonSync(decodeWsKey, jsonText);
      if (!msg) return;
      void sendInputEvents(udid, [
        { kind: "keyPress", usage: msg.usage, pressed: msg.type === "down" },
      ]).catch(() => undefined);
      return;
    }
    if (tag === IOS_MSG_ORIENTATION) {
      const msg = decodeJsonSync(decodeWsOrientation, jsonText);
      if (!msg) return;
      await getOrCreateInputChannel(udid).queue;
      const sock = await resolveCachedSocket(udid);
      if (!sock) return;
      const nextOrientation = toXsimOrientation(msg.orientation);
      await xsimUnixRequest(sock, {
        path: "/control/orientation",
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: nextOrientation,
      }).catch(() => {
        invalidateCachedSocket(udid);
      });
    }
  };

  const handleAgentCommand = async (
    bodyRaw: string,
  ): Promise<{
    readonly status: number;
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly ok: boolean;
  }> => {
    const parsed = decodeJsonSync(decodeAgentRequest, bodyRaw);
    if (!parsed) {
      return {
        status: 400,
        exitCode: 1,
        stdout: "",
        stderr: "Invalid xsim-agent JSON request.",
        ok: false,
      };
    }

    const sessionId = parsed.session?.trim() ?? "";
    const existing = sessionId ? sessions.get(sessionId) : undefined;
    const udid = parsed.udid?.trim() || existing?.udid || "";
    const command = parsed.command.trim();
    const args = parsed.args ?? [];

    if (command === "close") {
      if (sessionId) sessions.delete(sessionId);
      return {
        status: 200,
        exitCode: 0,
        stdout: parsed.json ? JSON.stringify({ ok: true }) : "Session closed.",
        stderr: "",
        ok: true,
      };
    }

    if (!udid) {
      return {
        status: 400,
        exitCode: 1,
        stdout: "",
        stderr: "No simulator UDID bound to this session. Call device_open first.",
        ok: false,
      };
    }

    const sessionRecord: AgentSessionRecord =
      existing ??
      (() => {
        const created: AgentSessionRecord = { udid, refs: new Map() };
        if (sessionId) sessions.set(sessionId, created);
        return created;
      })();
    sessionRecord.udid = udid;

    switch (command) {
      case "apps": {
        const result = await options.runSimctl(["listapps", udid], 20_000);
        return {
          status: 200,
          exitCode: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          ok: result.code === 0,
        };
      }
      case "open": {
        const bundleId = args[0]?.trim();
        if (!bundleId) {
          return {
            status: 400,
            exitCode: 1,
            stdout: "",
            stderr: "Usage: open <bundleId>",
            ok: false,
          };
        }
        const result = await options.runSimctl(["launch", udid, bundleId], 20_000);
        if (result.code === 0) {
          setForeground(udid, { bundleId });
        }
        return {
          status: 200,
          exitCode: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          ok: result.code === 0,
        };
      }
      case "snapshot": {
        const nodes = await options.fetchAx(udid);
        const targets = collectRefTargets(nodes, Boolean(parsed.interactive));
        sessionRecord.refs.clear();
        for (const item of targets) sessionRecord.refs.set(item.ref, item);
        const stdout = parsed.json
          ? JSON.stringify({ udid, elements: targets }, null, 2)
          : targets
              .map((item) => {
                const label = item.label ? ` "${item.label}"` : "";
                return `${item.ref} [${item.type}]${label} (${Math.round(item.frame.x)},${Math.round(item.frame.y)} ${Math.round(item.frame.width)}x${Math.round(item.frame.height)})`;
              })
              .join("\n");
        return { status: 200, exitCode: 0, stdout, stderr: "", ok: true };
      }
      case "press":
      case "tap": {
        const target = args[0]?.trim();
        if (!target) {
          return {
            status: 400,
            exitCode: 1,
            stdout: "",
            stderr: `Usage: ${command} <@ref | x y>`,
            ok: false,
          };
        }
        const screen = await getScreenInfo(udid);
        let nx: number;
        let ny: number;
        if (target.startsWith("@")) {
          const refTarget = sessionRecord.refs.get(target);
          if (!refTarget) {
            return {
              status: 404,
              exitCode: 1,
              stdout: "",
              stderr: `Unknown element ref ${target}. Run snapshot -i first.`,
              ok: false,
            };
          }
          nx = (refTarget.frame.x + refTarget.frame.width / 2) / screen.width;
          ny = (refTarget.frame.y + refTarget.frame.height / 2) / screen.height;
        } else {
          const xNum = Number(target);
          const yNum = Number(args[1]);
          if (!Number.isFinite(xNum) || !Number.isFinite(yNum)) {
            return {
              status: 400,
              exitCode: 1,
              stdout: "",
              stderr: `Invalid coordinates: ${args.join(" ")}`,
              ok: false,
            };
          }
          nx = xNum >= 0 && xNum <= 1 && yNum >= 0 && yNum <= 1 ? xNum : xNum / screen.width;
          ny = xNum >= 0 && xNum <= 1 && yNum >= 0 && yNum <= 1 ? yNum : yNum / screen.height;
        }
        const ok = await sendInputEvents(udid, [
          { kind: "touchDown", x: nx, y: ny },
          { kind: "touchUp", x: nx, y: ny },
        ]);
        if (!ok) {
          return {
            status: 503,
            exitCode: 1,
            stdout: "",
            stderr: `Simulator ${udid} has no active serve.sock.`,
            ok: false,
          };
        }
        return {
          status: 200,
          exitCode: 0,
          stdout: parsed.json ? JSON.stringify({ ok: true, x: nx, y: ny }) : `Tapped ${target}.`,
          stderr: "",
          ok: true,
        };
      }
      case "fill": {
        const refArg = args[0]?.trim() ?? "";
        const text = args.slice(1).join(" ");
        if (!refArg || text.length === 0) {
          return {
            status: 400,
            exitCode: 1,
            stdout: "",
            stderr: "Usage: fill <@ref> <text>",
            ok: false,
          };
        }
        const screen = await getScreenInfo(udid);
        const refTarget = sessionRecord.refs.get(refArg);
        if (!refTarget) {
          return {
            status: 404,
            exitCode: 1,
            stdout: "",
            stderr: `Unknown element ref ${refArg}. Run snapshot -i first.`,
            ok: false,
          };
        }
        const nx = (refTarget.frame.x + refTarget.frame.width / 2) / screen.width;
        const ny = (refTarget.frame.y + refTarget.frame.height / 2) / screen.height;
        const tapped = await sendInputEvents(udid, [
          { kind: "touchDown", x: nx, y: ny },
          { kind: "touchUp", x: nx, y: ny },
        ]);
        const typed = tapped ? await sendTextViaHid(udid, text) : false;
        if (!typed) {
          return {
            status: 503,
            exitCode: 1,
            stdout: "",
            stderr: `Simulator ${udid} has no active serve.sock.`,
            ok: false,
          };
        }
        return {
          status: 200,
          exitCode: 0,
          stdout: parsed.json ? JSON.stringify({ ok: true }) : `Filled ${refArg}.`,
          stderr: "",
          ok: true,
        };
      }
      case "type": {
        const text = args.join(" ");
        if (!text) {
          return {
            status: 400,
            exitCode: 1,
            stdout: "",
            stderr: "Usage: type <text>",
            ok: false,
          };
        }
        const typed = await sendTextViaHid(udid, text);
        if (!typed) {
          return {
            status: 503,
            exitCode: 1,
            stdout: "",
            stderr: `Simulator ${udid} has no active serve.sock.`,
            ok: false,
          };
        }
        return {
          status: 200,
          exitCode: 0,
          stdout: parsed.json ? JSON.stringify({ ok: true }) : "Typed text.",
          stderr: "",
          ok: true,
        };
      }
      case "home": {
        const ok = await sendInputEvents(udid, [{ kind: "home" }]);
        return ok
          ? { status: 200, exitCode: 0, stdout: "Pressed Home.", stderr: "", ok: true }
          : { status: 503, exitCode: 1, stdout: "", stderr: "serve.sock unavailable.", ok: false };
      }
      case "lock": {
        const ok = await sendInputEvents(udid, [
          { kind: "hardwareButtonTap", button: XSIM_HARDWARE_BUTTON.lock },
        ]);
        return ok
          ? { status: 200, exitCode: 0, stdout: "Pressed Lock.", stderr: "", ok: true }
          : { status: 503, exitCode: 1, stdout: "", stderr: "serve.sock unavailable.", ok: false };
      }
      case "appSwitcher": {
        const ok = await sendInputEvents(udid, [{ kind: "home" }, { kind: "home" }]);
        return ok
          ? { status: 200, exitCode: 0, stdout: "Opened app switcher.", stderr: "", ok: true }
          : { status: 503, exitCode: 1, stdout: "", stderr: "serve.sock unavailable.", ok: false };
      }
      case "rotate": {
        const next = parseOrientationArg(args[0] ?? "");
        if (!next) {
          return {
            status: 400,
            exitCode: 1,
            stdout: "",
            stderr: "Usage: rotate <portrait|landscape-left|landscape-right|portrait-upside-down>",
            ok: false,
          };
        }
        const sock = await options.resolveSocket(udid);
        if (!sock) {
          return {
            status: 503,
            exitCode: 1,
            stdout: "",
            stderr: "serve.sock unavailable.",
            ok: false,
          };
        }
        await xsimUnixRequest(sock, {
          path: "/control/orientation",
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: next,
        });
        return {
          status: 200,
          exitCode: 0,
          stdout: parsed.json
            ? JSON.stringify({ ok: true, orientation: next })
            : `Rotated to ${next}.`,
          stderr: "",
          ok: true,
        };
      }
      case "shake": {
        const sock = await options.resolveSocket(udid);
        if (!sock) {
          return {
            status: 503,
            exitCode: 1,
            stdout: "",
            stderr: "serve.sock unavailable.",
            ok: false,
          };
        }
        await xsimUnixRequest(sock, { path: "/control/shake", method: "POST" });
        return { status: 200, exitCode: 0, stdout: "Triggered shake.", stderr: "", ok: true };
      }
      case "clipboard": {
        const sock = await options.resolveSocket(udid);
        if (!sock) {
          return {
            status: 503,
            exitCode: 1,
            stdout: "",
            stderr: "serve.sock unavailable.",
            ok: false,
          };
        }
        if (args.length === 0) {
          const res = await xsimUnixRequest(sock, { path: "/clipboard" });
          return {
            status: 200,
            exitCode: 0,
            stdout: res.body.toString("utf8"),
            stderr: "",
            ok: true,
          };
        }
        await xsimUnixRequest(sock, {
          path: "/clipboard",
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: args.join(" "),
        });
        return { status: 200, exitCode: 0, stdout: "Updated clipboard.", stderr: "", ok: true };
      }
      case "screenshot": {
        const sock = await options.resolveSocket(udid);
        if (!sock) {
          return {
            status: 503,
            exitCode: 1,
            stdout: "",
            stderr: "serve.sock unavailable.",
            ok: false,
          };
        }
        const res = await xsimUnixRequest(sock, { path: "/screenshot.png" });
        if (res.status !== 200) {
          return {
            status: 503,
            exitCode: 1,
            stdout: "",
            stderr: `Screenshot failed with status ${res.status}.`,
            ok: false,
          };
        }
        const outPath = args[0]?.trim();
        if (outPath) {
          NodeFS.writeFileSync(outPath, res.body);
          return {
            status: 200,
            exitCode: 0,
            stdout: parsed.json
              ? JSON.stringify({ path: outPath, bytes: res.body.byteLength })
              : outPath,
            stderr: "",
            ok: true,
          };
        }
        return {
          status: 200,
          exitCode: 0,
          stdout: JSON.stringify({
            bytes: res.body.byteLength,
            base64: res.body.toString("base64"),
          }),
          stderr: "",
          ok: true,
        };
      }
      default:
        return {
          status: 400,
          exitCode: 1,
          stdout: "",
          stderr: `Unsupported xsim-agent command: ${command}`,
          ok: false,
        };
    }
  };

  const server = NodeHttp.createServer(async (req, res) => {
    try {
      if (!isAuthorized(req.headers.authorization, token)) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("Unauthorized");
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (pathname === "/api/devices" && req.method === "GET") {
        const simulators = await options.listSimulators();
        sendJson(res, 200, { simulators, emulators: [] });
        return;
      }

      if (pathname === "/vendor/serve-sim/api" && req.method === "GET") {
        sendJson(res, 200, { streamSettings: { transport: "http" } });
        return;
      }

      if (pathname === "/vendor/serve-sim/grid/api/start" && req.method === "POST") {
        const body = await readBodyUtf8(req);
        const decoded = decodeJsonSync(decodeStartBootBody, body);
        const udid = decoded?.udid?.trim() || decoded?.id?.trim() || "";
        if (!udid) {
          sendJson(res, 400, { ok: false, error: "Missing udid" });
          return;
        }
        const existingSock = await options.resolveSocket(udid);
        if (!existingSock) {
          const booted = await options.runSimctl(["boot", udid], 120_000);
          if (booted.code !== 0) {
            sendJson(res, 500, {
              ok: false,
              error:
                booted.stderr.trim() ||
                booted.stdout.trim() ||
                `simctl boot failed (${booted.code})`,
            });
            return;
          }
        }
        sendJson(res, 200, { ok: true, id: udid });
        return;
      }

      if (
        (pathname === "/vendor/serve-sim/appstate" ||
          pathname === "/vendor/serve-sim/api/event-log/events") &&
        req.method === "GET"
      ) {
        const isAppState = pathname === "/vendor/serve-sim/appstate";
        const udid = isAppState ? (reqUrl.searchParams.get("device")?.trim() ?? "") : "";
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store, no-transform",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");

        let lastSentPayload: string | null = null;
        const sendAppState = (state: ForegroundState | null) => {
          if (res.destroyed) return;
          const payload = JSON.stringify(
            state
              ? {
                  bundleId: state.bundleId,
                  ...(state.pid !== undefined ? { pid: state.pid } : {}),
                  ...(state.isReactNative !== undefined
                    ? { isReactNative: state.isReactNative }
                    : {}),
                }
              : { bundleId: null },
          );
          if (payload === lastSentPayload) return;
          lastSentPayload = payload;
          res.write(`data: ${payload}\n\n`);
        };

        let removeListener: (() => void) | null = null;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        if (isAppState && udid) {
          let listeners = appstateListeners.get(udid);
          if (!listeners) {
            listeners = new Set();
            appstateListeners.set(udid, listeners);
          }
          listeners.add(sendAppState);
          removeListener = () => {
            listeners?.delete(sendAppState);
            if (listeners && listeners.size === 0) {
              appstateListeners.delete(udid);
            }
          };
          const current = foregroundApps.get(udid);
          if (current) sendAppState(current);
          void probeForeground(udid);
          pollTimer = setInterval(() => {
            void probeForeground(udid);
          }, FOREGROUND_POLL_MS);
        }

        const timer = setInterval(() => {
          if (!res.destroyed) res.write(": keepalive\n\n");
        }, SSE_HEARTBEAT_MS);
        const cleanup = () => {
          clearInterval(timer);
          if (pollTimer) clearInterval(pollTimer);
          removeListener?.();
          activeCleanup.delete(cleanup);
          if (!res.destroyed) res.end();
        };
        activeCleanup.add(cleanup);
        res.on("close", cleanup);
        return;
      }

      if (pathname === "/vendor/serve-sim/api/event-log" && req.method === "GET") {
        sendJson(res, 200, []);
        return;
      }

      if (pathname === "/rpc" && req.method === "POST") {
        const body = await readBodyUtf8(req);
        const rpc = decodeJsonSync(decodeRpcRequest, body);
        if (rpc?.method === "agent_device.command" && rpc.params?.command === "close") {
          const session = rpc.params.session?.trim();
          if (session) sessions.delete(session);
          sendJson(res, 200, { result: { ok: true } });
          return;
        }
        sendJson(res, 404, { error: { message: "Unsupported RPC method" } });
        return;
      }

      if (pathname === "/v1/xsim-agent" && req.method === "POST") {
        const body = await readBodyUtf8(req);
        const result = await handleAgentCommand(body);
        sendJson(res, result.status, {
          ok: result.ok,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        });
        return;
      }

      const helperMatch = /^\/vendor\/serve-sim\/helper\/([^/]+)\/(.+)$/.exec(pathname);
      if (helperMatch) {
        const udid = decodeURIComponent(helperMatch[1]!);
        const suffix = helperMatch[2]!;

        if (suffix === "ax" && req.method === "GET") {
          const ax = await options.fetchAx(udid);
          sendJson(res, 200, ax);
          return;
        }

        const sock = await resolveCachedSocket(udid);
        if (!sock) {
          sendJson(res, 503, { ok: false, error: `No serve.sock found for ${udid}` });
          return;
        }

        if (suffix === "keyframe" && req.method === "POST") {
          try {
            const upstreamRes = await xsimUnixRequest(sock, {
              path: "/control/keyframe",
              method: "POST",
            });
            if (upstreamRes.status >= 500) invalidateCachedSocket(udid);
            const ok = upstreamRes.status >= 200 && upstreamRes.status < 300;
            sendJson(res, ok ? 200 : upstreamRes.status, { ok });
          } catch (cause) {
            invalidateCachedSocket(udid);
            sendJson(res, 503, { ok: false, error: (cause as Error).message });
          }
          return;
        }

        if ((suffix === "health" || suffix === "config") && req.method === "GET") {
          const info = await getScreenInfo(udid);
          sendJson(res, 200, {
            ok: true,
            width: info.width,
            height: info.height,
            orientation: info.orientation,
          });
          return;
        }

        if (suffix === "foreground" && req.method === "GET") {
          const [info, fg] = await Promise.all([getScreenInfo(udid), probeForeground(udid)]);
          sendJson(res, 200, {
            ok: true,
            width: info.width,
            height: info.height,
            orientation: info.orientation,
            bundleId: fg?.bundleId ?? null,
            ...(fg?.pid !== undefined ? { pid: fg.pid } : {}),
            ...(fg?.isReactNative !== undefined ? { isReactNative: fg.isReactNative } : {}),
          });
          return;
        }

        if (suffix === "stream.mjpeg" && req.method === "GET") {
          const upstream = xsimUnixStream(
            sock,
            "/stream.mjpeg",
            (upRes) => {
              res.writeHead(upRes.statusCode ?? 200, {
                "content-type":
                  upRes.headers["content-type"] ?? "multipart/x-mixed-replace; boundary=xsimframe",
                "cache-control": "no-store, no-transform",
              });
              upRes.pipe(res);
            },
            () => {
              if (!res.headersSent) res.writeHead(503);
              if (!res.destroyed) res.end();
            },
          );
          const cleanup = () => {
            upstream.destroy();
            activeCleanup.delete(cleanup);
          };
          activeCleanup.add(cleanup);
          res.on("close", cleanup);
          return;
        }

        if (suffix === "stream.avcc" && req.method === "GET") {
          let lastFrame: Buffer | null = null;
          let closed = false;
          let hasSentFrame = false;
          let fallbackStarted = false;
          let detachParser: (() => void) | null = null;
          let resendTimer: ReturnType<typeof setInterval> | null = null;
          let upstreamReq: NodeHttp.ClientRequest | null = null;
          let upstreamRes: NodeHttp.IncomingMessage | null = null;

          const resetUpstream = () => {
            if (resendTimer) {
              clearInterval(resendTimer);
              resendTimer = null;
            }
            if (detachParser) {
              detachParser();
              detachParser = null;
            }
            if (upstreamRes) {
              upstreamRes.destroy();
              upstreamRes = null;
            }
            if (upstreamReq) {
              upstreamReq.destroy();
              upstreamReq = null;
            }
          };

          const cleanup = () => {
            if (closed) return;
            closed = true;
            resetUpstream();
            activeCleanup.delete(cleanup);
            if (!res.destroyed) res.end();
          };
          activeCleanup.add(cleanup);
          res.on("close", cleanup);

          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "cache-control": "no-store, no-transform",
          });
          res.flushHeaders?.();

          const startMjpegFallback = () => {
            if (closed || fallbackStarted) return;
            fallbackStarted = true;
            resetUpstream();

            resendTimer = setInterval(() => {
              if (closed || !lastFrame || res.destroyed) return;
              res.write(encodeAvccEnvelope(AVCC_TAG_SEED, lastFrame));
            }, STREAM_IDLE_RESEND_MS);

            upstreamReq = xsimUnixStream(
              sock,
              "/stream.mjpeg",
              (upRes) => {
                if (closed) {
                  upRes.destroy();
                  return;
                }
                upstreamRes = upRes;
                detachParser = attachJpegStreamParser(upRes, (jpeg) => {
                  if (closed || res.destroyed) return;
                  lastFrame = jpeg;
                  hasSentFrame = true;
                  res.write(encodeAvccEnvelope(AVCC_TAG_SEED, jpeg));
                });
                upRes.on("end", cleanup);
                upRes.on("error", cleanup);
              },
              cleanup,
            );
          };

          let cachedSps: Buffer | null = null;
          let cachedPps: Buffer | null = null;
          let lastDescription: Buffer | null = null;
          let droppingUntilKeyframe = false;

          upstreamReq = xsimUnixStream(
            sock,
            "/stream.xsf0?codec=h264&fps=60",
            (upRes) => {
              if (closed) {
                upRes.destroy();
                return;
              }
              if ((upRes.statusCode ?? 500) !== 200) {
                upRes.resume();
                startMjpegFallback();
                return;
              }
              upstreamRes = upRes;
              resendTimer = setInterval(() => {
                if (closed || !hasSentFrame || res.destroyed || res.writableNeedDrain) return;
                res.write(AVCC_KEEPALIVE_PACKET);
              }, STREAM_IDLE_RESEND_MS);

              detachParser = attachXsf0StreamParser(
                upRes,
                (frame) => {
                  if (closed || res.destroyed) return;
                  if (frame.codec === XSIM_XSF0_CODEC_MJPEG) {
                    lastFrame = frame.payload;
                    hasSentFrame = true;
                    if (!res.writableNeedDrain) {
                      res.write(encodeAvccEnvelope(AVCC_TAG_SEED, frame.payload));
                    }
                    return;
                  }
                  if (frame.codec === XSIM_XSF0_CODEC_H264) {
                    const parts = parseAvccAccessUnit(frame.payload);
                    if (parts.sps) cachedSps = parts.sps;
                    if (parts.pps) cachedPps = parts.pps;
                    if (cachedSps && cachedPps) {
                      const desc = buildAvcDecoderConfigRecord(cachedSps, cachedPps);
                      if (desc && (!lastDescription || !lastDescription.equals(desc))) {
                        lastDescription = desc;
                        res.write(encodeAvccEnvelope(AVCC_TAG_DESCRIPTION, desc));
                      }
                    }
                    if (lastDescription && parts.samplePayload.byteLength > 0) {
                      if (!hasSentFrame && !parts.isKeyframe) return;
                      if (droppingUntilKeyframe) {
                        if (!parts.isKeyframe || res.writableNeedDrain) return;
                        droppingUntilKeyframe = false;
                      } else if (!parts.isKeyframe && res.writableNeedDrain) {
                        droppingUntilKeyframe = true;
                        return;
                      }
                      hasSentFrame = true;
                      res.write(
                        encodeAvccEnvelope(
                          parts.isKeyframe ? AVCC_TAG_KEYFRAME : AVCC_TAG_DELTA,
                          parts.samplePayload,
                        ),
                      );
                    }
                  }
                },
                () => {
                  if (!hasSentFrame) startMjpegFallback();
                  else cleanup();
                },
              );

              upRes.on("end", () => {
                if (!hasSentFrame) startMjpegFallback();
                else cleanup();
              });
              upRes.on("error", () => {
                if (!hasSentFrame) startMjpegFallback();
                else cleanup();
              });
            },
            () => {
              if (!hasSentFrame) startMjpegFallback();
              else cleanup();
            },
          );
          return;
        }
      }

      if (pathname === "/vendor/serve-sim/api/screenshot") {
        const udid = reqUrl.searchParams.get("device")?.trim() ?? "";
        if (!udid) {
          sendJson(res, 400, { ok: false, error: "Missing device query param" });
          return;
        }
        const sock = await resolveCachedSocket(udid);
        if (!sock) {
          sendJson(res, 503, { ok: false, error: `No serve.sock found for ${udid}` });
          return;
        }
        try {
          const png = await xsimUnixRequest(sock, { path: "/screenshot.png" });
          if (png.status >= 500) invalidateCachedSocket(udid);
          if (png.status !== 200) {
            sendJson(res, 503, { ok: false, error: `Screenshot failed (${png.status})` });
            return;
          }
          res.writeHead(200, {
            "content-type": "image/png",
            "content-length": png.body.byteLength,
            "cache-control": "no-store, no-transform",
          });
          res.end(png.body);
        } catch (cause) {
          invalidateCachedSocket(udid);
          sendJson(res, 503, { ok: false, error: (cause as Error).message });
        }
        return;
      }

      sendJson(res, 404, { error: `Not Found: ${pathname}` });
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      } else if (!res.destroyed) {
        res.end();
      }
    }
  });

  server.on("upgrade", async (req, socket: NodeNet.Socket) => {
    try {
      if (!isAuthorized(req.headers.authorization, token)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/vendor/serve-sim/helper/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const key = req.headers["sec-websocket-key"];
      const udid = reqUrl.searchParams.get("device")?.trim() ?? "";
      if (typeof key !== "string" || !udid) {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      const accept = NodeCrypto.createHash("sha1")
        .update(`${key}${WS_MAGIC_GUID}`, "utf8")
        .digest("base64");

      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );

      const info = await getScreenInfo(udid);
      const configPayload = Buffer.from(
        JSON.stringify({
          width: info.width,
          height: info.height,
          orientation: info.orientation,
          inputUnavailable: !info.connected,
        }),
        "utf8",
      );
      socket.write(
        encodeWsServerFrame(
          0x02,
          Buffer.concat([Buffer.from([IOS_TAG_SCREEN_CONFIG]), configPayload]),
        ),
      );
      socket.write(encodeWsServerFrame(0x02, Buffer.from([IOS_TAG_INPUT_ADMITTED])));

      let rxBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let wsFrameChain = Promise.resolve();
      const cleanup = () => {
        activeCleanup.delete(cleanup);
        if (!socket.destroyed) socket.destroy();
      };
      activeCleanup.add(cleanup);
      socket.on("close", cleanup);
      socket.on("error", cleanup);

      socket.on("data", (chunk: Buffer) => {
        rxBuffer = rxBuffer.byteLength === 0 ? chunk : Buffer.concat([rxBuffer, chunk]);
        while (rxBuffer.byteLength >= 2) {
          const byte0 = rxBuffer[0]!;
          const byte1 = rxBuffer[1]!;
          const opcode = byte0 & 0x0f;
          const masked = (byte1 & 0x80) !== 0;
          let payloadLen = byte1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (rxBuffer.byteLength < 4) return;
            payloadLen = rxBuffer.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (rxBuffer.byteLength < 10) return;
            payloadLen = Number(rxBuffer.readBigUInt64BE(2));
            offset = 10;
          }

          const maskLen = masked ? 4 : 0;
          if (rxBuffer.byteLength < offset + maskLen + payloadLen) return;

          const maskKey = masked ? rxBuffer.subarray(offset, offset + 4) : null;
          offset += maskLen;
          const rawPayload = Buffer.from(rxBuffer.subarray(offset, offset + payloadLen));
          rxBuffer = rxBuffer.subarray(offset + payloadLen);

          if (maskKey) {
            for (let i = 0; i < rawPayload.byteLength; i += 1) {
              rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
            }
          }

          if (opcode === 0x08) {
            if (!socket.destroyed) {
              socket.write(encodeWsServerFrame(0x08, Buffer.alloc(0)));
              socket.end();
            }
            return;
          }
          if (opcode === 0x09) {
            if (!socket.destroyed) socket.write(encodeWsServerFrame(0x0a, rawPayload));
            continue;
          }
          if (opcode === 0x02 || opcode === 0x01) {
            wsFrameChain = wsFrameChain
              .then(() => handleWsFrame(udid, rawPayload))
              .catch(() => undefined);
          }
        }
      });
    } catch {
      if (!socket.destroyed) socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("XsimServeSimBridge failed to bind TCP port");
  }

  return {
    origin: `http://127.0.0.1:${addr.port}`,
    token,
    stop: async () => {
      for (const channel of inputChannels.values()) {
        if (channel.ws && !channel.ws.destroyed) channel.ws.destroy();
        channel.ws = null;
      }
      inputChannels.clear();
      socketCache.clear();
      foregroundApps.clear();
      appstateListeners.clear();
      for (const cleanup of Array.from(activeCleanup)) cleanup();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
