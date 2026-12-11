// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off abortControllerInEffect:off -- Exercises live Unix sockets, loopback HTTP/AVCC streams, and CLI subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { DeviceId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ensureXsimAgentCli } from "./XsimAgentCli.ts";
import { startXsimServeSimBridge } from "./XsimServeSimBridge.ts";

const encodeMaskedClientFrame = (payload: Buffer): Buffer => {
  const mask = NodeCrypto.randomBytes(4);
  const len = payload.byteLength;
  const header =
    len < 126
      ? Buffer.from([0x82, 0x80 | len])
      : Buffer.from([0x82, 0x80 | 126, (len >> 8) & 0xff, len & 0xff]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.byteLength; i += 1) {
    masked[i] = masked[i]! ^ mask[i % 4]!;
  }
  return Buffer.concat([header, mask, masked]);
};

const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);
const FAKE_PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);

const withTempDir = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

describe("XsimServeSimBridge", () => {
  it.effect(
    "enforces auth, streams AVCC seed frames, translates WS input, and runs xsim-agent-cli",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* withTempDir("t3-xsim-bridge-");
          const socketPath = NodePath.join(dir, "serve.sock");
          const receivedInputs: Array<Buffer> = [];
          const receivedOrientations: Array<string> = [];
          const launchedApps: Array<string> = [];
          const udid = "IOS-SIM-001";

          let resolveOrientationReceived: (() => void) | null = null;
          const orientationReceived = new Promise<void>((resolve) => {
            resolveOrientationReceived = resolve;
          });

          const sockServer = NodeHttp.createServer((req, res) => {
            const chunks: Array<Buffer> = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
              const body = Buffer.concat(chunks);
              if (req.url === "/health") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({ ok: true, width: 390, height: 844, orientation: "portrait" }),
                );
                return;
              }
              if (req.url === "/screenshot.png") {
                res.writeHead(200, { "content-type": "image/png" });
                res.end(FAKE_PNG);
                return;
              }
              if (req.url === "/stream.mjpeg") {
                res.writeHead(200, {
                  "content-type": "multipart/x-mixed-replace; boundary=xsimframe",
                });
                res.write("--xsimframe\r\nContent-Type: image/jpeg\r\n\r\n");
                res.write(FAKE_JPEG);
                res.write("\r\n");
                return;
              }
              if (req.url === "/input") {
                receivedInputs.push(body);
                res.writeHead(200);
                res.end("ok");
                return;
              }
              if (req.url === "/control/orientation") {
                receivedOrientations.push(body.toString("utf8"));
                resolveOrientationReceived?.();
                res.writeHead(200);
                res.end("ok");
                return;
              }
              res.writeHead(404);
              res.end();
            });
          });

          yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  sockServer.listen(socketPath, () => resolve());
                }),
            ),
            () =>
              Effect.promise(
                () => new Promise<void>((resolve) => sockServer.close(() => resolve())),
              ),
          );

          const bridge = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startXsimServeSimBridge({
                listSimulators: async () => [
                  {
                    id: DeviceId.make(udid),
                    platform: "ios",
                    name: "iPhone 16 Pro",
                    version: "iOS 18.5",
                    booted: true,
                    physical: false,
                  },
                ],
                resolveSocket: async (requested) => (requested === udid ? socketPath : null),
                runSimctl: async (args) => {
                  if (args[0] === "listapps") {
                    return { stdout: "com.example.App\n", stderr: "", code: 0 };
                  }
                  if (args[0] === "launch") {
                    launchedApps.push(args[2] ?? "");
                    return { stdout: `Launched ${args[2]}`, stderr: "", code: 0 };
                  }
                  return { stdout: "", stderr: "", code: 0 };
                },
                fetchAx: async () => [
                  {
                    type: "Button",
                    frame: { x: 100, y: 200, width: 190, height: 44 },
                    AXLabel: "Sign In",
                    AXUniqueId: "signin-btn",
                    AXValue: null,
                    enabled: true,
                    children: [],
                  },
                  {
                    type: "TextField",
                    frame: { x: 20, y: 100, width: 350, height: 40 },
                    AXLabel: "Email",
                    AXUniqueId: "email-field",
                    AXValue: null,
                    enabled: true,
                    children: [],
                  },
                ],
              }),
            ),
            (handle) => Effect.promise(() => handle.stop()),
          );

          const unauthRes = yield* Effect.promise(() => fetch(`${bridge.origin}/api/devices`));
          assert.equal(unauthRes.status, 401);

          const avccController = new AbortController();
          const avccRes = yield* Effect.promise(() =>
            fetch(`${bridge.origin}/vendor/serve-sim/helper/${udid}/stream.avcc`, {
              headers: { authorization: `Bearer ${bridge.token}` },
              signal: avccController.signal,
            }),
          );
          assert.equal(avccRes.status, 200);
          const reader = avccRes.body!.getReader();
          const firstPacket = yield* Effect.promise(async () => {
            let buf = Buffer.alloc(0);
            while (buf.byteLength < 5 + FAKE_JPEG.byteLength) {
              const next = await reader.read();
              if (next.done) break;
              buf = Buffer.concat([buf, Buffer.from(next.value)]);
            }
            avccController.abort();
            return buf;
          });
          assert.equal(firstPacket.readUInt32BE(0), 1 + FAKE_JPEG.byteLength);
          assert.equal(firstPacket[4], 0x04);
          assert.deepEqual(firstPacket.subarray(5, 5 + FAKE_JPEG.byteLength), FAKE_JPEG);

          const wsMessages: Array<Buffer> = [];
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const req = NodeHttp.request(
                  `${bridge.origin}/vendor/serve-sim/helper/ws?device=${udid}`,
                  {
                    headers: {
                      authorization: `Bearer ${bridge.token}`,
                      connection: "Upgrade",
                      upgrade: "websocket",
                      "sec-websocket-version": "13",
                      "sec-websocket-key": NodeCrypto.randomBytes(16).toString("base64"),
                    },
                  },
                );
                req.on("error", reject);
                req.on("upgrade", (_res, socket, head) => {
                  let buf = Buffer.from(head);
                  let sentInputs = false;
                  const drain = () => {
                    while (buf.byteLength >= 2) {
                      let len = buf[1]! & 0x7f;
                      let offset = 2;
                      if (len === 126) {
                        if (buf.byteLength < 4) return;
                        len = buf.readUInt16BE(2);
                        offset = 4;
                      }
                      if (buf.byteLength < offset + len) return;
                      wsMessages.push(buf.subarray(offset, offset + len));
                      buf = buf.subarray(offset + len);
                    }
                    if (!sentInputs && wsMessages.length >= 2) {
                      sentInputs = true;
                      socket.write(
                        encodeMaskedClientFrame(
                          Buffer.concat([
                            Buffer.from([0x03]),
                            Buffer.from(JSON.stringify({ type: "begin", x: 0.5, y: 0.5 })),
                          ]),
                        ),
                      );
                      socket.write(
                        encodeMaskedClientFrame(
                          Buffer.concat([
                            Buffer.from([0x04]),
                            Buffer.from(JSON.stringify({ button: "home" })),
                          ]),
                        ),
                      );
                      socket.write(
                        encodeMaskedClientFrame(
                          Buffer.concat([
                            Buffer.from([0x06]),
                            Buffer.from(JSON.stringify({ type: "down", usage: 0x04 })),
                          ]),
                        ),
                      );
                      socket.write(
                        encodeMaskedClientFrame(
                          Buffer.concat([
                            Buffer.from([0x07]),
                            Buffer.from(JSON.stringify({ orientation: "landscape_left" })),
                          ]),
                        ),
                      );
                      void orientationReceived.then(() => {
                        socket.end();
                        resolve();
                      });
                    }
                  };
                  socket.on("error", reject);
                  socket.on("data", (chunk: Buffer) => {
                    buf = Buffer.concat([buf, chunk]);
                    drain();
                  });
                  drain();
                });
                req.end();
              }),
          );

          assert.equal(wsMessages[0]?.[0], 0x82);
          assert.equal(wsMessages[1]?.[0], 0x83);
          assert.isTrue(receivedInputs.some((pkt) => pkt[0] === 1));
          assert.isTrue(receivedInputs.some((pkt) => pkt[0] === 4));
          assert.isTrue(receivedInputs.some((pkt) => pkt[0] === 5 && pkt[3] === 0x04));
          assert.deepEqual(receivedOrientations, ["landscape-left"]);

          const cliPath = yield* ensureXsimAgentCli(dir).pipe(Effect.provide(NodeServices.layer));
          const configPath = NodePath.join(dir, "agent-config.json");
          NodeFS.writeFileSync(
            configPath,
            JSON.stringify({ daemonBaseUrl: bridge.origin, daemonAuthToken: bridge.token }),
          );
          const runCli = (args: ReadonlyArray<string>) =>
            new Promise<string>((resolve, reject) => {
              NodeChildProcess.execFile(
                process.execPath,
                [cliPath, ...args, "--config", configPath, "--session", "t3-test", "--udid", udid],
                { encoding: "utf8" },
                (error, stdout, stderr) => {
                  if (error) reject(new Error(`${error.message}\n${stderr}`));
                  else resolve(stdout);
                },
              );
            });

          assert.include(yield* Effect.promise(() => runCli(["apps"])), "com.example.App");
          yield* Effect.promise(() => runCli(["open", "com.example.App"]));
          assert.deepEqual(launchedApps, ["com.example.App"]);

          const snap = yield* Effect.promise(() => runCli(["snapshot", "-i"]));
          assert.include(snap, "@e1 [Button]");
          assert.include(snap, "@e2 [TextField]");

          const countBefore = receivedInputs.length;
          yield* Effect.promise(() => runCli(["press", "@e1"]));
          yield* Effect.promise(() => runCli(["fill", "@e2", "hi"]));
          yield* Effect.promise(() => runCli(["home"]));
          assert.isAbove(receivedInputs.length, countBefore + 3);

          const shotPath = NodePath.join(dir, "shot.png");
          yield* Effect.promise(() => runCli(["screenshot", shotPath]));
          assert.deepEqual(NodeFS.readFileSync(shotPath), FAKE_PNG);

          const rpcClose = yield* Effect.promise(() =>
            fetch(`${bridge.origin}/rpc`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${bridge.token}`,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: "t3-test",
                method: "agent_device.command",
                params: { command: "close", session: "t3-test", positionals: [], flags: {} },
              }),
            }),
          );
          assert.equal(rpcClose.status, 200);
        }),
      ),
  );
});
