/** `clipy computer setup|status|uninstall|mcp|connect` and `clipy do`. */

import { connect as connectSocket } from "node:net";
import { createInterface } from "node:readline";
import { makeAsker } from "../act/confirm.js";
import { ACT_MODES, isActMode, type ActMode } from "../act/safety.js";
import { registerMcpServer } from "../setup.js";
import { isSetupTarget, type McpServerEntry, type SetupEnv } from "../setupTypes.js";
import { AGENTS, agentInstalled, type AgentName } from "./agentCli.js";
import { runDo } from "./do.js";
import { DRIVER_VERSION, driverAsset, driverDir, installDriver, installedVersions, locateDriver, removeDriver } from "./driver.js";
import { DriverClient, MAC_PERMISSION_PENDING, MAC_PERMISSION_TEXT, stopDaemon } from "./driverClient.js";
import { finishText, serveComputer } from "./mcpServer.js";
import { NO_DRIVER, publishSession, startSession, type RunChoices } from "./start.js";

type Values = Record<string, unknown>;

export interface CommandContext {
  apiUrl: string;
  apiKey: string | null;
  version: string;
  json: boolean;
  yes: boolean;
  setupEnv: () => SetupEnv;
  printJson: (data: unknown) => void;
  usage: (message: string) => never;
  fail: (code: string, message: string, fix: string) => never;
}

const print = (text: string) => process.stdout.write(`${text}\n`);
const COMPUTER_USAGE = "usage: clipy computer setup | status | uninstall | mcp | connect <claude|codex|cursor>";
export const DO_USAGE = 'usage: clipy do "<task>" [--agent claude|codex] [--model <id> --base-url <url>] [--mode preview|background|drive]';

function choices(ctx: CommandContext, values: Values): RunChoices {
  const mode = String(values.mode ?? "background");
  if (!isActMode(mode)) ctx.usage(`--mode must be one of ${ACT_MODES.join(", ")} (got "${mode}")`);
  if (values["no-record"] && (values.local || values.screen)) ctx.usage("--no-record cannot be combined with --local or --screen: there would be nothing to save");
  return {
    mode: mode as ActMode,
    local: values.local === true,
    record: values["no-record"] ? false : values.screen ? "screen" : "window",
    keepText: values["keep-text"] === true,
    apiUrl: ctx.apiUrl,
    apiKey: ctx.apiKey,
  };
}

export async function cmdComputer(ctx: CommandContext, rest: string[], values: Values): Promise<void> {
  switch (rest[0]) {
    case "setup":
      return setup(ctx);
    case "status":
      return status(ctx);
    case "uninstall":
      return uninstall(ctx);
    case "mcp":
      return values.connect ? relay(String(values.connect)) : mcp(ctx, values);
    case "connect":
      return connect(ctx, rest[1], values);
    default:
      ctx.usage(COMPUTER_USAGE);
  }
}

/** A yes typed at this terminal. Without one, no. */
function yesInTerminal(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((done) => {
    rl.on("close", () => done(false));
    rl.question(`${question} [y/N] `, (answer) => {
      done(/^y(?:es)?$/iu.test(answer.trim()));
      rl.close();
    });
  });
}

/** Downloads the driver, after a yes. */
async function install(ctx: CommandContext): Promise<string> {
  const asset = driverAsset();
  if (!asset) return ctx.fail("unsupported_platform", `Computer use does not run on ${process.platform} ${process.arch}.`, "Use a Mac, a Windows PC or a Linux desktop.");
  if (!ctx.yes) {
    const ok = await yesInTerminal(
      `Clipy uses cua-driver ${DRIVER_VERSION} (open source, MIT) to click and type. Download it from github.com/trycua into ${driverDir()}?`,
    );
    if (!ok) return ctx.fail("not_confirmed", "Nothing was downloaded.", "Run clipy computer setup --yes once the person agrees.");
  }
  try {
    let shown = -1;
    return await installDriver({
      onProgress: (fraction) => {
        const tenth = Math.floor(fraction * 10) * 10;
        if (tenth > shown) process.stderr.write(`Downloaded ${(shown = tenth)}%\n`);
      },
    });
  } catch (e) {
    return ctx.fail("driver_install_failed", e instanceof Error ? e.message : String(e), "Check the connection and run clipy computer setup again.");
  }
}

interface Check {
  works: boolean;
  problem: string | null;
  permissions: Record<string, unknown> | null;
}

/** Starts the driver and asks what it is allowed to do. Never opens a system prompt itself. */
function plainProblem(text: string): string {
  return /\bDISPLAY\b/u.test(text) ? "there is no screen here. Run this in a terminal on your desktop, not over SSH." : text;
}

