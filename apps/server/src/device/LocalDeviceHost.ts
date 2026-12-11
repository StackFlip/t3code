import { pruneLocalDeviceTools } from "./deviceToolMaintenance.ts";
import {
  DeviceBootError,
  type DeviceHostSummary,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DevicePlatform,
  type DevicePlatformAvailability,
  deviceToolInstallMessage,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
} from "@t3tools/contracts";
import { waitForHttpReady } from "@t3tools/shared/httpReadiness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveNodeExecutable,
  type NodeRuntimeUnavailableError,
} from "@t3tools/shared/nodeRuntime";
import * as NetService from "@t3tools/shared/Net";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import { deviceHubNodeArgs } from "./deviceHubNodeArgs.ts";
import { ensureXsimAgentCli } from "./XsimAgentCli.ts";
import {
  type XsimAxNode,
  type XsimRunner,
  parseSimctlAxJson,
  parseSimctlDevicesJson,
  resolveXsimRunner,
  resolveXsimServeSocket,
  resolveXsimStateDir,
  simctlInvocation,
  xsimUnixRequest,
} from "./XsimRuntime.ts";
import { startXsimServeSimBridge, type XsimServeSimBridgeHandle } from "./XsimServeSimBridge.ts";
import {
  agentDeviceStateDir,
  type DeviceToolPaths,
  ensureAgentDevice,
  ensureDeviceHub,
  isAgentDeviceInstalled,
  isDeviceHubInstalled,
  deviceToolVersions,
  AGENT_DEVICE_VERSION,
  DEVICE_HUB_VERSION,
  installedAgentDeviceEntry,
} from "./DeviceToolchain.ts";

const HUB_READY_TIMEOUT_MS = 30_000;
const HUB_TOKEN_PATTERN = /\btoken=([\w.~-]+)/;
const DAEMON_READY_TIMEOUT_MS = 30_000;
const DAEMON_POLL_MS = 100;
const HUB_RESTART_STABLE_UPTIME_MS = 60_000;
const HUB_RESTART_MAX_DELAY_MS = 30_000;
// xsim's boot/prewarm/bootstatus commands spawn long-lived host daemons (xsim-serve,
// xsim-gpud, iokit-power-bridge) without calling setsid(); running them without a
// dedicated process group stops Effect's scope finalizer from SIGTERMing them on exit 0.
const XSIM_DAEMON_SPAWNING_SUBCOMMANDS = new Set(["boot", "prewarm", "bootstatus"]);

// Persist hub state so restarts without finalizers can clean up orphaned loopback listeners.
const HubStateFile = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  entryPath: Schema.String,
});
const decodeHubStateFile = Schema.decodeUnknownEffect(Schema.fromJsonString(HubStateFile));
const encodeHubStateFile = Schema.encodeUnknownEffect(Schema.fromJsonString(HubStateFile));

const AgentDeviceDaemonFile = Schema.Struct({
  httpPort: Schema.Int,
  token: Schema.String,
  pid: Schema.optional(Schema.Int),
  processStartTime: Schema.optional(Schema.NullOr(Schema.String)),
  version: Schema.optional(Schema.String),
});
const decodeDaemonFile = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentDeviceDaemonFile));

const decodeAgentDeviceFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        message: Schema.optional(Schema.String),
        hint: Schema.optional(Schema.String),
        details: Schema.optional(
          Schema.Struct({
            reason: Schema.String,
            inspection: Schema.optional(Schema.Struct({ reason: Schema.String })),
          }),
        ),
      }),
    }),
  ),
);

interface HubProcess {
  readonly nodePath: string;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
  readonly origin: string;
  readonly token: string;
  readonly startedAtMillis: number;
  readonly emulatorExtraArgs: string | undefined;
  readonly emulatorStamp: string | undefined;
}

interface RunningHost {
  readonly hub: HubProcess | null;
  readonly xsimBridge: XsimServeSimBridgeHandle | null;
  readonly xsimRunner: XsimRunner | null;
  readonly xsimCliPath: string | null;
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint | null;
  readonly helpers: DeviceHost.DeviceHostReady["helpers"];
}

const platformReason = Effect.fn("LocalDeviceHost.platformReason")(function* (
  platform: DevicePlatform,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const hostPlatform = yield* HostProcess.Platform;
  if (platform === "ios") {
    if (hostPlatform === "linux") {
      const xsimRunner = yield* resolveXsimRunner();
      if (xsimRunner) return null;
      return "iOS Simulators on Linux need xsim (install via xtoolbox or put xsim on PATH).";
    }
    if (hostPlatform !== "darwin") return "iOS Simulators need macOS with Xcode.";
    if (!(yield* isCommandAvailable("xcrun"))) return "Xcode command line tools were not found.";
    return null;
  }
  const sdk = yield* androidSdk;
  if (!sdk.root)
    return "Android SDK was not found. Install it with Android Studio or set ANDROID_HOME to your SDK directory.";
  // Connected phones need only adb; emulator tooling gates AVD listing alone.
  if (!sdk.adb)
    return `Android SDK Platform-Tools are missing from ${sdk.root}. Install them in Android Studio's SDK Manager.`;
  return null;
});

const androidSdk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const home = environment.HOME ?? environment.USERPROFILE ?? "";
  const explicit = [environment.ANDROID_HOME?.trim(), environment.ANDROID_SDK_ROOT?.trim()].filter(
    (root): root is string => !!root,
  );
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  const adbBinary = windows ? "adb.exe" : "adb";
  const inspect = Effect.fnUntraced(function* (root: string) {
    const adb = yield* exists(path.join(root, "platform-tools", adbBinary));
    const emulator = yield* exists(
      path.join(root, "emulator", windows ? "emulator.exe" : "emulator"),
    );
    return { root, adb, emulator };
  });
  const candidates = [
    ...explicit,
    path.join(home, "Library", "Android", "sdk"),
    path.join(home, "Android", "Sdk"),
    path.join(environment.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Android", "Sdk"),
  ];
  // A stale ANDROID_HOME can name a partial SDK while a usable one sits elsewhere: prefer a
  // complete SDK, then one with adb (enough for connected phones), then emulator alone.
  let adbOnly: { root: string; adb: boolean; emulator: boolean } | undefined;
  let emulatorOnly: typeof adbOnly;
  for (const root of candidates) {
    const sdk = yield* inspect(root);
    if (sdk.adb && sdk.emulator) return sdk;
    if (sdk.adb) adbOnly ??= sdk;
    else if (sdk.emulator) emulatorOnly ??= sdk;
  }
  if (adbOnly) return adbOnly;
  // PATH entries can be slow to stat (network shares), so only consult them after the standard locations miss.
  const searchPath = environment.PATH ?? environment.Path ?? "";
  for (const directory of searchPath.split(windows ? ";" : ":")) {
    if (!directory) continue;
    const adb = path.join(directory, adbBinary);
    if (!(yield* exists(adb))) continue;
    const resolved = yield* fs.realPath(adb).pipe(Effect.orElseSucceed(() => adb));
    const sdk = yield* inspect(path.dirname(path.dirname(resolved)));
    if (sdk.adb || sdk.emulator) return sdk;
  }
  if (emulatorOnly) return emulatorOnly;
  // No real SDK anywhere: report what the configured root is missing.
  if (explicit[0]) return yield* inspect(explicit[0]);
  return { root: null, adb: false, emulator: false };
});

