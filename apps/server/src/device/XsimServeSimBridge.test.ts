// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off abortControllerInEffect:off -- Exercises live Unix sockets, loopback HTTP/AVCC streams, and CLI subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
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

  it.effect(
    "caches resolveSocket, exposes keyframe/foreground routes, streams /appstate SSE, and coalesces touch moves",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* withTempDir("t3-xsim-bridge-features-");
          const socketPath = NodePath.join(dir, "serve.sock");
          const udid = "IOS-SIM-CACHE";
          let resolveSocketCount = 0;
          let keyframeCalls = 0;
          let upstreamForeground: {
            bundleId: string | null;
            pid?: number;
            isReactNative?: boolean;
          } = {
            bundleId: "com.example.First",
            pid: 101,
            isReactNative: true,
          };
          const receivedInputs: Array<Buffer> = [];
          let resolveFirstInputSeen!: () => void;
          const firstInputSeen = new Promise<void>((r) => {
            resolveFirstInputSeen = r;
          });
          let releaseFirstInput!: () => void;
          const firstInputRelease = new Promise<void>((r) => {
            releaseFirstInput = r;
          });
          let resolveTouchEndSeen!: () => void;
          const touchEndSeen = new Promise<void>((r) => {
            resolveTouchEndSeen = r;
          });

          const sockServer = NodeHttp.createServer((req, res) => {
            const chunks: Array<Buffer> = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
              if (req.url === "/health") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({ ok: true, width: 390, height: 844, orientation: "portrait" }),
                );
                return;
              }
              if (req.url === "/foreground") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(upstreamForeground));
                return;
              }
              if (req.url === "/control/keyframe" && req.method === "POST") {
                keyframeCalls += 1;
                res.writeHead(200, { "content-type": "application/json" });
                res.end('{"ok":true}');
                return;
              }
              if (req.url === "/input" && req.method === "POST") {
                const pkt = Buffer.concat(chunks);
                receivedInputs.push(pkt);
                if (receivedInputs.length === 1) {
                  resolveFirstInputSeen();
                  void firstInputRelease.then(() => {
                    res.writeHead(200);
                    res.end("ok");
                  });
                  return;
                }
                if (pkt[0] === 3) resolveTouchEndSeen();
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
                listSimulators: async () => [],
                resolveSocket: async (requested) => {
                  resolveSocketCount += 1;
                  return requested === udid ? socketPath : null;
                },
                runSimctl: async () => ({ stdout: "", stderr: "", code: 0 }),
                fetchAx: async () => [],
              }),
            ),
            (handle) => Effect.promise(() => handle.stop()),
          );

          const auth = { authorization: `Bearer ${bridge.token}` };
          const h1 = yield* Effect.promise(() =>
            fetch(`${bridge.origin}/vendor/serve-sim/helper/${udid}/health`, { headers: auth }),
          );
          assert.equal(h1.status, 200);
          const fgRes = yield* Effect.promise(() =>
            fetch(`${bridge.origin}/vendor/serve-sim/helper/${udid}/foreground`, { headers: auth }),
          );
          assert.equal(fgRes.status, 200);
          assert.include(
            yield* Effect.promise(() => fgRes.text()),
            '"bundleId":"com.example.First"',
          );
          assert.equal(resolveSocketCount, 1);

          const kfRes = yield* Effect.promise(() =>
            fetch(`${bridge.origin}/vendor/serve-sim/helper/${udid}/keyframe`, {
              method: "POST",
              headers: auth,
            }),
          );
          assert.equal(kfRes.status, 200);
          assert.equal(keyframeCalls, 1);

          const sseController = new AbortController();
          const sseRes = yield* Effect.promise(() =>
            fetch(`${bridge.origin}/vendor/serve-sim/appstate?device=${udid}`, {
              headers: auth,
              signal: sseController.signal,
            }),
          );
          assert.equal(sseRes.status, 200);
          const sseReader = sseRes.body!.getReader();
          const sseDecoder = new TextDecoder();
          const sseText = yield* Effect.promise(async () => {
            let acc = "";
            for (let i = 0; i < 6; i += 1) {
              const chunk = await sseReader.read();
              if (chunk.done) break;
              acc += sseDecoder.decode(chunk.value, { stream: true });
              if (acc.includes("com.example.First")) break;
            }
            sseController.abort();
            return acc;
          });
          assert.include(sseText, '"bundleId":"com.example.First"');
          upstreamForeground = { bundleId: "com.example.Second", pid: 202 };

          // Burst several touch moves behind a down event, followed by up, over WS.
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
                req.on("upgrade", (_res, socket) => {
                  const sendTouch = (type: "begin" | "move" | "end", x: number, y: number) => {
                    socket.write(
                      encodeMaskedClientFrame(
                        Buffer.concat([
                          Buffer.from([0x03]),
                          Buffer.from(JSON.stringify({ type, x, y })),
                        ]),
                      ),
                    );
                  };
                  const pongFrame = Buffer.from([0x8a, 0x04, 0x50, 0x4f, 0x4e, 0x47]);
                  const pingFrame = Buffer.from([0x89, 0x84, 0, 0, 0, 0, 0x50, 0x4f, 0x4e, 0x47]);
                  let rx = Buffer.alloc(0);
                  let phase = 0;
                  socket.on("data", (chunk: Buffer) => {
                    rx = Buffer.concat([rx, chunk]);
                    if (phase === 1 && rx.includes(pongFrame)) {
                      phase = 2;
                      releaseFirstInput();
                      void touchEndSeen.then(() => {
                        socket.end();
                        resolve();
                      });
                    }
                  });
                  socket.on("error", reject);
                  sendTouch("begin", 0.1, 0.1);
                  void firstInputSeen.then(() => {
                    phase = 1;
                    sendTouch("move", 0.2, 0.2);
                    sendTouch("move", 0.3, 0.3);
                    sendTouch("move", 0.9, 0.9);
                    sendTouch("end", 0.9, 0.9);
                    socket.write(pingFrame);
                  });
                });
                req.end();
              }),
          );

          assert.equal(receivedInputs[0]?.[0], 1);
          assert.equal(receivedInputs.at(-1)?.[0], 3);
          const moves = receivedInputs.filter((pkt) => pkt[0] === 2);
          assert.isBelow(moves.length, 3);
          assert.equal(moves.at(-1)?.readUInt16BE(2), 9000);
        }),
      ),
  );

  it.effect(
    "streams H.264 XSF0 into AVCC envelopes and forwards touch input over a single persistent /ws socket",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* withTempDir("t3-xsim-h264-ws-");
          const socketPath = NodePath.join(dir, "serve.sock");
          const udid = "IOS-SIM-H264";
          const sps = Buffer.from([0x67, 0x64, 0x00, 0x28, 0xac]);
          const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
          const idr = Buffer.from([0x65, 0x88, 0x84, 0x21]);
          const delta = Buffer.from([0x41, 0x9a, 0x22, 0x33]);
          const lenPrefix = (nal: Buffer) => {
            const out = Buffer.allocUnsafe(4 + nal.byteLength);
            out.writeUInt32BE(nal.byteLength, 0);
            nal.copy(out, 4);
            return out;
          };
          const buildXsf0 = (seq: bigint, payload: Buffer) => {
            const hdr = Buffer.allocUnsafe(25);
            hdr.write("XSF0", 0, "ascii");
            hdr[4] = 1;
            hdr.writeUInt32BE(1170, 5);
            hdr.writeUInt32BE(2532, 9);
            hdr.writeBigUInt64BE(seq, 13);
            hdr.writeUInt32BE(payload.byteLength, 21);
            return Buffer.concat([hdr, payload]);
          };

          const keyPayload = Buffer.concat([lenPrefix(sps), lenPrefix(pps), lenPrefix(idr)]);
          const deltaPayload = lenPrefix(delta);
          let wsUpgrades = 0;
          const httpInputs: Array<Buffer> = [];
          const wsInputs: Array<Buffer> = [];
          const upstreamSockets = new Set<NodeNet.Socket>();

          let resolveInputsReady: (() => void) | null = null;
          const inputsReady = new Promise<void>((resolve) => {
            resolveInputsReady = resolve;
          });

          const sockServer = NodeHttp.createServer((req, res) => {
            const chunks: Array<Buffer> = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
              if (req.url === "/health") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({ ok: true, width: 390, height: 844, orientation: "portrait" }),
                );
                return;
              }
              if (req.url === "/stream.xsf0?codec=h264&fps=60") {
                res.writeHead(200, { "content-type": "application/octet-stream" });
                res.write(buildXsf0(1n, keyPayload));
                res.write(buildXsf0(2n, deltaPayload));
                return;
              }
              if (req.url === "/input") {
                httpInputs.push(Buffer.concat(chunks));
                res.writeHead(200);
                res.end("ok");
                return;
              }
              res.writeHead(404);
              res.end();
            });
          });

          sockServer.on("upgrade", (req, socket: NodeNet.Socket, head) => {
            if (req.url !== "/ws") {
              socket.destroy();
              return;
            }
            wsUpgrades += 1;
            upstreamSockets.add(socket);
            socket.on("close", () => upstreamSockets.delete(socket));
            const accept = NodeCrypto.createHash("sha1")
              .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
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
            let rx = Buffer.from(head);
            const parseFrames = () => {
              while (rx.byteLength >= 2) {
                const masked = (rx[1]! & 0x80) !== 0;
                const len = rx[1]! & 0x7f;
                const maskLen = masked ? 4 : 0;
                if (rx.byteLength < 2 + maskLen + len) return;
                const maskKey = masked ? rx.subarray(2, 6) : null;
                const payload = Buffer.from(rx.subarray(2 + maskLen, 2 + maskLen + len));
                rx = rx.subarray(2 + maskLen + len);
                if (maskKey) {
                  for (let i = 0; i < payload.byteLength; i += 1) {
                    payload[i] = payload[i]! ^ maskKey[i % 4]!;
                  }
                }
                wsInputs.push(payload);
                if (wsInputs.length >= 3) resolveInputsReady?.();
              }
            };
            socket.on("data", (chunk: Buffer) => {
              rx = Buffer.concat([rx, chunk]);
              parseFrames();
            });
            parseFrames();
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
                () =>
                  new Promise<void>((resolve) => {
                    for (const sock of upstreamSockets) sock.destroy();
                    sockServer.close(() => resolve());
                  }),
              ),
          );

          const bridge = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startXsimServeSimBridge({
                listSimulators: async () => [],
                resolveSocket: async (requested) => (requested === udid ? socketPath : null),
                runSimctl: async () => ({ stdout: "", stderr: "", code: 0 }),
                fetchAx: async () => [],
              }),
            ),
            (handle) => Effect.promise(() => handle.stop()),
          );

          const avccController = new AbortController();
          const avccRes = yield* Effect.promise(() =>
            fetch(`${bridge.origin}/vendor/serve-sim/helper/${udid}/stream.avcc`, {
              headers: { authorization: `Bearer ${bridge.token}` },
              signal: avccController.signal,
            }),
          );
          assert.equal(avccRes.status, 200);
          const reader = avccRes.body!.getReader();
          const envelopes = yield* Effect.promise(async () => {
            const parsed: Array<{ readonly tag: number; readonly payload: Buffer }> = [];
            let buf = Buffer.alloc(0);
            while (parsed.length < 3) {
              while (buf.byteLength >= 4) {
                const frameLen = buf.readUInt32BE(0);
                if (buf.byteLength < 4 + frameLen) break;
                parsed.push({
                  tag: buf[4]!,
                  payload: Buffer.from(buf.subarray(5, 4 + frameLen)),
                });
                buf = buf.subarray(4 + frameLen);
                if (parsed.length >= 3) break;
              }
              if (parsed.length >= 3) break;
              const next = await reader.read();
              if (next.done) break;
              buf = Buffer.concat([buf, Buffer.from(next.value)]);
            }
            avccController.abort();
            return parsed;
          });

          assert.equal(envelopes.length, 3);
          assert.equal(envelopes[0]!.tag, 0x01);
          assert.equal(envelopes[0]!.payload[1], 0x64);
          assert.equal(envelopes[1]!.tag, 0x02);
          assert.deepEqual(envelopes[1]!.payload, lenPrefix(idr));
          assert.equal(envelopes[2]!.tag, 0x03);
          assert.deepEqual(envelopes[2]!.payload, deltaPayload);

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
                  let received = 0;
                  let sent = false;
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
                      received += 1;
                      buf = buf.subarray(offset + len);
                    }
                    if (!sent && received >= 2) {
                      sent = true;
                      socket.write(
                        encodeMaskedClientFrame(
                          Buffer.concat([
                            Buffer.from([0x03]),
                            Buffer.from(JSON.stringify({ type: "begin", x: 0.1, y: 0.2 })),
                          ]),
                        ),
                      );
                      socket.write(
                        encodeMaskedClientFrame(
                          Buffer.concat([
                            Buffer.from([0x03]),
                            Buffer.from(JSON.stringify({ type: "move", x: 0.5, y: 0.5 })),
                          ]),
                        ),
                      );
                      socket.write(
                        encodeMaskedClientFrame(
                          Buffer.concat([
                            Buffer.from([0x03]),
                            Buffer.from(JSON.stringify({ type: "end", x: 0.9, y: 0.8 })),
                          ]),
                        ),
                      );
                      void inputsReady.then(() => {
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

          assert.equal(wsUpgrades, 1);
          assert.equal(httpInputs.length, 0);
          assert.deepEqual(
            wsInputs.map((pkt) => Array.from(pkt)),
            [
              [1, 0, 0x03, 0xe8, 0x07, 0xd0],
              [2, 0, 0x13, 0x88, 0x13, 0x88],
              [3, 0, 0x23, 0x28, 0x1f, 0x40],
            ],
          );
        }),
      ),
  );
});
