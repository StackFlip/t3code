// @effect-diagnostics nodeBuiltinImport:off -- Exercises live Unix sockets and temp executables.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  asciiToHidSequence,
  attachJpegStreamParser,
  encodeXsimInputEvent,
  formatRuntimeVersion,
  parseSimctlAxJson,
  parseSimctlDevicesJson,
  resolveXsimRunner,
  resolveXsimServeSocket,
  resolveXsimStateDir,
  simctlInvocation,
  XSIM_HARDWARE_BUTTON,
  xsimUnixRequest,
} from "./XsimRuntime.ts";

const makeRunOutput = (code: number, stdout = "", stderr = ""): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const withTempDir = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

describe("XsimRuntime", () => {
  it.effect("prefers explicit XSIM_BIN / XTOOLBOX_XSIM_BIN over PATH", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* withTempDir("t3-xsim-bin-");
        const explicitBin = NodePath.join(dir, "xsim-simctl");
        const pathDir = NodePath.join(dir, "bin");
        NodeFS.mkdirSync(pathDir, { recursive: true });
        const pathXsim = NodePath.join(pathDir, "xsim");
        NodeFS.writeFileSync(explicitBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        NodeFS.writeFileSync(pathXsim, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

        const resolved = yield* resolveXsimRunner().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.Environment, {
                XSIM_BIN: explicitBin,
                PATH: pathDir,
              }),
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: () => Effect.succeed(makeRunOutput(1)),
              }),
            ),
          ),
        );
        assert.deepEqual(resolved, { command: explicitBin, prefixArgs: [] });

        const inv = simctlInvocation(resolved!, ["list", "devices", "--json"]);
        assert.deepEqual(inv, { command: explicitBin, args: ["list", "devices", "--json"] });
      }),
    ),
  );

  it.effect("resolves xsim via xtoolbox which when explicit env vars are unset", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* withTempDir("t3-xtoolbox-which-");
        const managedXsim = NodePath.join(dir, "xsim");
        const xtoolboxBin = NodePath.join(dir, "xtoolbox");
        NodeFS.writeFileSync(managedXsim, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        NodeFS.writeFileSync(xtoolboxBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

        const runnerLayer = Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () => Effect.succeed(makeRunOutput(0, `${managedXsim}\n`)),
        });

        const resolved = yield* resolveXsimRunner().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.Environment, { XTOOLBOX_BIN: xtoolboxBin, PATH: dir }),
              runnerLayer,
            ),
          ),
        );
        assert.deepEqual(resolved, { command: xtoolboxBin, prefixArgs: ["simctl"] });
        assert.deepEqual(simctlInvocation(resolved!, ["boot", "U1"]), {
          command: xtoolboxBin,
          args: ["simctl", "boot", "U1"],
        });
      }),
    ),
  );

  it.effect("returns null off Linux hosts", () =>
    resolveXsimRunner().pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Environment, { XSIM_BIN: "/bin/sh" }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: () => Effect.succeed(makeRunOutput(1)),
          }),
        ),
      ),
      Effect.map((result) => assert.isNull(result)),
    ),
  );

  it("resolves XSIM_STATE_DIR, XTOOLBOX_STATE_DIR, XTOOLBOX_HOME, XDG_STATE_HOME, and runtime formatting", () => {
    assert.equal(
      resolveXsimStateDir({ XSIM_STATE_DIR: "/var/lib/xsim" }, "/home/tester"),
      "/var/lib/xsim",
    );
    assert.equal(
      resolveXsimStateDir({ XTOOLBOX_STATE_DIR: "/opt/state" }, "/home/tester"),
      "/opt/state/xsim",
    );
    assert.equal(
      resolveXsimStateDir({ XTOOLBOX_HOME: "/opt/xtb" }, "/home/tester"),
      "/opt/xtb/state/xsim",
    );
    assert.equal(
      resolveXsimStateDir({ XDG_STATE_HOME: "/home/tester/.state" }, "/home/tester"),
      "/home/tester/.state/xtoolbox/xsim",
    );
    assert.equal(
      resolveXsimStateDir({}, "/home/tester"),
      "/home/tester/.local/state/xtoolbox/xsim",
    );
    assert.equal(formatRuntimeVersion("com.apple.CoreSimulator.SimRuntime.iOS-18-5"), "iOS 18.5");
  });

  it.effect("parses simctl list devices JSON and ax JSON cleanly", () =>
    Effect.gen(function* () {
      const devices = yield* parseSimctlDevicesJson(
        JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-18-5": [
              { udid: "AAA-111", name: "iPhone 16 Pro", state: "Booted", isAvailable: true },
              { udid: "BBB-222", name: "iPhone SE", state: "Shutdown", isAvailable: true },
              { udid: "CCC-333", name: "Unavailable", state: "Shutdown", isAvailable: false },
            ],
          },
        }),
      );
      assert.deepEqual(devices, [
        {
          id: "AAA-111",
          platform: "ios",
          name: "iPhone 16 Pro",
          version: "iOS 18.5",
          booted: true,
          physical: false,
        },
        {
          id: "BBB-222",
          platform: "ios",
          name: "iPhone SE",
          version: "iOS 18.5",
          booted: false,
          physical: false,
        },
      ]);

      const ax = yield* parseSimctlAxJson(
        JSON.stringify([
          {
            type: "Button",
            AXLabel: "Sign In",
            frame: { x: 10, y: 20, width: 100, height: 44 },
            children: [],
          },
        ]),
      );
      assert.equal(ax.length, 1);
      assert.equal(ax[0]?.AXLabel, "Sign In");
      assert.equal(ax[0]?.frame.width, 100);
    }),
  );

  it("encodes 6-byte big-endian xsim InputEvent packets and ASCII HID steps", () => {
    assert.deepEqual(
      Array.from(encodeXsimInputEvent({ kind: "touchDown", x: 0.5, y: 0.25 })),
      [1, 0, 0x13, 0x88, 0x09, 0xc4],
    );
    assert.deepEqual(
      Array.from(encodeXsimInputEvent({ kind: "touchUp", x: 1.5, y: -0.2 })),
      [3, 0, 0x27, 0x10, 0x00, 0x00],
    );
    assert.deepEqual(Array.from(encodeXsimInputEvent({ kind: "home" })), [4, 0, 0, 0, 0, 0]);
    assert.deepEqual(
      Array.from(encodeXsimInputEvent({ kind: "keyPress", usage: 0x04, pressed: true })),
      [5, 0, 0x00, 0x04, 0x00, 0x01],
    );
    assert.deepEqual(
      Array.from(
        encodeXsimInputEvent({
          kind: "hardwareButtonTap",
          button: XSIM_HARDWARE_BUTTON.lock,
        }),
      ),
      [10, 0, 0x00, 0x01, 0x00, 0x00],
    );

    const steps = asciiToHidSequence("Hi!");
    assert.deepEqual(steps, [
      { usage: 0x0b, shift: true },
      { usage: 0x0c, shift: false },
      { usage: 0x1e, shift: true },
    ]);
  });

  it.effect(
    "resolves session.json serve.sock and exchanges Unix socket HTTP requests + MJPEG frames",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* withTempDir("t3-xsim-sock-");
          const udid = "UDID-1234";
          const customSockDir = NodePath.join(dir, "runtime-sock");
          const deviceDir = NodePath.join(dir, "devices", udid);
          NodeFS.mkdirSync(customSockDir, { recursive: true });
          NodeFS.mkdirSync(deviceDir, { recursive: true });
          const socketPath = NodePath.join(customSockDir, "serve.sock");
          NodeFS.writeFileSync(
            NodePath.join(deviceDir, "session.json"),
            JSON.stringify({ socket_dir: customSockDir }),
          );

          const server = NodeHttp.createServer((req, res) => {
            const chunks: Array<Buffer> = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
              if (req.url === "/health") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, width: 390, height: 844 }));
                return;
              }
              res.writeHead(200);
              res.end(Buffer.concat(chunks));
            });
          });

          yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.listen(socketPath, () => resolve());
                }),
            ),
            () =>
              Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
          );

          const resolvedSock = yield* resolveXsimServeSocket(dir, udid);
          assert.equal(resolvedSock, socketPath);

          const health = yield* Effect.promise(() =>
            xsimUnixRequest(socketPath, { path: "/health" }),
          );
          assert.equal(health.status, 200);
          assert.include(health.body.toString("utf8"), '"width":390');

          const frames: Array<Buffer> = [];
          const stream = new NodeStream.PassThrough();
          const detach = attachJpegStreamParser(stream, (jpeg) => frames.push(jpeg));
          const jpg1 = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
          const jpg2 = Buffer.from([0xff, 0xd8, 0xcc, 0xdd, 0xee, 0xff, 0xd9]);
          stream.write(Buffer.from("--xsimframe\r\nContent-Type: image/jpeg\r\n\r\n"));
          stream.write(jpg1.subarray(0, 3));
          stream.write(jpg1.subarray(3));
          stream.write(Buffer.from("\r\n--xsimframe\r\nContent-Type: image/jpeg\r\n\r\n"));
          stream.write(jpg2);
          stream.end();
          detach();

          assert.equal(frames.length, 2);
          assert.deepEqual(frames[0], jpg1);
          assert.deepEqual(frames[1], jpg2);
        }),
      ),
  );
});
