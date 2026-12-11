// @effect-diagnostics nodeBuiltinImport:off -- Low-level Unix socket HTTP, executable stat, and MJPEG stream helpers.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { DeviceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import type { HostDevice } from "./DeviceHost.ts";

export interface XsimRunner {
  readonly command: string;
  readonly prefixArgs: ReadonlyArray<string>;
}

export interface XsimAxNode {
  readonly type: string;
  readonly frame: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly AXLabel: string | null;
  readonly AXUniqueId: string | null;
  readonly AXValue: string | null;
  readonly enabled: boolean;
  readonly children: ReadonlyArray<XsimAxNode>;
}

export interface XsimUnixHttpResponse {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Buffer;
}

export const XSIM_HARDWARE_BUTTON = {
  home: 0,
  lock: 1,
  ringer: 401,
  volumeUp: 405,
  volumeDown: 406,
} as const;

export type XsimHardwareButtonName = keyof typeof XSIM_HARDWARE_BUTTON;

export type XsimInputEvent =
  | { readonly kind: "touchDown"; readonly x: number; readonly y: number }
  | { readonly kind: "touchMove"; readonly x: number; readonly y: number }
  | { readonly kind: "touchUp"; readonly x: number; readonly y: number }
  | { readonly kind: "home" }
  | { readonly kind: "keyPress"; readonly usage: number; readonly pressed: boolean }
  | {
      readonly kind: "hardwareButton";
      readonly button: number;
      readonly pressed: boolean;
    }
  | { readonly kind: "hardwareButtonTap"; readonly button: number }
  | {
      readonly kind: "scrollDelta";
      readonly deltaQuarterLines: number;
      readonly x: number;
      readonly y: number;
    };

export interface XsimHidKeyStep {
  readonly usage: number;
  readonly shift: boolean;
}

const SimctlDeviceSchema = Schema.Struct({
  udid: Schema.String,
  name: Schema.String,
  state: Schema.String,
  isAvailable: Schema.optionalKey(Schema.Boolean),
  deviceTypeIdentifier: Schema.optionalKey(Schema.String),
  dataPath: Schema.optionalKey(Schema.String),
});

const SimctlDevicesJsonSchema = Schema.Struct({
  devices: Schema.Record(Schema.String, Schema.Array(SimctlDeviceSchema)),
});

const decodeSimctlDevicesJson = Schema.decodeEffect(Schema.fromJsonString(SimctlDevicesJsonSchema));

const XsimSessionMetaSchema = Schema.Struct({
  socket_dir: Schema.optionalKey(Schema.String),
});

const decodeXsimSessionMeta = Schema.decodeEffect(Schema.fromJsonString(XsimSessionMetaSchema));

const RawAxFrameSchema = Schema.Struct({
  x: Schema.optionalKey(Schema.Number),
  y: Schema.optionalKey(Schema.Number),
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
});

interface RawAxNode {
  readonly type?: string | undefined;
  readonly role?: string | undefined;
  readonly frame?: {
    readonly x?: number | undefined;
    readonly y?: number | undefined;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
  };
  readonly AXLabel?: string | null | undefined;
  readonly label?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly AXUniqueId?: string | null | undefined;
  readonly identifier?: string | null | undefined;
  readonly AXValue?: string | null | undefined;
  readonly value?: string | null | undefined;
  readonly enabled?: boolean | undefined;
  readonly children?: ReadonlyArray<RawAxNode> | undefined;
}

const RawAxNodeSchema: Schema.Codec<RawAxNode> = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  frame: Schema.optionalKey(RawAxFrameSchema),
  AXLabel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  label: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  AXUniqueId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  identifier: Schema.optionalKey(Schema.NullOr(Schema.String)),
  AXValue: Schema.optionalKey(Schema.NullOr(Schema.String)),
  value: Schema.optionalKey(Schema.NullOr(Schema.String)),
  enabled: Schema.optionalKey(Schema.Boolean),
  children: Schema.optionalKey(Schema.Array(Schema.suspend(() => RawAxNodeSchema))),
});

const decodeAxTreeJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([Schema.Array(RawAxNodeSchema), RawAxNodeSchema])),
);

