import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const CLI_DIR = "device";
const CLI_NAME = "xsim-agent-cli.mjs";

const XSIM_AGENT_CLI_SOURCE = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const VALUE_FLAGS = new Set([
  "--config",
  "--session",
  "--platform",
  "--udid",
  "--device",
  "--daemon-base-url",
  "--daemon-auth-token",
  "-d",
]);

const HELP_TEXT = \`xsim-agent-cli: Pear Code Linux xsim device automation CLI

Commands:
  apps                        List installed apps on the simulator
  open <bundleId>             Launch an installed app by bundle identifier
  snapshot [-i]               Inspect simulator accessibility tree and assign @eN refs
  press <@ref | x y>          Tap an @ref or screen coordinate
  tap <@ref | x y>            Alias for press
  fill <@ref> <text>          Focus @ref and type ASCII text via HID keyboard events
  type <text>                 Type ASCII text via HID keyboard events
  home                        Press simulator Home button
  lock                        Press simulator Lock button
  appSwitcher                 Open iOS app switcher
  rotate <orientation>        Set orientation (portrait|landscape-left|landscape-right|portrait-upside-down)
  screenshot [outPath]        Capture PNG screenshot (writes outPath when provided)
  clipboard [text]            Read or write simulator clipboard
  shake                       Trigger shake gesture
  close                       Release this agent-device session
\`;

const argv = process.argv.slice(2);
const positionals = [];
let configPath = "";
let session = "";
let udid = "";
let daemonBaseUrl = "";
let daemonAuthToken = "";
let json = false;
let interactive = false;
let help = argv.length === 0;

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--") {
    for (let j = i + 1; j < argv.length; j += 1) positionals.push(argv[j]);
    break;
  }
  if (arg === "-h" || arg === "--help") {
    help = true;
    continue;
  }
  if (arg === "--version" || arg === "version") {
    console.log("xsim-agent-cli 1.0.0");
    process.exit(0);
  }
  if (arg === "--json") {
    json = true;
    continue;
  }
  if (arg === "-i" || arg === "--interactive") {
    interactive = true;
    continue;
  }
  const eqIndex = arg.indexOf("=");
  const flagName = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
  if (VALUE_FLAGS.has(flagName)) {
    const value = eqIndex >= 0 ? arg.slice(eqIndex + 1) : argv[++i] ?? "";
    if (flagName === "--config") configPath = value;
    else if (flagName === "--session") session = value;
    else if (flagName === "--udid" || flagName === "--device" || flagName === "-d") udid = value;
    else if (flagName === "--daemon-base-url") daemonBaseUrl = value;
    else if (flagName === "--daemon-auth-token") daemonAuthToken = value;
    continue;
  }
  if (arg.startsWith("-")) continue;
  positionals.push(arg);
}

const command = positionals[0] ?? "";
const args = positionals.slice(1);

if (help || command === "help") {
  console.log(HELP_TEXT);
  process.exit(0);
}

if (configPath) {
  try {
    const cfg = JSON.parse(readFileSync(configPath, "utf8"));
    if (!daemonBaseUrl && typeof cfg.daemonBaseUrl === "string") daemonBaseUrl = cfg.daemonBaseUrl;
    if (!daemonAuthToken && typeof cfg.daemonAuthToken === "string") {
      daemonAuthToken = cfg.daemonAuthToken;
    }
  } catch (error) {
    console.error("Failed to read agent-device config:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (!daemonBaseUrl || !daemonAuthToken) {
  console.error("Missing daemon endpoint configuration. Pass --config or call device_open first.");
  process.exit(1);
}

const resolvedArgs = command === "screenshot" && args[0] ? [resolve(args[0]), ...args.slice(1)] : args;
const endpointUrl = new URL("/v1/xsim-agent", daemonBaseUrl.endsWith("/") ? daemonBaseUrl : daemonBaseUrl + "/");

const response = await fetch(endpointUrl, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: "Bearer " + daemonAuthToken,
  },
  body: JSON.stringify({
    session,
    udid,
    command,
    args: resolvedArgs,
    json,
    interactive,
  }),
});

const rawBody = await response.text();
let parsed = null;
try {
  parsed = JSON.parse(rawBody);
} catch {
  parsed = null;
}

if (parsed && typeof parsed === "object") {
  if (typeof parsed.stdout === "string" && parsed.stdout.length > 0) {
    process.stdout.write(parsed.stdout.endsWith("\\n") ? parsed.stdout : parsed.stdout + "\\n");
  }
  if (typeof parsed.stderr === "string" && parsed.stderr.length > 0) {
    process.stderr.write(parsed.stderr.endsWith("\\n") ? parsed.stderr : parsed.stderr + "\\n");
  }
  if (!response.ok && !parsed.stderr) {
    console.error(parsed.error ?? "xsim agent command failed with HTTP " + response.status);
  }
  process.exit(typeof parsed.exitCode === "number" ? parsed.exitCode : response.ok ? 0 : 1);
}

if (rawBody) {
  if (response.ok) process.stdout.write(rawBody);
  else process.stderr.write(rawBody);
}
process.exit(response.ok ? 0 : 1);
`;

/** Ensures `<stateDir>/device/xsim-agent-cli.mjs` exists and returns its path. */
export const ensureXsimAgentCli = Effect.fn("XsimAgentCli.ensure")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(stateDir, CLI_DIR);
  const cliPath = path.join(dir, CLI_NAME);
  yield* fs.makeDirectory(dir, { recursive: true });
  const existing = yield* fs.readFileString(cliPath).pipe(Effect.orElseSucceed(() => ""));
  if (existing !== XSIM_AGENT_CLI_SOURCE) {
    const tempPath = yield* fs.makeTempFile({ directory: dir, prefix: ".xsim-agent-" });
    yield* Effect.gen(function* () {
      yield* fs.writeFileString(tempPath, XSIM_AGENT_CLI_SOURCE);
      yield* fs.chmod(tempPath, 0o755);
      yield* fs.rename(tempPath, cliPath);
    }).pipe(Effect.ensuring(fs.remove(tempPath, { force: true }).pipe(Effect.ignore)));
  } else {
    yield* fs.chmod(cliPath, 0o755).pipe(Effect.ignore);
  }
  return cliPath;
});