async function check(path: string): Promise<Check> {
  let driver: DriverClient | null = null;
  try {
    driver = await DriverClient.start(path, { onNotice: (m) => process.stderr.write(`${m}\n`) });
    const permissions = await driver.call("check_permissions", { prompt: false });
    const windows = await driver.call("list_windows", { on_screen_only: true });
    return { works: !windows.isError, problem: windows.isError ? plainProblem(windows.text) : null, permissions: permissions.data };
  } catch (e) {
    return { works: false, problem: e instanceof Error ? e.message : String(e), permissions: null };
  } finally {
    await driver?.close();
  }
}

/** How long setup waits for the person to turn the two switches on. */
const PERMISSION_WAIT_MS = 5 * 60_000;

async function setup(ctx: CommandContext): Promise<void> {
  const path = locateDriver()?.path ?? (await install(ctx));
  let result = await check(path);
  // An agent reading JSON gets the answer at once and can tell the person.
  if (!ctx.json && result.problem === MAC_PERMISSION_PENDING) {
    print(`${MAC_PERMISSION_TEXT}\nWaiting for you to turn both on. Press Ctrl+C to stop; you can run this again.`);
    const until = Date.now() + PERMISSION_WAIT_MS;
    while (result.problem === MAC_PERMISSION_PENDING && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 2_000));
      result = await check(path);
    }
  }
  if (ctx.json) {
    ctx.printJson({ ok: result.works, driver: { version: DRIVER_VERSION, path }, ...result });
    if (!result.works) process.exitCode = 1;
    return;
  }
  if (!result.works) {
    print(`The driver is installed, but it does not work yet: ${result.problem}`);
    process.exitCode = 1;
    return;
  }
  print("Computer use is ready.");
  print('Try: clipy do "open the calculator and work out 12 times 34"');
  print("Or give it to your AI agent: clipy computer connect claude");
}

async function status(ctx: CommandContext): Promise<void> {
  const located = locateDriver();
  const result = located ? await check(located.path) : null;
  const agents = AGENTS.filter((a) => agentInstalled(a));
  if (ctx.json) {
    ctx.printJson({
      installed: located !== null,
      driver: located ? { version: DRIVER_VERSION, ...located, versions: installedVersions() } : null,
      works: result?.works ?? false,
      problem: result?.problem ?? (located ? null : NO_DRIVER),
      permissions: result?.permissions ?? null,
      agents,
    });
    return;
  }
  if (!located) return void print(NO_DRIVER);
  print(`Driver: ${located.source === "override" ? "your own copy" : `cua-driver ${DRIVER_VERSION}`} at ${located.path}`);
  print(result?.works ? "It can see and use your windows." : `It does not work yet: ${result?.problem}`);
  if (process.platform === "darwin" && result?.problem !== MAC_PERMISSION_PENDING) print(MAC_PERMISSION_TEXT);
  print(agents.length > 0 ? `clipy do can use: ${agents.join(", ")}` : "clipy do needs the claude or codex command, or --model with --base-url.");
}

async function uninstall(ctx: CommandContext): Promise<void> {
  const located = locateDriver();
  if (located) await stopDaemon(located.path).catch(() => false);
  const removed = removeDriver();
  if (ctx.json) return ctx.printJson({ ok: true, removed });
  print(removed.length > 0 ? `Removed ${removed.join(", ")}` : "There was nothing to remove.");
  if (process.platform === "darwin") print("You can also remove Cua Driver from System Settings, Privacy & Security, where you allowed it.");
}

async function connect(ctx: CommandContext, target: string | undefined, values: Values): Promise<void> {
  if (!isSetupTarget(target)) return ctx.usage("usage: clipy computer connect <claude|codex|cursor>");
  // The person's choices are fixed here. The agent has no way to change them.
  const args = ["-y", "@clipy/cli@latest", "computer", "mcp"];
  const c = choices(ctx, values);
  if (c.mode !== "background") args.push("--mode", c.mode);
  if (c.local) args.push("--local");
  if (c.record === false) args.push("--no-record");
  if (c.record === "screen") args.push("--screen");
  if (c.keepText) args.push("--keep-text");
  const entry: McpServerEntry = { name: "clipy-computer", command: "npx", args };
  const path = locateDriver()?.path ?? (await install(ctx));
  const result = await registerMcpServer(target, ctx.setupEnv(), entry);
  if (ctx.json) {
    ctx.printJson({ ok: result.method !== "manual", target, driver: path, mcp: result });
    if (result.method === "manual") process.exitCode = 1;
    return;
  }
  if (result.method === "manual") {
    print(`Clipy could not add itself to ${target}: ${result.reason}`);
    print(result.command ? `Run this yourself:\n  ${result.command}` : `Add this to its MCP settings:\n${result.snippet}`);
    process.exitCode = 1;
    return;
  }
  print(result.changed ? `Added to ${target}. Restart it to load the tools.` : `Already added to ${target}.`);
  print("Clipy asks you before anything is sent, deleted, paid for, installed or closed.");
}

