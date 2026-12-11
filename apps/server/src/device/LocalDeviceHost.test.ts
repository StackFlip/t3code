// @effect-diagnostics nodeBuiltinImport:off -- Exercises live Unix sockets and temp executables.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { DeviceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as PlatformNodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as LocalDeviceHost from "./LocalDeviceHost.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as NetService from "@t3tools/shared/Net";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  AGENT_DEVICE_VERSION,
  DEVICE_HUB_VERSION,
  agentDeviceStateDir,
} from "./DeviceToolchain.ts";

const processOutput = (code: number, stdout = "", stderr = "", timedOut = false) => ({
  code: ChildProcessSpawner.ExitCode(code),
  stdout,
  stderr,
  timedOut,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const agentFixture = Effect.fn("agentFixture")(function* (
  startup: (
    stateDir: string,
  ) => Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
  avdOutput: ProcessRunner.ProcessRunOutput = processOutput(0),
  previousDaemon?: typeof LocalDeviceHost.__testing.AgentDeviceDaemonFile.Type,
  environment?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = "darwin",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-agent-start-" });
  const hub = {
    running: true,
    spawnFails: false,
    cleanup: Effect.void,
    cameraHelp: "",
    cameraProbes: 0,
    spawnedEnvironments: [] as Array<NodeJS.ProcessEnv | undefined>,
    spawnedArgs: [] as Array<ReadonlyArray<unknown>>,
  };
  const daemonStopRequested = yield* Deferred.make<ReadonlyArray<string>>();
  const stateDir = agentDeviceStateDir(path, path.join(baseDir, "userdata"));
  const daemonHealthy = yield* Ref.make(true);
  const runs: Array<ProcessRunner.ProcessRunInput> = [];
  for (const [name, version, entry] of [
    ["expo-device-hub", DEVICE_HUB_VERSION, "dist/server/cli.mjs"],
    ["agent-device", AGENT_DEVICE_VERSION, "bin/agent-device.mjs"],
  ]) {
    const installDir = path.join(baseDir, "tools", name!, version!);
    const entryPath = path.join(installDir, "node_modules", name!, entry!);
    yield* fs.makeDirectory(path.dirname(entryPath), { recursive: true });
    yield* fs.writeFileString(entryPath, "");
    yield* fs.writeFileString(path.join(installDir, ".install-complete"), version!);
  }
  if (previousDaemon) {
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.writeFileString(path.join(stateDir, "daemon.json"), JSON.stringify(previousDaemon));
  }
  const host = yield* LocalDeviceHost.make().pipe(
    Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
    Effect.provideService(HostProcess.Environment, environment ?? { HOME: baseDir, PATH: "" }),
    Effect.provideService(HostProcess.IsExecutable, false),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        hub.spawnFails
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                description: "Hub entry missing",
              }),
            )
          : Effect.addFinalizer(() => hub.cleanup).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (command._tag === "StandardCommand") hub.spawnedArgs.push(command.args);
                  return hub.spawnedEnvironments.push(
                    (
                      command as unknown as {
                        readonly options: { readonly env?: NodeJS.ProcessEnv };
                      }
                    ).options.env,
                  );
                }),
              ),
              Effect.as(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(123),
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.encodeText(
                    Stream.make("  Local:   http://localhost:1/?token=hub-token\n"),
                  ),
                  exitCode: Effect.never,
                  exitStatus: Effect.never,
                  isRunning: Effect.sync(() => hub.running),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                }),
              ),
            ),
      ),
    ),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => {
        runs.push(input);
        return input.args.includes("devices")
          ? startup(stateDir)
          : input.args.includes("daemon")
            ? Deferred.succeed(daemonStopRequested, input.args).pipe(Effect.as(processOutput(0)))
            : Effect.succeed(
                input.args.includes("-list-avds")
                  ? avdOutput
                  : input.args[0]?.startsWith("-help-camera-")
                    ? (hub.cameraProbes++, processOutput(0, hub.cameraHelp))
                    : processOutput(0),
              );
      },
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Ref.get(daemonHealthy).pipe(
          Effect.map((healthy) =>
            HttpClientResponse.fromWeb(
              request,
              new Response("ok", {
                status: request.url.endsWith("/health") && !healthy ? 503 : 200,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  yield* host.ensureReady(() => Effect.void);
  return { host, fs, baseDir, stateDir, hub, daemonHealthy, daemonStopRequested, runs };
});

describe("AgentDevice startup", () => {
  it.effect("restarts a cached daemon that no longer answers its health check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let attempts = 0;
      const { host, daemonHealthy } = yield* agentFixture((stateDir) =>
        Effect.gen(function* () {
          attempts++;
          yield* fs
            .writeFileString(
              `${stateDir}/daemon.json`,
              JSON.stringify({ httpPort: 12345 + attempts, token: `token-${attempts}` }),
            )
            .pipe(Effect.orDie);
          return processOutput(0);
        }),
      );
      const first = yield* host.ensureAgentReady(() => Effect.void);
      expect((yield* host.ensureAgentReady(() => Effect.void)).agentDevice).toEqual(
        first.agentDevice,
      );
      expect(attempts).toBe(1);

      yield* Ref.set(daemonHealthy, false);
      const restarted = yield* host.ensureAgentReady(() => Effect.void);
      expect(attempts).toBe(2);
      expect(restarted.agentDevice).toMatchObject({
        baseUrl: "http://127.0.0.1:12347",
        token: "token-2",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #41190 a daemon left by the previous pin keeps answering /health
  it.effect("hands a daemon recorded at another agent-device version to the pinned client", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const previous = { httpPort: 12345, token: "previous-token", version: "0.21.36" };
      const { host, runs } = yield* agentFixture(
        (stateDir) =>
          fs
            .writeFileString(
              `${stateDir}/daemon.json`,
              JSON.stringify({
                httpPort: 23456,
                token: "next-token",
                version: AGENT_DEVICE_VERSION,
              }),
            )
            .pipe(Effect.orDie, Effect.as(processOutput(0))),
        processOutput(0),
        previous,
      );
      const ready = yield* host.ensureAgentReady(() => Effect.void);
      expect(runs.filter((run) => run.args.includes("devices"))).toHaveLength(1);
      expect(ready.agentDevice).toMatchObject({
        baseUrl: "http://127.0.0.1:23456",
        token: "next-token",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports unknown nonzero exits without exposing arbitrary command output", () =>
    Effect.gen(function* () {
      const result = processOutput(2, "invalid JSON", "private credentials");
      const { host, stateDir } = yield* agentFixture(() => Effect.succeed(result));
      const error = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AgentDeviceStartError",
        reason: "command_failed",
        exitCode: 2,
        cause: result,
      });
      expect(error.message).toContain("exit code 2");
      expect(error.message).toContain(stateDir);
      expect(error.message).not.toContain("private credentials");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #51442 a registration without a start time left the client waiting forever
  it.effect("reports an unproven daemon registration when startup times out on it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const result = processOutput(1, "", "", true);
      const { host, daemonHealthy } = yield* agentFixture((stateDir) =>
        fs
          .writeFileString(
            `${stateDir}/daemon.json`,
            JSON.stringify({ httpPort: 12345, token: "test-token", pid: 4321 }),
          )
          .pipe(Effect.orDie, Effect.as(result)),
      );
      yield* Ref.set(daemonHealthy, false);
      expect(yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip)).toMatchObject({
        _tag: "AgentDeviceStartError",
        reason: "daemon_registration_unproven",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("starts the hub requiring a session token and keeps the one it prints", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { host, hub, baseDir } = yield* agentFixture(() => Effect.succeed(processOutput(0)));
      expect(hub.spawnedArgs[0]).toContain("--require-token");
      expect(hub.spawnedEnvironments[0]?.EXPO_DEVICE_HUB_STATE_DIR).toBe(
        path.join(baseDir, "userdata", "device", "hub"),
      );
      expect((yield* host.current)?.hub.token).toBe("hub-token");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #33552 a daemon left by a previous server survived every later graceful quit
  it.effect("stops a previous server's daemon with the current pin when its version is gone", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { host, baseDir, stateDir, runs } = yield* agentFixture(
        () => Effect.die("A session that never readies agent tools must not start the daemon"),
        processOutput(0),
        { httpPort: 12345, token: "previous-token", pid: process.pid, version: "0.0.1" },
      );
      yield* host.stop;
      expect(runs.find((run) => run.args.includes("daemon"))?.args).toEqual([
        path.join(
          baseDir,
          "tools",
          "agent-device",
          AGENT_DEVICE_VERSION,
          "node_modules",
          "agent-device",
          "bin",
          "agent-device.mjs",
        ),
        "daemon",
        "stop",
        "--state-dir",
        stateDir,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops the agent daemon while the hub is still shutting down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { host, hub, stateDir, daemonStopRequested } = yield* agentFixture((stateDir) =>
        fs
          .writeFileString(
            `${stateDir}/daemon.json`,
            JSON.stringify({ httpPort: 12345, token: "test-token" }),
          )
          .pipe(Effect.orDie, Effect.as(processOutput(0))),
      );
      yield* host.ensureAgentReady(() => Effect.void);
      const hubExited = yield* Deferred.make<void>();
      hub.cleanup = Deferred.await(hubExited);
      const stopping = yield* Effect.forkChild(host.stop);
      expect((yield* Deferred.await(daemonStopRequested)).slice(1)).toEqual([
        "daemon",
        "stop",
        "--state-dir",
        stateDir,
      ]);
      yield* Deferred.succeed(hubExited, undefined);
      yield* Fiber.join(stopping);
      expect(yield* fs.exists(`${stateDir}/hub.json`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const diagnose = (
  files: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = "darwin",
) =>
  LocalDeviceHost.__testing.platformReason("android").pipe(
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: (file) => Effect.succeed(files.includes(file)),
      }),
    ),
    Effect.provide(
      platform === "win32" ? PlatformNodePath.layerWin32 : PlatformNodePath.layerPosix,
    ),
  );

describe("device host environment", () => {
  // regression: #51442 agent-device runs a bare `powershell.exe` to read its own start time
  it.effect("puts Windows PowerShell ahead of PATH on Windows", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const env = LocalDeviceHost.__testing.deviceHostEnvironment(
        { SystemRoot: "C:\\Windows", Path: "C:\\shim;C:\\Windows\\System32" },
        null,
        "win32",
        path,
      );
      expect(env.PATH).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\shim;C:\\Windows\\System32",
      );
    }).pipe(Effect.provide(PlatformNodePath.layerWin32)),
  );
});

describe("Android SDK availability", () => {
  // regression: #30629 connected phones were hidden on hosts without emulator tooling
  it.effect("supports connected Android devices with only Platform-Tools installed", () =>
    Effect.gen(function* () {
      expect(yield* diagnose(["/sdk/platform-tools/adb"], { ANDROID_HOME: "/sdk" })).toBeNull();
      expect(yield* diagnose(["/sdk/emulator/emulator"], { ANDROID_HOME: "/sdk" })).toContain(
        "Platform-Tools are missing from /sdk",
      );
    }),
  );

  it.effect("discovers the standard macOS SDK when ANDROID_HOME is unset or incomplete", () =>
    Effect.gen(function* () {
      const root = "/test/home/Library/Android/sdk";
      const reason = yield* diagnose(
        [
          `${root}/platform-tools/adb`,
          `${root}/emulator/emulator`,
          `${root}/cmdline-tools/latest/bin/avdmanager`,
        ],
        { HOME: "/test/home" },
      );
      expect(reason).toBeNull();
      expect(
        yield* diagnose(
          [
            "/old-sdk/emulator/emulator",
            `${root}/platform-tools/adb`,
            `${root}/emulator/emulator`,
            `${root}/cmdline-tools/latest/bin/avdmanager`,
          ],
          { HOME: "/test/home", ANDROID_HOME: "/old-sdk" },
        ),
      ).toBeNull();
    }),
  );
});

it.effect.each([
  {
    name: "old SDK",
    front: "emulated webcam<N> none",
    back: "emulated virtualscene none",
    code: 0,
    extra: undefined,
    expected: "-camera-front emulated -camera-back emulated",
  },
  {
    name: "imagefile-capable SDK",
    front: "emulated imagefile:<path> none",
    back: "emulated imagefile:<path> none",
    code: 0,
    extra: undefined,
    expected: undefined,
  },
])("configures supported emulator cameras for $name", ({ front, back, code, extra, expected }) =>
  Effect.gen(function* () {
    const result = yield* LocalDeviceHost.__testing
      .hubEnvironment({ ANDROID_HOME: "/sdk", EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS: extra })
      .pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.UserId, 1000),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            expect(input.command).toBe("/sdk/emulator/emulator");
            expect(input.args[0]).toMatch(/^-help-camera-(front|back)$/);
            return Effect.succeed(
              processOutput(code, input.args[0] === "-help-camera-front" ? front : back),
            );
          },
        }),
        Effect.provide(NodeServices.layer),
      );
    expect(result.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS).toBe(expected);
  }),
);

it.effect("keeps local Android and iOS available without ffmpeg", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-ffmpeg-" });
    yield* fs.makeDirectory(`${baseDir}/bin`);
    yield* fs.writeFileString(`${baseDir}/bin/xcrun`, "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(`${baseDir}/bin/xcrun`, 0o755);
    for (const [directory, tool] of [
      ["platform-tools", "adb"],
      ["emulator", "emulator"],
      ["cmdline-tools/latest/bin", "avdmanager"],
    ]) {
      yield* fs.makeDirectory(`${baseDir}/sdk/${directory}`, { recursive: true });
      yield* fs.writeFileString(`${baseDir}/sdk/${directory}/${tool}`, "");
    }
    const onTestHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: baseDir,
          PATH: `${baseDir}/bin`,
          ANDROID_HOME: `${baseDir}/sdk`,
        }),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
    const host = yield* LocalDeviceHost.make().pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
      onTestHost,
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die(new Error("Readiness must not make network requests"))),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("Platform availability must not probe emulator video"),
      }),
    );
    expect((yield* onTestHost(host.summary)).platforms).toEqual([
      { platform: "ios", available: true, runtime: "xcode" },
      { platform: "android", available: true },
    ]);
    expect(yield* onTestHost(host.platformAvailability("android"))).toEqual({
      platform: "android",
      available: true,
    });
    expect(yield* onTestHost(host.platformAvailability("ios"))).toEqual({
      platform: "ios",
      available: true,
      runtime: "xcode",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "constructs and inspects an unconfigured host without installing or starting helpers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-consent-" });
      const host = yield* LocalDeviceHost.make().pipe(
        Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
        Effect.provideService(HostProcess.Environment, { HOME: baseDir, PATH: "" }),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.die(new Error("Host construction must not spawn processes")),
          ),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () => Effect.die(new Error("Host construction must not run commands")),
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() =>
            Effect.die(new Error("Host construction must not make network requests")),
          ),
        ),
      );
      expect(yield* host.current).toBeNull();
      const error = yield* host
        .ensureReady(() => Effect.die("Must not install without Node"))
        .pipe(Effect.flip, Effect.provideService(HostProcess.IsExecutable, true));
      expect(error.message).toContain("Local device support requires Node.js");
      expect(error.message).toContain("Install Node.js");
      yield* host.stop;
      expect(yield* fs.exists(`${baseDir}/tools`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "runs Linux xsim iOS simulators via XsimServeSimBridge without downloading device hub or agent-device",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-xsim-" });
      const xsimStateDir = NodePath.join(baseDir, "xsim-state");
      const udid = "XSIM-LOCAL-001";
      const sockDir = NodePath.join(xsimStateDir, "devices", udid, "session");
      NodeFS.mkdirSync(sockDir, { recursive: true });
      const sockPath = NodePath.join(sockDir, "serve.sock");
      const xsimBin = NodePath.join(baseDir, "xsim");
      NodeFS.writeFileSync(xsimBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);

      const sockServer = NodeHttp.createServer((req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, width: 390, height: 844 }));
          return;
        }
        if (req.url === "/screenshot.png") {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(fakePng);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              sockServer.listen(sockPath, () => resolve());
            }),
        ),
        () =>
          Effect.promise(() => new Promise<void>((resolve) => sockServer.close(() => resolve()))),
      );

      const runnerCalls: Array<ProcessRunner.ProcessRunInput> = [];
      const host = yield* LocalDeviceHost.make().pipe(
        Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
        Effect.provideService(HostProcess.Environment, {
          HOME: baseDir,
          PATH: NodePath.dirname(process.execPath),
          XSIM_BIN: xsimBin,
          XSIM_STATE_DIR: xsimStateDir,
        }),
        Effect.provideService(HostProcess.HomeDirectory, baseDir),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.die(new Error("xsim-only Linux mode must not spawn expo-device-hub")),
          ),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            runnerCalls.push(input);
            if (input.command === xsimBin && input.args.includes("list")) {
              return Effect.succeed(
                processOutput(
                  0,
                  JSON.stringify({
                    devices: {
                      "com.apple.CoreSimulator.SimRuntime.iOS-18-5": [
                        { udid, name: "iPhone 16 Pro", state: "Booted", isAvailable: true },
                      ],
                    },
                  }),
                ),
              );
            }
            if (input.command === xsimBin && input.args.includes("a11y")) {
              return Effect.succeed(
                processOutput(
                  0,
                  JSON.stringify({
                    screen_width_px: 1170,
                    screen_height_px: 2532,
                    scale: 3,
                    nodes: [
                      {
                        role: "Button",
                        label: "Continue",
                        identifier: "continue-btn",
                        bounds_pt: { x: 20, y: 700, width: 350, height: 48 },
                      },
                    ],
                  }),
                ),
              );
            }
            return Effect.succeed(processOutput(0, '{"ok":true}'));
          },
        }),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die(new Error("xsim-only Linux mode must not hit network"))),
        ),
      );

      expect(yield* host.platformAvailability("ios")).toEqual({
        platform: "ios",
        available: true,
        runtime: "xsim",
      });

      const agentReady = yield* host.ensureAgentReady(() => Effect.void);
      expect(agentReady.agentDevice).toBeNull();
      expect(agentReady.helpers.serveSimCli).toBeNull();
      expect(agentReady.helpers.serveSimAxSettings).toBeNull();
      const axResponse = yield* Effect.promise(
        () =>
          new Promise<ReadonlyArray<{ children?: ReadonlyArray<{ AXLabel?: string }> }>>(
            (resolve, reject) => {
              NodeHttp.get(
                `${agentReady.hub.origin}/vendor/serve-sim/helper/${udid}/ax`,
                { headers: { authorization: `Bearer ${agentReady.hub.token}` } },
                (res) => {
                  const chunks: Array<Buffer> = [];
                  res.on("data", (c: Buffer) => chunks.push(c));
                  res.on("end", () => {
                    try {
                      resolve(
                        JSON.parse(Buffer.concat(chunks).toString("utf8")) as ReadonlyArray<{
                          children?: ReadonlyArray<{ AXLabel?: string }>;
                        }>,
                      );
                    } catch (err) {
                      reject(err);
                    }
                  });
                },
              ).on("error", reject);
            },
          ),
      );
      expect(axResponse[0]?.children?.[0]?.AXLabel).toBe("Continue");
      const a11yCall = runnerCalls.find(
        (call) =>
          call.command === xsimBin && call.args.join(" ") === `simctl a11y snapshot ${udid} --json`,
      );
      expect(a11yCall).toBeDefined();
      const listed = yield* agentReady.devices.list;
      expect(listed.devices).toEqual([
        {
          id: DeviceId.make(udid),
          platform: "ios",
          name: "iPhone 16 Pro",
          version: "iOS 18.5",
          booted: true,
          physical: false,
        },
      ]);

      const shot = yield* agentReady.devices.screenshot(listed.devices[0]!);
      expect(Buffer.from(shot)).toEqual(fakePng);

      const endpoint = yield* agentReady.devices.agentEndpoint!(udid);
      expect(endpoint.entryPath).toContain("xsim-agent-cli.mjs");

      const appearance = yield* agentReady.run("xcrun", ["simctl", "appearance", udid, "dark"]);
      expect(appearance.code).toBe(0);
      const appearanceCall = runnerCalls.find(
        (call) =>
          call.command === xsimBin && call.args.join(" ") === `simctl appearance ${udid} dark`,
      );
      expect(appearanceCall).toBeDefined();
      expect(appearanceCall?.detached).toBeUndefined();

      const bootId = DeviceId.make("XSIM-LOCAL-BOOT");
      yield* agentReady.devices.boot({
        id: bootId,
        platform: "ios",
        name: "iPhone 17e",
        version: "iOS 26.5",
        booted: false,
        physical: false,
      });
      const bootCall = runnerCalls.find(
        (call) => call.command === xsimBin && call.args.join(" ") === `simctl boot ${bootId}`,
      );
      expect(bootCall?.detached).toBe(false);

      const bootStatus = yield* agentReady.run("xcrun", ["simctl", "bootstatus", udid, "-b"]);
      expect(bootStatus.code).toBe(0);
      const bootStatusCall = runnerCalls.find(
        (call) =>
          call.command === xsimBin && call.args.join(" ") === `simctl bootstatus ${udid} -b`,
      );
      expect(bootStatusCall?.detached).toBe(false);

      yield* host.stop;
      expect(yield* fs.exists(`${baseDir}/tools`)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("AgentDevice directory permissions and diagnostics", () => {
  it.effect(
    "strips group/other write bits on owned baseDir/stateDir, locks device dirs to 0700, and sets ELECTRON_RUN_AS_NODE=1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { host, baseDir, stateDir, hub, runs } = yield* agentFixture((agentStateDir) =>
          Effect.gen(function* () {
            yield* fs
              .writeFileString(
                `${agentStateDir}/daemon.json`,
                JSON.stringify({
                  httpPort: 45123,
                  token: "daemon-token",
                  version: AGENT_DEVICE_VERSION,
                }),
              )
              .pipe(Effect.orDie);
            return processOutput(0, JSON.stringify({ data: { devices: [] } }));
          }),
        );
        const userdataDir = path.join(baseDir, "userdata");
        const deviceDir = path.dirname(stateDir);
        yield* fs.chmod(baseDir, 0o775);
        yield* fs.chmod(userdataDir, 0o775);
        yield* fs.chmod(deviceDir, 0o775);
        yield* fs.chmod(stateDir, 0o775);

        yield* host.ensureAgentReady(() => Effect.void);

        expect((yield* fs.stat(baseDir)).mode & 0o022).toBe(0);
        expect((yield* fs.stat(userdataDir)).mode & 0o022).toBe(0);
        expect((yield* fs.stat(deviceDir)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(stateDir)).mode & 0o777).toBe(0o700);
        expect(hub.spawnedEnvironments[0]?.ELECTRON_RUN_AS_NODE).toBe("1");
        const deviceProbe = runs.find((entry) => entry.args.includes("devices"));
        expect(deviceProbe?.env?.ELECTRON_RUN_AS_NODE).toBe("1");

        yield* host.stop;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("surfaces daemon_state_root_unsafe detail message from agent-device JSON errors", () =>
    Effect.gen(function* () {
      const failureJson = JSON.stringify({
        success: false,
        error: {
          code: "COMMAND_FAILED",
          message:
            "Refusing to use the daemon state directory: ancestor is writable by group or others.",
          details: {
            reason: "daemon_state_root_unsafe",
            problem: "group-or-other-writable-ancestor",
          },
        },
      });
      const { host } = yield* agentFixture(() => Effect.succeed(processOutput(1, failureJson)));
      const error = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AgentDeviceStartError",
        reason: "daemon_state_root_unsafe",
        exitCode: 1,
      });
      expect(error.message).toContain(
        "Refusing to use the daemon state directory: ancestor is writable by group or others.",
      );
      yield* host.stop;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "omits macOS-only serve-sim-ax-settings helper on Linux hosts even when present on disk",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { host, baseDir } = yield* agentFixture(
          () => Effect.succeed(processOutput(0, JSON.stringify({ data: { devices: [] } }))),
          processOutput(0, "Pixel_9\n"),
          undefined,
          undefined,
          "linux",
        );
        const axSettingsPath = path.join(
          baseDir,
          "tools",
          "expo-device-hub",
          DEVICE_HUB_VERSION,
          "node_modules",
          "expo-device-hub",
          "vendor",
          "serve-sim",
          "dist",
          "simax",
          "serve-sim-ax-settings",
        );
        yield* fs.makeDirectory(path.dirname(axSettingsPath), { recursive: true });
        yield* fs.writeFileString(axSettingsPath, "");

        const ready = yield* host.ensureReady(() => Effect.void);
        expect(ready.helpers.serveSimAxSettings).toBeNull();

        yield* host.stop;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