const isExecutableFile = (candidate: string): boolean => {
  try {
    const stat = NodeFS.statSync(candidate);
    if (!stat.isFile()) return false;
    NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const findExecutableOnPath = (binary: string, env: NodeJS.ProcessEnv): string | null => {
  const pathEnv = env.PATH;
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, binary);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
};

const runnerForExecutable = (command: string): XsimRunner => {
  const base = NodePath.basename(command);
  if (base === "simctl" || base === "xsim-simctl") {
    return { command, prefixArgs: [] };
  }
  return { command, prefixArgs: ["simctl"] };
};

const resolveViaXtoolbox = Effect.fn("XsimRuntime.resolveViaXtoolbox")(function* (
  xtoolboxCommand: string,
  env: NodeJS.ProcessEnv,
) {
  const runnerOption = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  if (runnerOption._tag === "None") return null;
  const runner = runnerOption.value;
  for (const target of ["xsim", "simctl"] as const) {
    const result = yield* runner
      .run({
        command: xtoolboxCommand,
        args: ["which", target],
        env,
        timeout: Duration.seconds(3),
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (!result || result.timedOut || result.code !== 0) continue;
    const resolved = result.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (resolved && isExecutableFile(resolved)) {
      return { command: xtoolboxCommand, prefixArgs: ["simctl"] };
    }
  }
  return null;
});

/** Resolves the Linux xsim CLI runner (`xtoolbox`-managed or `PATH`), or `null` when unavailable. */
export const resolveXsimRunner = Effect.fn("XsimRuntime.resolveXsimRunner")(
  function* (): Effect.fn.Return<XsimRunner | null> {
    const platform = yield* HostProcess.Platform;
    if (platform !== "linux") return null;
    const env = yield* HostProcess.Environment;

    const explicit = env.XTOOLBOX_XSIM_BIN?.trim() || env.XSIM_BIN?.trim();
    if (explicit && isExecutableFile(explicit)) {
      return runnerForExecutable(explicit);
    }

    const xtoolboxBin = env.XTOOLBOX_BIN?.trim() || findExecutableOnPath("xtoolbox", env);
    if (xtoolboxBin && isExecutableFile(xtoolboxBin)) {
      const fromXtoolbox = yield* resolveViaXtoolbox(xtoolboxBin, env);
      if (fromXtoolbox) return fromXtoolbox;
    }

    for (const name of ["xsim", "xsim-simctl"] as const) {
      const found = findExecutableOnPath(name, env);
      if (found) return runnerForExecutable(found);
    }
    return null;
  },
);

/** Translates `simctl ...` arguments into a concrete `xsim` or `xsim-simctl` command invocation. */
export const simctlInvocation = (
  runner: XsimRunner,
  simctlArgs: ReadonlyArray<string>,
): { readonly command: string; readonly args: ReadonlyArray<string> } => ({
  command: runner.command,
  args: [...runner.prefixArgs, ...simctlArgs],
});

/** Resolves the xsim state root directory (`XSIM_STATE_DIR` -> `XTOOLBOX_STATE_DIR` -> `XTOOLBOX_HOME` -> `XDG_STATE_HOME` -> default). */
export const resolveXsimStateDir = (
  env: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  path: Pick<Path.Path, "join"> = NodePath,
): string => {
  const explicit = env.XSIM_STATE_DIR?.trim();
  if (explicit) return explicit;
  const toolboxStateDir = env.XTOOLBOX_STATE_DIR?.trim();
  if (toolboxStateDir) return path.join(toolboxStateDir, "xsim");
  const toolboxHome = env.XTOOLBOX_HOME?.trim();
  if (toolboxHome) return path.join(toolboxHome, "state", "xsim");
  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  if (xdgStateHome) return path.join(xdgStateHome, "xtoolbox", "xsim");
  return path.join(homeDirectory, ".local", "state", "xtoolbox", "xsim");
};

const isUnixSocket = (candidate: string): boolean => {
  try {
    return NodeFS.statSync(candidate).isSocket();
  } catch {
    return false;
  }
};

const readOptionalUtf8 = (filePath: string): string | null => {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
};

/** Resolves the live `xsim-serve` Unix domain socket (`serve.sock`) for `udid`, or `null`. */
export const resolveXsimServeSocket = Effect.fn("XsimRuntime.resolveXsimServeSocket")(function* (
  stateDir: string,
  udid: string,
): Effect.fn.Return<string | null> {
  const deviceDir = NodePath.join(stateDir, "devices", udid);
  const metaPath = NodePath.join(deviceDir, "session.json");
  const raw = yield* Effect.sync(() => readOptionalUtf8(metaPath));
  if (raw !== null) {
    const parsed = yield* decodeXsimSessionMeta(raw).pipe(Effect.orElseSucceed(() => null));
    const socketDir = parsed?.socket_dir?.trim();
    if (socketDir) {
      const candidate = NodePath.join(socketDir, "serve.sock");
      if (isUnixSocket(candidate)) return candidate;
    }
  }
  const fallback = NodePath.join(deviceDir, "session", "serve.sock");
  return isUnixSocket(fallback) ? fallback : null;
});

/** Formats a CoreSimulator runtime identifier such as `com.apple.CoreSimulator.SimRuntime.iOS-18-5`. */
export const formatRuntimeVersion = (runtimeKey: string): string => {
  const prefix = "com.apple.CoreSimulator.SimRuntime.";
  const tail = runtimeKey.startsWith(prefix) ? runtimeKey.slice(prefix.length) : runtimeKey;
  const match = /^([A-Za-z]+OS)-(\d+(?:-\d+)*)$/.exec(tail);
  if (match) {
    return `${match[1]} ${match[2]!.replaceAll("-", ".")}`;
  }
  return tail || "iOS";
};

/** Parses `simctl list devices --json` stdout into normalized `HostDevice` entries. */
export const parseSimctlDevicesJson = Effect.fn("XsimRuntime.parseSimctlDevicesJson")(function* (
  stdout: string,
) {
  const decoded = yield* decodeSimctlDevicesJson(stdout);
  const devices: Array<HostDevice> = [];
  for (const [runtimeKey, entries] of Object.entries(decoded.devices)) {
    const version = formatRuntimeVersion(runtimeKey);
    for (const entry of entries) {
      if (entry.isAvailable === false) continue;
      devices.push({
        id: DeviceId.make(entry.udid),
        platform: "ios",
        name: entry.name.trim() || entry.udid,
        version,
        booted: entry.state === "Booted",
        physical: false,
      });
    }
  }
  return devices;
});

const normalizeAxNode = (node: RawAxNode): XsimAxNode => ({
  type: node.type?.trim() || node.role?.trim() || "Unknown",
  frame: {
    x: node.frame?.x ?? 0,
    y: node.frame?.y ?? 0,
    width: node.frame?.width ?? 0,
    height: node.frame?.height ?? 0,
  },
  AXLabel: node.AXLabel ?? node.label ?? node.title ?? null,
  AXUniqueId: node.AXUniqueId ?? node.identifier ?? null,
  AXValue: node.AXValue ?? node.value ?? null,
  enabled: node.enabled ?? true,
  children: (node.children ?? []).map(normalizeAxNode),
});

/** Parses `xsim simctl ax <udid> --json` output into normalized accessibility nodes. */
export const parseSimctlAxJson = Effect.fn("XsimRuntime.parseSimctlAxJson")(function* (
  stdout: string,
) {
  const trimmed = stdout.trim();
  if (!trimmed) return [] as ReadonlyArray<XsimAxNode>;
  const decoded = yield* decodeAxTreeJson(trimmed);
  const roots = Array.isArray(decoded) ? decoded : [decoded];
  return roots.map(normalizeAxNode);
});

const clampBasisPoints = (ratio: number): number => {
  if (!Number.isFinite(ratio)) return 0;
  return Math.max(0, Math.min(10_000, Math.round(ratio * 10_000)));
};

const packInputEvent = (type: number, flags: number, p1: number, p2: number): Uint8Array => {
  const bytes = new Uint8Array(6);
  bytes[0] = type & 0xff;
  bytes[1] = flags & 0xff;
  bytes[2] = (p1 >> 8) & 0xff;
  bytes[3] = p1 & 0xff;
  bytes[4] = (p2 >> 8) & 0xff;
  bytes[5] = p2 & 0xff;
  return bytes;
};

/** Encodes a semantic input event into `xsim-serve`'s 6-byte big-endian `POST /input` packet. */
export const encodeXsimInputEvent = (event: XsimInputEvent): Uint8Array => {
  switch (event.kind) {
    case "touchDown":
      return packInputEvent(1, 0, clampBasisPoints(event.x), clampBasisPoints(event.y));
    case "touchMove":
      return packInputEvent(2, 0, clampBasisPoints(event.x), clampBasisPoints(event.y));
    case "touchUp":
      return packInputEvent(3, 0, clampBasisPoints(event.x), clampBasisPoints(event.y));
    case "home":
      return packInputEvent(4, 0, 0, 0);
    case "keyPress":
      return packInputEvent(5, 0, event.usage & 0xffff, event.pressed ? 1 : 0);
    case "hardwareButton":
      return packInputEvent(9, event.pressed ? 1 : 0, event.button & 0xffff, 0);
    case "hardwareButtonTap":
      return packInputEvent(10, 0, event.button & 0xffff, 0);
    case "scrollDelta": {
      const signedDelta = Math.max(-128, Math.min(127, Math.trunc(event.deltaQuarterLines)));
      return packInputEvent(
        11,
        signedDelta & 0xff,
        clampBasisPoints(event.x),
        clampBasisPoints(event.y),
      );
    }
  }
};

const SHIFTED_SYMBOLS: Readonly<Record<string, number>> = {
  "!": 0x1e,
  "@": 0x1f,
  "#": 0x20,
  $: 0x21,
  "%": 0x22,
  "^": 0x23,
  "&": 0x24,
  "*": 0x25,
  "(": 0x26,
  ")": 0x27,
  _: 0x2d,
  "+": 0x2e,
  "{": 0x2f,
  "}": 0x30,
  "|": 0x31,
  ":": 0x33,
  '"': 0x34,
  "~": 0x35,
  "<": 0x36,
  ">": 0x37,
  "?": 0x38,
};

const UNSHIFTED_SYMBOLS: Readonly<Record<string, number>> = {
  "\n": 0x28,
  "\r": 0x28,
  "\b": 0x2a,
  "\t": 0x2b,
  " ": 0x2c,
  "-": 0x2d,
  "=": 0x2e,
  "[": 0x2f,
  "]": 0x30,
  "\\": 0x31,
  ";": 0x33,
  "'": 0x34,
  "`": 0x35,
  ",": 0x36,
  ".": 0x37,
  "/": 0x38,
};

/** Maps UTF-8 ASCII text into USB HID keyboard usage codes paired with Shift state. */
export const asciiToHidSequence = (text: string): ReadonlyArray<XsimHidKeyStep> => {
  const steps: Array<XsimHidKeyStep> = [];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 97 && code <= 122) {
      steps.push({ usage: 0x04 + (code - 97), shift: false });
      continue;
    }
    if (code >= 65 && code <= 90) {
      steps.push({ usage: 0x04 + (code - 65), shift: true });
      continue;
    }
    if (code >= 49 && code <= 57) {
      steps.push({ usage: 0x1e + (code - 49), shift: false });
      continue;
    }
    if (ch === "0") {
      steps.push({ usage: 0x27, shift: false });
      continue;
    }
    const shifted = SHIFTED_SYMBOLS[ch];
    if (shifted !== undefined) {
      steps.push({ usage: shifted, shift: true });
      continue;
    }
    const plain = UNSHIFTED_SYMBOLS[ch];
    if (plain !== undefined) {
      steps.push({ usage: plain, shift: false });
    }
  }
  return steps;
};

/** Sends a buffered HTTP request over an `xsim-serve` Unix domain socket. */
export const xsimUnixRequest = (
  socketPath: string,
  options: {
    readonly path: string;
    readonly method?: "GET" | "POST" | "HEAD";
    readonly body?: Buffer | Uint8Array | string | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<XsimUnixHttpResponse> =>
  new Promise((resolve, reject) => {
    const bodyBuffer =
      options.body === undefined
        ? undefined
        : typeof options.body === "string"
          ? Buffer.from(options.body, "utf8")
          : Buffer.from(options.body);
    const req = NodeHttp.request(
      {
        socketPath,
        path: options.path,
        method: options.method ?? "GET",
        headers: {
          ...(bodyBuffer !== undefined ? { "content-length": String(bodyBuffer.byteLength) } : {}),
          ...options.headers,
        },
        timeout: options.timeoutMs ?? 5_000,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 500,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Unix socket request timed out: ${options.path}`));
    });
    req.on("error", reject);
    if (bodyBuffer !== undefined) {
      req.write(bodyBuffer);
    }
    req.end();
  });

/** Opens a streaming GET request against an `xsim-serve` Unix domain socket. */
export const xsimUnixStream = (
  socketPath: string,
  path: string,
  onResponse: (res: NodeHttp.IncomingMessage) => void,
  onError: (err: Error) => void,
): NodeHttp.ClientRequest => {
  const req = NodeHttp.request(
    {
      socketPath,
      path,
      method: "GET",
    },
    (res) => {
      onResponse(res);
    },
  );
  req.on("error", onError);
  req.end();
  return req;
};

/** Extracts individual JPEG frames from an `xsim-serve` multipart MJPEG byte stream. */
export const attachJpegStreamParser = (
  readable: NodeJS.ReadableStream,
  onFrame: (jpeg: Buffer) => void,
): (() => void) => {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  const onData = (chunk: Buffer) => {
    buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
    while (buffer.byteLength >= 4) {
      const soi = buffer.indexOf(Buffer.from([0xff, 0xd8]));
      if (soi === -1) {
        buffer = Buffer.alloc(0);
        return;
      }
      if (soi > 0) {
        buffer = buffer.subarray(soi);
      }
      const eoi = buffer.indexOf(Buffer.from([0xff, 0xd9]), 2);
      if (eoi === -1) {
        return;
      }
      const frame = Buffer.from(buffer.subarray(0, eoi + 2));
      buffer = buffer.subarray(eoi + 2);
      onFrame(frame);
    }
  };

  readable.on("data", onData);
  return () => {
    readable.off("data", onData);
    buffer = Buffer.alloc(0);
  };
};