/** stdout belongs to the protocol, so everything for the person goes to stderr. */
async function mcp(ctx: CommandContext, values: Values): Promise<void> {
  const c = choices(ctx, values);
  let close: (() => Promise<void>) | null = null;
  // Being told to quit ends the run like a client that goes away. Left alone,
  // the app would go on recording and upload it.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => process.stdin.destroy());
  await serveComputer({
    input: process.stdin,
    output: process.stdout,
    version: ctx.version,
    open: async (elicit, client) => {
      await close?.();
      const started = await startSession({
        ...c,
        kind: "computer",
        task: null,
        title: String(values.title ?? "Computer use"),
        agent: client,
        ask: makeAsker(elicit),
        notify: (m) => process.stderr.write(`${m}\n`),
      });
      close = started.close;
      return started.session;
    },
    publish: (session, app) => publishSession(session, app, c),
  });
  await (close as (() => Promise<void>) | null)?.();
}

/** The agent CLI's side of `clipy do`: bytes to and from the process that owns the run. */
function relay(path: string): Promise<void> {
  return new Promise((done) => {
    const socket = connectSocket(path);
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
    socket.on("error", (e) => {
      process.stderr.write(`Clipy is not running this task any more: ${e.message}\n`);
      process.exitCode = 1;
      process.stdin.destroy();
      done();
    });
    socket.on("close", () => {
      process.stdin.destroy();
      done();
    });
  });
}

const OPENAI = "https://api.openai.com/v1";

export async function cmdDo(ctx: CommandContext, rest: string[], values: Values): Promise<void> {
  const task = rest.join(" ").trim();
  if (!task) ctx.usage(DO_USAGE);
  const c = choices(ctx, values);
  if (c.mode === "guide") ctx.usage("--mode guide points at things on your screen and is part of the desktop app. Use preview, background or drive here.");
  const model = (values.model as string | undefined)?.trim() || undefined;
  const base = (values["base-url"] as string | undefined)?.trim();
  const keyName = (values["api-key-env"] as string | undefined)?.trim();
  const wanted = (values.agent as string | undefined)?.trim();
  let agent: AgentName | null = null;
  let endpoint: { baseUrl: string; model: string; apiKey: string | null } | null = null;

  if (base || keyName) {
    if (wanted) ctx.usage("--agent runs an agent CLI and --base-url talks to a model directly: pick one");
    if (!model) return ctx.usage("--base-url needs --model <id>");
    const baseUrl = base ?? OPENAI;
    if (!/^https?:\/\/[^/@\s]+/iu.test(baseUrl)) ctx.usage("--base-url must be an http or https address without a password in it");
    // Never a key for one service to another: OPENAI_API_KEY is only assumed for OpenAI itself.
    const name = keyName ?? (baseUrl.startsWith(OPENAI) ? "OPENAI_API_KEY" : null);
    const apiKey = name ? (process.env[name] ?? null) : null;
    if (name && !apiKey) return ctx.fail("missing_model_key", `The environment variable ${name} is empty.`, `Set ${name}, or name another one with --api-key-env.`);
    endpoint = { baseUrl, model, apiKey };
  } else {
    if (wanted && !(AGENTS as readonly string[]).includes(wanted)) ctx.usage(`--agent must be ${AGENTS.join(" or ")} (got "${wanted}")`);
    agent = (wanted as AgentName | undefined) ?? AGENTS.find((a) => agentInstalled(a)) ?? null;
    if (!agent) return ctx.fail("no_agent", "Neither the claude nor the codex command is installed.", "Install one of them, or name a model: --model <id> --base-url <url>.");
  }
  if (!locateDriver()) await install(ctx);
  process.stderr.write(
    endpoint
      ? `Working with ${endpoint.model}. What Clipy sees in the windows it uses is sent to ${new URL(endpoint.baseUrl).host}.\n`
      : `Working with ${agent}, on your own account. It gets what Clipy sees in the windows it uses.\n`,
  );

  let result;
  try {
    result = await runDo({ ...c, task, title: (values.title as string | undefined)?.trim() || undefined, agent, endpoint, model, version: ctx.version, json: ctx.json });
  } catch (e) {
    return ctx.fail("computer_use_failed", e instanceof Error ? e.message : String(e), "Run clipy computer status to see what is missing.");
  }
  const { session, published } = result;
  if (!result.ok) process.exitCode = 1;
  if (ctx.json) {
    return ctx.printJson({
      ok: result.ok,
      status: result.status,
      summary: result.summary,
      watchUrl: published.watchUrl,
      arec: published.arec,
      recorded: session.whyNoRecording === null,
      ...(published.error ?? session.missingFromVideo ? { recordingNote: published.error ?? session.missingFromVideo } : {}),
      steps: session.run.steps.length,
      runFolder: session.run.dir,
    });
  }
  print(result.summary);
  print(finishText(session, published));
}