const deviceHostEnvironment = (
  environment: NodeJS.ProcessEnv,
  sdkRoot: string | null,
  hostPlatform: NodeJS.Platform,
  path: Path.Path,
): NodeJS.ProcessEnv => {
  // agent-device proves its daemon's identity with a bare `powershell.exe`; an unusable one
  // earlier on PATH leaves the registration without a start time and its client waiting forever.
  const systemRoot = Object.entries(environment).find(
    ([key]) => key.toUpperCase() === "SYSTEMROOT",
  )?.[1];
  const prepend = [
    ...(sdkRoot ? [path.join(sdkRoot, "platform-tools"), path.join(sdkRoot, "emulator")] : []),
    ...(hostPlatform === "win32" && systemRoot
      ? [path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0")]
      : []),
  ];
  if (prepend.length === 0) return environment;
  return {
    ...environment,
    ...(sdkRoot ? { ANDROID_HOME: sdkRoot } : {}),
    PATH: [...prepend, environment.PATH ?? environment.Path ?? ""].join(
      hostPlatform === "win32" ? ";" : ":",
    ),
  };
};

const hubEnvironment = Effect.fn("LocalDeviceHost.hubEnvironment")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const env: NodeJS.ProcessEnv = { ...environment, FORCE_COLOR: "0", NO_COLOR: "1" };
  const platform = yield* HostProcess.Platform;
  const uid = yield* HostProcess.UserId;
  if (env.ANDROID_HOME) {
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const emulator = path.join(
      env.ANDROID_HOME,
      "emulator",
      platform === "win32" ? "emulator.exe" : "emulator",
    );
    const cameraArgs = yield* Effect.forEach(["front", "back"], (facing) =>
      runner
        .run({
          command: emulator,
          args: [`-help-camera-${facing}`],
          env,
          timeout: Duration.seconds(5),
        })
        .pipe(
          Effect.map((result) => {
            const help = `${result.stdout}\n${result.stderr}`;
            // The hub wires imagefile cameras unconditionally; older SDK emulators reject that mode.
            return result.code === 0 && /\bemulated\b/.test(help) && !/\bimagefile\b/.test(help)
              ? `-camera-${facing} emulated`
              : "";
          }),
          Effect.orElseSucceed(() => ""),
        ),
    );
    const overrides = cameraArgs.filter(Boolean).join(" ");
    if (overrides) {
      env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS = [overrides, env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS]
        .filter(Boolean)
        .join(" ");
    }
  }
  if (platform === "linux" && env.XDG_RUNTIME_DIR === undefined && uid !== undefined) {
    // SSH sessions may omit the directory where the emulator publishes its gRPC token.
    const runtimeDir = `/run/user/${uid}`;
    const fs = yield* FileSystem.FileSystem;
    const stat = yield* fs.stat(runtimeDir).pipe(Effect.option);
    if (
      stat._tag === "Some" &&
      stat.value.type === "Directory" &&
      Option.contains(stat.value.uid, uid)
    ) {
      env.XDG_RUNTIME_DIR = runtimeDir;
    }
  }
  return env;
});

/** Only a Mac can list Apple simulators; elsewhere the hub's attempt surfaces as an error. */
const hubPlatformArguments = (hostPlatform: NodeJS.Platform) =>
  hostPlatform === "darwin" ? [] : ["--platform", "android"];

export const make = Effect.fn("LocalDeviceHost.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const net = yield* NetService.NetService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const executablePath = yield* HostProcess.ExecutablePath;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const hostPlatform = yield* HostProcess.Platform;
  const hostUid = yield* Effect.serviceOption(HostProcess.UserId);
  const ensurePrivateAgentDeviceDirs = Effect.fn("LocalDeviceHost.ensurePrivateAgentDeviceDirs")(
    function* (stateDir: string) {
      yield* fs.makeDirectory(stateDir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
      if (hostPlatform === "win32" || Option.isNone(hostUid)) return;
      const uid = hostUid.value;
      const rootDir = path.parse(stateDir).root;
      // agent-device rejects group/other-writable ancestors along stateDir; strip 0o022 on owned base/state roots and lock device dirs to 0o700.
      const ownedAncestors = new Set<string>([config.baseDir, config.stateDir]);
      for (let cursor = config.stateDir; cursor && cursor !== rootDir;) {
        if (cursor === config.baseDir || !path.relative(config.baseDir, cursor).startsWith("..")) {
          ownedAncestors.add(cursor);
        }
        const parent = path.dirname(cursor);
        if (parent === cursor || cursor === config.baseDir) break;
        cursor = parent;
      }
      for (const dir of ownedAncestors) {
        if (!dir || dir === rootDir) continue;
        const info = yield* fs.stat(dir).pipe(Effect.option);
        if (
          info._tag === "Some" &&
          info.value.type === "Directory" &&
          Option.contains(info.value.uid, uid) &&
          (info.value.mode & 0o022) !== 0
        ) {
          yield* fs.chmod(dir, info.value.mode & ~0o022 & 0o777).pipe(Effect.ignore);
        }
      }
      for (const dir of new Set([path.dirname(stateDir), stateDir])) {
        if (!dir || dir === rootDir) continue;
        const info = yield* fs.stat(dir).pipe(Effect.option);
        if (
          info._tag === "Some" &&
          info.value.type === "Directory" &&
          Option.contains(info.value.uid, uid) &&
          (info.value.mode & 0o777) !== 0o700
        ) {
          yield* fs.chmod(dir, 0o700).pipe(Effect.ignore);
        }
      }
    },
  );
  // Resolved per use: the desktop shell snapshot can select another SDK after the host exists.
  const currentSdk = androidSdk.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(HostProcess.Platform, hostPlatform),
  );
  const currentHostEnvironment = currentSdk.pipe(
    Effect.map((sdk) => deviceHostEnvironment(environment, sdk.root, hostPlatform, path)),
  );
  const resolveActiveXsimRunner = resolveXsimRunner().pipe(
    Effect.provideService(HostProcess.Platform, hostPlatform),
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
  );
  const xsimStateDir = resolveXsimStateDir(environment, homeDirectory, path);
  const startLock = yield* Semaphore.make(1);
  const runningRef = yield* Ref.make<RunningHost | null>(null);
  const restartDelayRef = yield* Ref.make(0);
  const iosDeviceIdsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
  const hostId = LOCAL_DEVICE_HOST_ID;

  const platformAvailability = Effect.fn("LocalDeviceHost.platformAvailability")(function* (
    platform: DevicePlatform,
  ): Effect.fn.Return<DevicePlatformAvailability> {
    const reason = yield* platformReason(platform).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Environment, environment),
      Effect.provideService(HostProcess.Platform, hostPlatform),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
    );
    return reason === null
      ? {
          platform,
          available: true,
          ...(platform === "ios" ? { runtime: hostPlatform === "linux" ? "xsim" : "xcode" } : {}),
        }
      : { platform, available: false, reason };
  });

  const summary: Effect.Effect<DeviceHostSummary> = Effect.gen(function* () {
    const [platforms, hubInstalled, agentDeviceInstalled] = yield* Effect.all([
      Effect.all([platformAvailability("ios"), platformAvailability("android")]),
      isDeviceHubInstalled(config.baseDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
      isAgentDeviceInstalled(config.baseDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    ]);
    const running = yield* Ref.get(runningRef);
    const daemon = running?.agentDevice
      ? yield* readDaemonFile().pipe(Effect.option)
      : Option.none();
    const hubAlive = running?.hub
      ? yield* running.hub.child.isRunning.pipe(Effect.orElseSucceed(() => false))
      : false;
    const agentAlive =
      Option.isSome(daemon) && daemon.value.pid ? yield* isProcessAlive(daemon.value.pid) : false;
    const tools = yield* deviceToolVersions(config.baseDir, {
      ...(hubAlive ? { hub: DEVICE_HUB_VERSION } : {}),
      ...(agentAlive && Option.isSome(daemon) && daemon.value.version
        ? { agent: daemon.value.version }
        : {}),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    return {
      tools,
      id: hostId,
      kind: "local",
      label: LOCAL_DEVICE_HOST_LABEL,
      platforms,
      hubInstalled,
      agentDeviceInstalled,
    };
  });

  const stopXsimBridge = (bridge: XsimServeSimBridgeHandle | null | undefined) =>
    bridge ? Effect.promise(() => bridge.stop()).pipe(Effect.ignore) : Effect.void;

  const stopHub = (hub: HubProcess | null | undefined) =>
    hub ? Scope.close(hub.scope, Exit.void).pipe(Effect.ignore) : Effect.void;

  const hubStatePath = () => path.join(agentDeviceStateDir(path, config.stateDir), "hub.json");

  const isProcessAlive = (pid: number) =>
    Effect.sync(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });

  // Check PID and entry path before reaping; the PID may have been recycled.
  const reapStaleHub = Effect.gen(function* () {
    const previous = yield* fs
      .readFileString(hubStatePath())
      .pipe(Effect.flatMap(decodeHubStateFile), Effect.option);
    if (previous._tag === "None") return;
    const alive = yield* isProcessAlive(previous.value.pid);
    if (alive) {
      const commandLine = yield* runner
        .run({
          command: "ps",
          args: ["-o", "command=", "-p", String(previous.value.pid)],
          timeout: Duration.seconds(5),
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.map((result) => result.stdout),
          Effect.orElseSucceed(() => ""),
        );
      if (commandLine.includes(previous.value.entryPath)) {
        yield* Effect.logWarning("Stopping a device hub left behind by a previous server", {
          pid: previous.value.pid,
          port: previous.value.port,
        });
        yield* Effect.sync(() => {
          try {
            process.kill(previous.value.pid, "SIGTERM");
          } catch {}
        });
      }
    }
    yield* fs.remove(hubStatePath(), { force: true }).pipe(Effect.ignore);
  }).pipe(Effect.ignoreCause);

  const recordHub = (hub: HubProcess, hubTool: DeviceToolPaths) =>
    encodeHubStateFile({
      pid: Number(hub.child.pid),
      port: Number(new URL(hub.origin).port),
      entryPath: hubTool.entryPath,
    }).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath: hubStatePath(), contents }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.ignore,
    );

  const currentHubEnvironment = Effect.gen(function* () {
    return yield* hubEnvironment(yield* currentHostEnvironment).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, hostPlatform),
    );
  });

  // The camera probe spawns the emulator; re-run it for a live hub only after the binary changes.
  const emulatorStamp = Effect.gen(function* () {
    const sdk = yield* currentSdk;
    if (!sdk.root) return undefined;
    const binary = path.join(
      sdk.root,
      "emulator",
      hostPlatform === "win32" ? "emulator.exe" : "emulator",
    );
    const info = yield* fs.stat(binary).pipe(Effect.option);
    if (Option.isNone(info)) return undefined;
    return `${Option.getOrUndefined(info.value.mtime)?.getTime()}:${info.value.size}`;
  });

  const spawnHub = Effect.fn("LocalDeviceHost.spawnHub")(function* (
    hubTool: DeviceToolPaths,
    nodePath: string,
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<HubProcess, DeviceHost.DeviceHostError> {
    yield* reapStaleHub;
    const stamp = yield* emulatorStamp;
    yield* ensurePrivateAgentDeviceDirs(agentDeviceStateDir(path, config.stateDir));
    // The hub records its token in this folder, kept with the rest of the server's state.
    const hubStateDir = path.join(config.stateDir, "device", "hub");
    yield* fs.makeDirectory(hubStateDir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
    const port = yield* net.reserveLoopbackPort("127.0.0.1").pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId,
            step: "reserving a port for the device hub",
            cause,
          }),
      ),
    );
    const origin = `http://127.0.0.1:${port}`;
    const scope = yield* Scope.make("sequential");
    // The hub is not recorded yet; stop it on failure or interruption from spawn onward.
    return yield* Effect.gen(function* () {
      const child = yield* spawner
        .spawn(
          ChildProcess.make(
            nodePath,
            [
              ...deviceHubNodeArgs(hubTool.entryPath, hostPlatform),
              "--port",
              String(port),
              "--host",
              "127.0.0.1",
              // Only the server, which reads the token the hub prints, talks to the hub.
              "--require-token",
              "--hide-sidebar",
              "--hide-boot-device",
              ...hubPlatformArguments(hostPlatform),
            ],
            {
              cwd: workingDirectory,
              detached: false,
              shell: false,
              stdout: "pipe",
              stderr: "pipe",
              env: { ...env, ELECTRON_RUN_AS_NODE: "1", EXPO_DEVICE_HUB_STATE_DIR: hubStateDir },
            },
          ),
        )
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(
            (cause) =>
              new DeviceHost.DeviceHostError({
                hostId,
                step: "starting the device hub",
                cause,
              }),
          ),
        );
      const startedAtMillis = yield* Clock.currentTimeMillis;
      const announcedToken = yield* Deferred.make<string>();
      yield* Effect.forkIn(observeHubOutput(child, announcedToken), scope);
      yield* waitForHttpReady({
        baseUrl: origin,
        path: "/readyz",
        timeoutMs: HUB_READY_TIMEOUT_MS,
        makeError: (info) =>
          new DeviceHost.DeviceHostError({
            hostId,
            step: "waiting for the device hub to answer",
            cause: info.cause,
          }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      const token = yield* Deferred.await(announcedToken).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(HUB_READY_TIMEOUT_MS),
          orElse: () =>
            Effect.fail(
              new DeviceHost.DeviceHostError({
                hostId,
                step: "reading the device hub's session token",
                cause: new Error("The device hub did not print a session token."),
              }),
            ),
        }),
      );
      const hub: HubProcess = {
        child,
        scope,
        origin,
        token,
        startedAtMillis,
        nodePath,
        emulatorExtraArgs: env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS,
        emulatorStamp: stamp,
      };
      yield* recordHub(hub, hubTool);
      yield* Effect.logInfo("Device hub started", { pid: Number(child.pid), port });
      return hub;
    }).pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
  });

  // The hub generates its session token and prints it in its startup link; keep it out of logs.
  const observeHubOutput = (
    child: ChildProcessSpawner.ChildProcessHandle,
    announcedToken: Deferred.Deferred<string>,
  ) =>
    child.all.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map((line) => line.trim()),
      Stream.filter((line) => line.length > 0),
      Stream.runForEach((line) => {
        const token = HUB_TOKEN_PATTERN.exec(line)?.[1];
        return (token === undefined ? Effect.void : Deferred.succeed(announcedToken, token)).pipe(
          Effect.andThen(
            Effect.logDebug("Device hub output", {
              pid: Number(child.pid),
              output: line.replace(HUB_TOKEN_PATTERN, "token=<redacted>"),
            }),
          ),
        );
      }),
      Effect.ignoreCause,
    );

  // Waits for the hub's lifetime and re-forks on restart; a span would nest across restarts.
  const superviseHub: (hub: HubProcess, hubTool: DeviceToolPaths) => Effect.Effect<void> =
    Effect.fnUntraced(
      function* (hub: HubProcess, hubTool: DeviceToolPaths) {
        yield* Effect.result(hub.child.exitCode);
        const running = yield* Ref.get(runningRef);
        if (running?.hub?.child.pid !== hub.child.pid) return;
        const uptime = (yield* Clock.currentTimeMillis) - hub.startedAtMillis;
        const delay = yield* Ref.modify(restartDelayRef, (current) => {
          if (uptime >= HUB_RESTART_STABLE_UPTIME_MS) return [0, 0];
          const next = current === 0 ? 1_000 : Math.min(current * 2, HUB_RESTART_MAX_DELAY_MS);
          return [current, next];
        });
        yield* Effect.logWarning("Device hub exited; restarting", {
          pid: Number(hub.child.pid),
          delayMs: delay,
        });
        yield* Effect.sleep(Duration.millis(delay));
        yield* startLock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(runningRef);
            if (current?.hub?.child.pid !== hub.child.pid) return;
            const replacement = yield* spawnHub(
              hubTool,
              hub.nodePath,
              yield* currentHubEnvironment,
            );
            yield* Ref.set(runningRef, { ...current, hub: replacement });
            yield* Effect.forkDetach(superviseHub(replacement, hubTool));
          }),
        );
      },
      Effect.catchCause((cause) => Effect.logWarning("Device hub supervisor failed", { cause })),
    );

  const daemonFilePath = () => path.join(agentDeviceStateDir(path, config.stateDir), "daemon.json");

  const readDaemonFile = Effect.fn("LocalDeviceHost.readDaemonFile")(function* () {
    const raw = yield* fs.readFileString(daemonFilePath());
    return yield* decodeDaemonFile(raw);
  });

  const startAgentDeviceDaemon = Effect.fn("LocalDeviceHost.startAgentDeviceDaemon")(function* (
    agentTool: Pick<DeviceToolPaths, "entryPath">,
    nodePath: string,
  ): Effect.fn.Return<
    DeviceHost.AgentDeviceEndpoint,
    | DeviceHost.DeviceHostError
    | DeviceHost.DeviceHostTimeoutError
    | DeviceHost.AgentDeviceStartError
  > {
    const stateDir = agentDeviceStateDir(path, config.stateDir);
    yield* ensurePrivateAgentDeviceDirs(stateDir);
    const existing = yield* readDaemonFile().pipe(Effect.option);
    const daemonEnvironment: NodeJS.ProcessEnv = {
      ...(yield* currentHostEnvironment),
      ELECTRON_RUN_AS_NODE: "1",
      AGENT_DEVICE_STATE_DIR: stateDir,
      AGENT_DEVICE_DAEMON_SERVER_MODE: "http",
      // Disable the five-minute idle timeout; the server owns shutdown.
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "0",
      AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    };
    const toEndpoint = (
      file: typeof AgentDeviceDaemonFile.Type,
    ): DeviceHost.AgentDeviceEndpoint => ({
      baseUrl: `http://127.0.0.1:${file.httpPort}`,
      token: file.token,
      entryPath: agentTool.entryPath,
    });
    const daemonAnswersHealth = (httpPort: number) =>
      HttpClient.withScope(httpClient)
        .get(`http://127.0.0.1:${httpPort}/health`)
        .pipe(
          Effect.flatMap((response) =>
            response.arrayBuffer.pipe(Effect.as(response.status === 200)),
          ),
          Effect.timeout(Duration.seconds(2)),
          Effect.scoped,
          Effect.orElseSucceed(() => false),
        );
    if (existing._tag === "Some") {
      const alive = yield* daemonAnswersHealth(existing.value.httpPort);
      const samePin =
        existing.value.version === undefined || existing.value.version === AGENT_DEVICE_VERSION;
      if (alive && samePin) return toEndpoint(existing.value);
      // A live daemon from another pin may speak another RPC protocol. Keep its registration so
      // the pinned CLI retires it, which that CLI does only while the daemon holds no work.
      if (!alive) yield* fs.remove(daemonFilePath(), { force: true }).pipe(Effect.ignore);
    }
    // No `daemon start` exists; `devices` is the cheapest command that starts and awaits it.
    const runResult = yield* runner
      .run({
        command: nodePath,
        args: [agentTool.entryPath, "devices", "--json"],
        env: daemonEnvironment,
        timeout: Duration.millis(DAEMON_READY_TIMEOUT_MS),
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.result);
    // A failed run can stop the previous daemon and leave its file. Keep that registration
    // only while it still answers; a successful run has published the endpoint it reached.
    const started = yield* readDaemonFile().pipe(Effect.option);
    if (started._tag === "Some") {
      const runSucceeded =
        runResult._tag === "Success" && !runResult.success.timedOut && runResult.success.code === 0;
      if (runSucceeded || (yield* daemonAnswersHealth(started.value.httpPort))) {
        return toEndpoint(started.value);
      }
    }
    if (runResult._tag === "Failure") {
      return yield* new DeviceHost.DeviceHostError({
        hostId,
        step: "starting agent tools",
        cause: runResult.failure,
      });
    }
    const result = runResult.success;
    // The client waits for a registration that proves the daemon's identity; without a start
    // time it never accepts the daemon, so name that instead of a bare timeout.
    if (result.timedOut && started._tag === "Some" && !started.value.processStartTime?.trim()) {
      return yield* new DeviceHost.AgentDeviceStartError({
        hostId,
        stateDir,
        exitCode: null,
        reason: "daemon_registration_unproven",
        cause: result,
      });
    }
    if (result.timedOut) {
      return yield* new DeviceHost.DeviceHostTimeoutError({
        hostId,
        timeoutMs: DAEMON_READY_TIMEOUT_MS,
      });
    }
    if (result.code !== 0) {
      const failure = decodeAgentDeviceFailure(result.stdout);
      const agentError = Option.isSome(failure) ? failure.value.error : undefined;
      const details = agentError?.details;
      const reason =
        details?.reason === "daemon_registration_unproven"
          ? details.inspection?.reason === "non-directory"
            ? "daemon_lock_not_directory"
            : "daemon_registration_unproven"
          : details?.reason === "daemon_retirement_unconfirmed"
            ? "daemon_retirement_unconfirmed"
            : details?.reason === "daemon_state_root_unsafe"
              ? "daemon_state_root_unsafe"
              : "command_failed";
      const detailMessage = agentError?.message?.trim() || undefined;
      return yield* new DeviceHost.AgentDeviceStartError({
        hostId,
        stateDir,
        exitCode: result.code === null ? null : Number(result.code),
        reason,
        ...(detailMessage ? { detailMessage } : {}),
        cause: result,
      });
    }
    const deadline = (yield* Clock.currentTimeMillis) + DAEMON_READY_TIMEOUT_MS;
    while (true) {
      const file = yield* readDaemonFile().pipe(Effect.option);
      if (file._tag === "Some") return toEndpoint(file.value);
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* new DeviceHost.DeviceHostTimeoutError({
          hostId,
          timeoutMs: DAEMON_READY_TIMEOUT_MS,
        });
      }
      yield* Effect.sleep(Duration.millis(DAEMON_POLL_MS));
    }
  });

  // The daemon may predate this process (an earlier server was killed, possibly on an
  // older pin), so stop it with the CLI of its recorded version when that is installed.
  const stopAgentDeviceDaemon = Effect.gen(function* () {
    if (!(yield* fs.exists(daemonFilePath()))) return;
    const recorded = yield* readDaemonFile().pipe(Effect.option);
    if (
      Option.isSome(recorded) &&
      recorded.value.pid &&
      !(yield* isProcessAlive(recorded.value.pid))
    ) {
      return yield* fs.remove(daemonFilePath(), { force: true });
    }
    const entryPath = yield* installedAgentDeviceEntry(config.baseDir, [
      ...(Option.isSome(recorded) && recorded.value.version ? [recorded.value.version] : []),
      AGENT_DEVICE_VERSION,
    ]);
    if (!entryPath) return;
    const hostEnvironment = yield* currentHostEnvironment;
    const nodePath = yield* resolveNodeExecutable("Local device support", hostEnvironment).pipe(
      Effect.provideService(HostProcess.Platform, hostPlatform),
    );
    yield* runner.run({
      command: nodePath,
      args: [
        entryPath,
        "daemon",
        "stop",
        "--state-dir",
        agentDeviceStateDir(path, config.stateDir),
      ],
      env: { ...hostEnvironment, ELECTRON_RUN_AS_NODE: "1", AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1" },
      timeout: Duration.seconds(10),
      timeoutBehavior: "timedOutResult",
    });
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.ignore,
  );

  const runSimctlWith = (
    xsim: XsimRunner,
    simctlArgs: ReadonlyArray<string>,
    options?: {
      readonly timeoutMs?: number;
      readonly stdin?: string;
      readonly maxOutputBytes?: number;
      readonly detached?: boolean | undefined;
    },
  ) => {
    const invocation = simctlInvocation(xsim, simctlArgs);
    const subcommand = simctlArgs[0];
    const detached =
      options?.detached ??
      (subcommand !== undefined && XSIM_DAEMON_SPAWNING_SUBCOMMANDS.has(subcommand)
        ? false
        : undefined);
    return currentSdk.pipe(
      Effect.flatMap((sdk) =>
        runner.run({
          command: invocation.command,
          args: invocation.args,
          cwd: workingDirectory,
          env: deviceHostEnvironment(environment, sdk.root, hostPlatform, path),
          timeout: Duration.millis(options?.timeoutMs ?? 20_000),
          timeoutBehavior: "timedOutResult",
          ...(detached === undefined ? {} : { detached }),
          ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
          ...(options?.maxOutputBytes === undefined
            ? {}
            : { maxOutputBytes: options.maxOutputBytes }),
        }),
      ),
      Effect.map((result) => ({
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.timedOut ? 124 : Number(result.code ?? 127),
      })),
      Effect.catch((cause) => Effect.succeed({ stdout: "", stderr: String(cause), code: 127 })),
    );
  };

  const listXsimDevices = (xsim: XsimRunner) =>
    runSimctlWith(xsim, ["list", "devices", "--json"], { timeoutMs: 20_000 }).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? parseSimctlDevicesJson(result.stdout).pipe(
              Effect.mapError(
                (cause) =>
                  new DeviceOperationError({
                    operation: "list",
                    reason: "invalid_payload",
                    cause,
                  }),
              ),
            )
          : Effect.fail(
              new DeviceOperationError({
                operation: "list",
                reason: "command_failed",
                cause: new Error(
                  result.stderr.trim() || result.stdout.trim() || "xsim list failed",
                ),
              }),
            ),
      ),
      Effect.tap((devices) =>
        Ref.set(iosDeviceIdsRef, new Set(devices.map((device) => device.id))),
      ),
    );

  const fetchXsimAx = (xsim: XsimRunner, udid: string): Effect.Effect<ReadonlyArray<XsimAxNode>> =>
    runSimctlWith(xsim, ["a11y", "snapshot", udid, "--json"], { timeoutMs: 10_000 }).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? parseSimctlAxJson(result.stdout).pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<XsimAxNode>),
            )
          : Effect.succeed([] as ReadonlyArray<XsimAxNode>),
      ),
    );

  const startXsimBridgeAndCli = Effect.fn("LocalDeviceHost.startXsimBridgeAndCli")(function* (
    xsim: XsimRunner,
  ) {
    const cliPath = yield* ensureXsimAgentCli(config.stateDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId,
            step: "installing xsim agent CLI",
            cause,
          }),
      ),
    );
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const bridge = yield* Effect.tryPromise({
      try: () =>
        startXsimServeSimBridge({
          listSimulators: () =>
            runPromise(
              listXsimDevices(xsim).pipe(
                Effect.orElseSucceed(() => [] as ReadonlyArray<DeviceHost.HostDevice>),
              ),
            ),
          resolveSocket: (udid) => runPromise(resolveXsimServeSocket(xsimStateDir, udid)),
          runSimctl: (simctlArgs, timeoutMs) =>
            runPromise(
              runSimctlWith(xsim, simctlArgs, timeoutMs === undefined ? undefined : { timeoutMs }),
            ),
          fetchAx: (udid) => runPromise(fetchXsimAx(xsim, udid)),
        }),
      catch: (cause) =>
        new DeviceHost.DeviceHostError({
          hostId,
          step: "starting the xsim serve-sim bridge",
          cause,
        }),
    });
    return { bridge, cliPath };
  });

  const ensureHubReady = Effect.fn("LocalDeviceHost.ensureHubReady")(function* (
    onPhase: (phase: "installing" | "starting", detail?: string) => Effect.Effect<void>,
  ): Effect.fn.Return<RunningHost, DeviceHost.DeviceHostError | NodeRuntimeUnavailableError> {
    const running = yield* Ref.get(runningRef);
    const xsim = hostPlatform === "linux" ? yield* resolveActiveXsimRunner : null;
    const sdk = yield* currentSdk;
    let env: NodeJS.ProcessEnv | undefined;
    // A dead hub's record stays until a replacement is published: the agent
    // daemon outlives the hub, and close needs its endpoint if the restart fails.
    if (running) {
      if (running.hub) {
        const alive = yield* running.hub.child.isRunning.pipe(Effect.orElseSucceed(() => false));
        if (alive) {
          const stamp = yield* emulatorStamp;
          if (stamp === running.hub.emulatorStamp) return running;
          // An updated emulator can change the camera overrides; replace the hub only if they did.
          env = yield* currentHubEnvironment;
          if (env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS === running.hub.emulatorExtraArgs) {
            const next = { ...running, hub: { ...running.hub, emulatorStamp: stamp } };
            yield* Ref.set(runningRef, next);
            return next;
          }
          yield* stopHub(running.hub);
        }
      } else if (running.xsimBridge && xsim && !sdk.root) {
        return running;
      } else {
        yield* stopXsimBridge(running.xsimBridge);
      }
    }

    if (xsim && !sdk.root) {
      yield* onPhase("starting");
      const { bridge, cliPath } = yield* startXsimBridgeAndCli(xsim);
      const next: RunningHost = {
        hub: null,
        xsimBridge: bridge,
        xsimRunner: xsim,
        xsimCliPath: cliPath,
        agentDevice: null,
        helpers: { serveSimAxSettings: null, serveSimCli: null },
      };
      yield* Ref.set(runningRef, next);
      return next;
    }

    const nodePath = yield* resolveNodeExecutable(
      "Local device support",
      yield* currentHostEnvironment,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, hostPlatform),
    );
    const installed = yield* isDeviceHubInstalled(config.baseDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (!installed) {
      const inventory = yield* summary;
      yield* onPhase("installing", deviceToolInstallMessage("device hub", inventory.tools?.hub));
    }
    const hubTool = yield* ensureDeviceHub(config.baseDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({
            hostId,
            step: "installing device support",
            cause,
          }),
      ),
    );
    yield* onPhase("starting");
    const hub = yield* spawnHub(hubTool, nodePath, env ?? (yield* currentHubEnvironment));
    const xsimPair = xsim
      ? running?.xsimBridge && running.xsimCliPath
        ? { bridge: running.xsimBridge, cliPath: running.xsimCliPath }
        : yield* startXsimBridgeAndCli(xsim).pipe(Effect.onError(() => stopHub(hub)))
      : null;
    const next = yield* Effect.gen(function* () {
      yield* pruneLocalDeviceTools(config.baseDir, nodePath, "hub").pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.ignore,
      );
      const candidate = helperPaths(hubTool);
      const [axExists, cliExists] = yield* Effect.all([
        // serve-sim-ax-settings and serve-sim.js target macOS CoreSimulator, not Linux xsim.
        hostPlatform === "darwin"
          ? fs.exists(candidate.serveSimAxSettings).pipe(Effect.orElseSucceed(() => false))
          : Effect.succeed(false),
        hostPlatform === "darwin"
          ? fs.exists(candidate.serveSimCli).pipe(Effect.orElseSucceed(() => false))
          : Effect.succeed(false),
      ]);
      const next: RunningHost = {
        hub,
        xsimBridge: xsimPair?.bridge ?? null,
        xsimRunner: xsim,
        xsimCliPath: xsimPair?.cliPath ?? null,
        agentDevice: running?.agentDevice ?? null,
        helpers: {
          serveSimAxSettings: axExists ? candidate.serveSimAxSettings : null,
          serveSimCli: cliExists ? candidate.serveSimCli : null,
        },
      };
      yield* Ref.set(runningRef, next);
      return next;
    }).pipe(
      Effect.onError(() =>
        Effect.all(
          [
            stopHub(hub),
            running?.xsimBridge === xsimPair?.bridge
              ? Effect.void
              : stopXsimBridge(xsimPair?.bridge),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      ),
    );
    yield* Ref.set(restartDelayRef, 0);
    yield* Effect.forkDetach(superviseHub(hub, hubTool));
    return next;
  });

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = (onPhase) =>
    startLock.withPermits(1)(ensureHubReady(onPhase).pipe(Effect.map(toReady)));

  const ensureAgentReady: DeviceHost.DeviceHost["Service"]["ensureAgentReady"] = (onPhase) =>
    startLock.withPermits(1)(
      Effect.gen(function* (): Generator<
        Effect.Effect<
          unknown,
          | DeviceHost.DeviceHostError
          | DeviceHost.DeviceHostTimeoutError
          | DeviceHost.AgentDeviceStartError
          | NodeRuntimeUnavailableError
        >,
        DeviceHost.DeviceHostAgentReady
      > {
        const running = yield* ensureHubReady(onPhase);
        if (!running.hub) {
          return { ...toReady(running), agentDevice: null };
        }
        if (running.agentDevice) {
          const agentDevice = yield* startAgentDeviceDaemon(
            running.agentDevice,
            running.hub.nodePath,
          );
          yield* Ref.set(runningRef, { ...running, agentDevice });
          return { ...toReady(running), agentDevice };
        }
        const installed = yield* isAgentDeviceInstalled(config.baseDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        if (!installed) {
          const inventory = yield* summary;
          yield* onPhase(
            "installing",
            deviceToolInstallMessage("agent tools", inventory.tools?.agent),
          );
        }
        const agentTool = yield* ensureAgentDevice(config.baseDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.mapError(
            (cause) =>
              new DeviceHost.DeviceHostError({
                hostId,
                step: "installing agent tools",
                cause,
              }),
          ),
        );
        yield* onPhase("starting");
        const agentDevice = yield* startAgentDeviceDaemon(agentTool, running.hub.nodePath);
        yield* pruneLocalDeviceTools(config.baseDir, running.hub.nodePath, "agent").pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.ignore,
        );
        const next = { ...running, agentDevice };
        yield* Ref.set(runningRef, next);
        return { ...toReady(next), agentDevice };
      }),
    );

  const helperPaths = (hubTool: DeviceToolPaths) => {
    const serveSimDist = path.join(
      hubTool.installDir,
      "node_modules",
      "expo-device-hub",
      "vendor",
      "serve-sim",
      "dist",
    );
    return {
      serveSimAxSettings: path.join(serveSimDist, "simax", "serve-sim-ax-settings"),
      serveSimCli: path.join(serveSimDist, "serve-sim.js"),
    };
  };

  const run: DeviceHost.DeviceHostReady["run"] = (command, args, options) => {
    if (hostPlatform === "linux" && command === "xcrun" && args[0] === "simctl") {
      return resolveActiveXsimRunner.pipe(
        Effect.flatMap((xsim) =>
          xsim
            ? runSimctlWith(xsim, args.slice(1), options)
            : Effect.succeed({
                stdout: "",
                stderr: "iOS Simulators on Linux need xsim.",
                code: 127,
              }),
        ),
      );
    }
    return currentSdk.pipe(
      Effect.flatMap((sdk) =>
        runner.run({
          command:
            command === "emulator" && sdk.root
              ? path.join(
                  sdk.root,
                  "emulator",
                  hostPlatform === "win32" ? "emulator.exe" : "emulator",
                )
              : command,
          args,
          cwd: workingDirectory,
          env: deviceHostEnvironment(environment, sdk.root, hostPlatform, path),
          timeout: Duration.millis(options?.timeoutMs ?? 20_000),
          timeoutBehavior: "timedOutResult",
          ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
          ...(options?.maxOutputBytes === undefined
            ? {}
            : { maxOutputBytes: options.maxOutputBytes }),
        }),
      ),
      Effect.map((result) => ({
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.timedOut ? 124 : Number(result.code ?? 127),
      })),
      Effect.catch((cause) => Effect.succeed({ stdout: "", stderr: String(cause), code: 127 })),
    );
  };

  const makeXsimDeviceOperations = (
    xsim: XsimRunner,
    bridge: XsimServeSimBridgeHandle,
    cliPath: string,
  ): DeviceHost.DeviceOperations => ({
    list: listXsimDevices(xsim).pipe(Effect.map((devices) => ({ devices, detail: undefined }))),
    boot: Effect.fn("LocalDeviceHost.xsimBoot")(function* (device) {
      const sock = yield* resolveXsimServeSocket(xsimStateDir, device.id);
      if (sock) return device.id;
      const result = yield* runSimctlWith(xsim, ["boot", device.id], { timeoutMs: 120_000 });
      if (result.code !== 0) {
        return yield* new DeviceBootError({
          hostId,
          deviceId: device.id,
          reason: result.code === 124 ? "timeout" : "launch_failed",
          diagnostics: (
            result.stderr.trim() ||
            result.stdout.trim() ||
            `simctl boot exited ${result.code}`
          ).slice(0, 2_000),
          cause: result,
        });
      }
      return device.id;
    }),
    attach: Effect.fn("LocalDeviceHost.xsimAttach")(function* (device) {
      const sock = yield* resolveXsimServeSocket(xsimStateDir, device.id);
      if (sock) return;
      const result = yield* runSimctlWith(xsim, ["boot", device.id], { timeoutMs: 120_000 });
      if (result.code !== 0) {
        return yield* new DeviceOperationError({
          operation: "attach",
          reason: "command_failed",
          cause: new Error(result.stderr.trim() || result.stdout.trim() || "xsim attach failed"),
        });
      }
    }),
    shutdown: (device) =>
      runSimctlWith(xsim, ["shutdown", device.id], { timeoutMs: 30_000 }).pipe(
        Effect.flatMap((result) =>
          result.code === 0
            ? Effect.void
            : Effect.fail(
                new DeviceOperationError({
                  operation: "shutdown",
                  reason: "command_failed",
                  cause: new Error(
                    result.stderr.trim() || result.stdout.trim() || "xsim shutdown failed",
                  ),
                }),
              ),
        ),
      ),
    screenshot: Effect.fn("LocalDeviceHost.xsimScreenshot")(function* (device) {
      const sock = yield* resolveXsimServeSocket(xsimStateDir, device.id);
      if (sock) {
        const direct = yield* Effect.tryPromise({
          try: () => xsimUnixRequest(sock, { path: "/screenshot.png" }),
          catch: (cause) =>
            new DeviceOperationError({ operation: "screenshot", reason: "request_failed", cause }),
        }).pipe(Effect.option);
        if (Option.isSome(direct) && direct.value.status === 200) {
          return new Uint8Array(direct.value.body);
        }
      }
      const tempFile = yield* fs
        .makeTempFile({ prefix: "pearcode-xsim-shot-", suffix: ".png" })
        .pipe(
          Effect.mapError(
            (cause) =>
              new DeviceOperationError({
                operation: "screenshot",
                reason: "command_failed",
                cause,
              }),
          ),
        );
      return yield* Effect.gen(function* () {
        const result = yield* runSimctlWith(
          xsim,
          ["io", device.id, "screenshot", "--type=png", tempFile],
          { timeoutMs: 20_000 },
        );
        if (result.code !== 0) {
          return yield* new DeviceOperationError({
            operation: "screenshot",
            reason: "command_failed",
            cause: new Error(
              result.stderr.trim() || result.stdout.trim() || "xsim screenshot failed",
            ),
          });
        }
        return yield* fs.readFile(tempFile).pipe(
          Effect.mapError(
            (cause) =>
              new DeviceOperationError({
                operation: "screenshot",
                reason: "command_failed",
                cause,
              }),
          ),
        );
      }).pipe(Effect.ensuring(fs.remove(tempFile, { force: true }).pipe(Effect.ignore)));
    }),
    agentEndpoint: (deviceId) =>
      Effect.succeed({
        baseUrl: bridge.origin,
        token: bridge.token,
        agentDeviceId: deviceId,
        entryPath: cliPath,
      }),
  });

  const isKnownIosDevice = Effect.fn("LocalDeviceHost.isKnownIosDevice")(function* (
    xsim: XsimRunner,
    deviceId: string,
  ) {
    const cached = yield* Ref.get(iosDeviceIdsRef);
    if (cached.has(deviceId)) return true;
    const listed = yield* listXsimDevices(xsim).pipe(Effect.orElseSucceed(() => []));
    return listed.some((device) => device.id === deviceId);
  });

  const toReady = (running: RunningHost): DeviceHost.DeviceHostReady => {
    if (!running.hub && running.xsimBridge && running.xsimRunner && running.xsimCliPath) {
      const bridge = running.xsimBridge;
      return {
        hub: {
          origin: bridge.origin,
          token: bridge.token,
        } satisfies DeviceHost.DeviceHubEndpoint,
        devices: makeXsimDeviceOperations(running.xsimRunner, bridge, running.xsimCliPath),
        nodePath: executablePath,
        run,
        helpers: running.helpers,
        releaseAgentSession: (session) =>
          releaseAgentDeviceSession(httpClient, { baseUrl: bridge.origin, token: bridge.token })(
            session,
          ),
      };
    }

    const hub = running.hub!;
    const hubOps = makeDeviceHubOperations({
      hostId,
      origin: hub.origin,
      token: hub.token,
      http: httpClient,
      run,
      platformAvailable: (platform) =>
        platformAvailability(platform).pipe(Effect.map((availability) => availability.available)),
      avdsAvailable: currentSdk.pipe(Effect.map((sdk) => sdk.emulator)),
    });

    if (running.xsimBridge && running.xsimRunner && running.xsimCliPath) {
      const bridge = running.xsimBridge;
      const xsimRunner = running.xsimRunner;
      const cliPath = running.xsimCliPath;
      const xsimOps = makeXsimDeviceOperations(xsimRunner, bridge, cliPath);
      const releaseXsim = releaseAgentDeviceSession(httpClient, {
        baseUrl: bridge.origin,
        token: bridge.token,
      });
      const releaseAndroid = running.agentDevice
        ? releaseAgentDeviceSession(httpClient, running.agentDevice)
        : undefined;
      return {
        hub: { origin: hub.origin, token: hub.token },
        upstream: (hubPath, search) => {
          const qs = search.size > 0 ? `?${search.toString()}` : "";
          if (hubPath.startsWith("/vendor/serve-sim/")) {
            return Effect.succeed({
              url: `${bridge.origin}${hubPath}${qs}`,
              headers: { authorization: `Bearer ${bridge.token}` },
              protocols: [],
            });
          }
          return Effect.succeed({
            url: `${hub.origin}${hubPath}${qs}`,
            headers: { authorization: `Bearer ${hub.token}` },
            protocols: [],
          });
        },
        devices: {
          list: Effect.all([xsimOps.list, hubOps.list], { concurrency: 2 }).pipe(
            Effect.map(([iosList, androidList]) => ({
              devices: [
                ...iosList.devices,
                ...androidList.devices.filter((device) => device.platform !== "ios"),
              ],
              detail: [iosList.detail, androidList.detail].filter(Boolean).join(" ") || undefined,
              ...(androidList.androidDiscoveryIncomplete !== undefined
                ? { androidDiscoveryIncomplete: androidList.androidDiscoveryIncomplete }
                : {}),
              ...(androidList.incompletePlatforms !== undefined
                ? { incompletePlatforms: androidList.incompletePlatforms }
                : {}),
            })),
          ),
          boot: (device, context) =>
            device.platform === "ios"
              ? xsimOps.boot(device, context)
              : hubOps.boot(device, context),
          attach: (device) =>
            device.platform === "ios" ? xsimOps.attach(device) : hubOps.attach(device),
          shutdown: (device) =>
            device.platform === "ios" ? xsimOps.shutdown(device) : hubOps.shutdown(device),
          screenshot: (device) =>
            device.platform === "ios" ? xsimOps.screenshot(device) : hubOps.screenshot(device),
          agentEndpoint: Effect.fn("LocalDeviceHost.dualAgentEndpoint")(function* (deviceId) {
            if (yield* isKnownIosDevice(xsimRunner, deviceId)) {
              return {
                baseUrl: bridge.origin,
                token: bridge.token,
                agentDeviceId: deviceId,
                entryPath: cliPath,
              };
            }
            if (!running.agentDevice) {
              return yield* new DeviceHostUnavailableError({
                hostId,
                hostLabel: LOCAL_DEVICE_HOST_LABEL,
                reason: "This host has no agent-device daemon.",
              });
            }
            return {
              baseUrl: running.agentDevice.baseUrl,
              token: running.agentDevice.token,
              agentDeviceId: deviceId,
              entryPath: running.agentDevice.entryPath,
            };
          }),
        },
        nodePath: hub.nodePath,
        run,
        helpers: running.helpers,
        releaseAgentSession: Effect.fn("LocalDeviceHost.dualReleaseAgentSession")(
          function* (session, deviceId) {
            if (yield* isKnownIosDevice(xsimRunner, deviceId)) {
              return yield* releaseXsim(session);
            }
            if (releaseAndroid) {
              return yield* releaseAndroid(session);
            }
          },
        ),
      };
    }

    return {
      hub: {
        origin: hub.origin,
        token: hub.token,
      } satisfies DeviceHost.DeviceHubEndpoint,
      devices: hubOps,
      nodePath: hub.nodePath,
      run,
      helpers: running.helpers,
      ...(running.agentDevice
        ? { releaseAgentSession: releaseAgentDeviceSession(httpClient, running.agentDevice) }
        : {}),
    };
  };

  const current: DeviceHost.DeviceHost["Service"]["current"] = Ref.get(runningRef).pipe(
    Effect.map((running) => (running ? toReady(running) : null)),
  );

  const stopAgent: DeviceHost.DeviceHost["Service"]["stopAgent"] = startLock.withPermits(1)(
    Effect.gen(function* () {
      yield* stopAgentDeviceDaemon;
      yield* Ref.update(runningRef, (running) =>
        running ? { ...running, agentDevice: null } : running,
      );
    }),
  );

  const stop: DeviceHost.DeviceHost["Service"]["stop"] = startLock.withPermits(1)(
    Effect.gen(function* () {
      const running = yield* Ref.getAndSet(runningRef, null);
      // Hub cleanup waits for its exit unbounded; it must not strand the detached agent daemon.
      yield* Effect.all(
        [
          stopHub(running?.hub).pipe(
            Effect.andThen(fs.remove(hubStatePath(), { force: true }).pipe(Effect.ignore)),
          ),
          stopXsimBridge(running?.xsimBridge),
          stopAgentDeviceDaemon,
        ],
        { concurrency: "unbounded", discard: true },
      );
    }),
  );

  yield* Effect.addFinalizer(() => stop);

  const host: DeviceHost.DeviceHost["Service"] = {
    id: hostId,
    label: LOCAL_DEVICE_HOST_LABEL,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady,
    current,
    stopAgent,
    stop,
  };
  return host;
});

export const layer = Layer.effect(DeviceHost.DeviceHost, make());

export const __testing = {
  AgentDeviceDaemonFile,
  androidSdk,
  platformReason,
  deviceHostEnvironment,
  hubEnvironment,
};
