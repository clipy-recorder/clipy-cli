/** `clipy computer setup|status|uninstall|mcp|connect` and `clipy do`. */

import { connect as connectSocket } from "node:net";
import { createInterface } from "node:readline";
import { makeAsker } from "../act/confirm.js";
import { ACT_MODES, isActMode, type ActMode } from "../act/safety.js";
import { registerMcpServer } from "../setup.js";
import { addCodexServerSettings } from "../setupConfig.js";
import { isSetupTarget, type McpServerEntry, type SetupEnv } from "../setupTypes.js";
import { AGENTS, agentInstalled, type AgentName } from "./agentCli.js";
import { runDo } from "./do.js";
import { DRIVER_VERSION, driverAsset, driverDir, installDriver, installedVersions, locateDriver, removeDriver } from "./driver.js";
import { DriverClient, MAC_PERMISSION_PENDING, MAC_PERMISSION_TEXT, stopDaemon } from "./driverClient.js";
import { finishText, serveComputer, type TaskWorker } from "./mcpServer.js";
import { NO_DRIVER, publishSession, startSession, type RunChoices } from "./start.js";
import { NoWorker, pickWorker, workerName, workOn, type Worker, type WorkerChoice } from "./worker.js";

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

const OPENAI = "https://api.openai.com/v1";
const NO_GUIDE = "--mode guide points at things on your screen and is part of the desktop app. Use preview, background or drive here.";

/** Who does a whole task, as the person says it on the command line. */
function workerChoice(ctx: CommandContext, values: Values): WorkerChoice {
  const said = (flag: string) => (values[flag] as string | undefined)?.trim() || undefined;
  const [model, base, keyName, wanted] = ["model", "base-url", "api-key-env", "agent"].map(said);
  if (base || keyName) {
    if (wanted) ctx.usage("--agent runs an agent CLI and --base-url talks to a model directly: pick one");
    if (!model) return ctx.usage("--base-url needs --model <id>");
    const baseUrl = base ?? OPENAI;
    if (!/^https?:\/\/[^/@\s?#]+(?:\/[^\s?#]*)?$/iu.test(baseUrl)) ctx.usage("--base-url must be an http or https address without a password in it");
    // The text is not repeated: it may be the key itself.
    if (keyName && !/^[a-z_][a-z0-9_]*$/iu.test(keyName)) ctx.usage("--api-key-env takes the name of an environment variable, not the key");
    // Never a key for one service to another: OPENAI_API_KEY is only assumed for OpenAI itself.
    return { agent: null, endpoint: { baseUrl, model, keyName: keyName ?? (isOpenAi(baseUrl) ? "OPENAI_API_KEY" : null) } };
  }
  if (wanted && !(AGENTS as readonly string[]).includes(wanted)) ctx.usage(`--agent must be ${AGENTS.join(" or ")} (got "${wanted}")`);
  return { agent: (wanted as AgentName | undefined) ?? null, model, endpoint: null };
}

const isOpenAi = (url: string) => url === OPENAI || url.startsWith(`${OPENAI}/`);

/** The same choice as arguments for the MCP entry. A key is only ever a variable's name there. */
function workerArgs(ctx: CommandContext, c: WorkerChoice): string[] {
  const args = [
    ...(c.agent ? ["--agent", c.agent] : []),
    ...(c.endpoint ? ["--model", c.endpoint.model, "--base-url", c.endpoint.baseUrl] : c.model ? ["--model", c.model] : []),
    ...(c.endpoint?.keyName ? ["--api-key-env", c.endpoint.keyName] : []),
  ];
  // On Windows these pass through a shell on their way to the agent's own command.
  if (args.some((a) => !/^[\w.:/@+~[\]-]+$/u.test(a))) ctx.usage("--model and --base-url can only have letters, digits and . : / @ + ~ [ ] _ - in them here");
  return args;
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
  const choice = workerChoice(ctx, values);
  args.push(...workerArgs(ctx, choice));
  const entry: McpServerEntry = { name: "clipy-computer", command: "npx", args };
  const path = locateDriver()?.path ?? (await install(ctx));
  const env = ctx.setupEnv();
  const result = await registerMcpServer(target, env, entry);
  // Codex gives a tool one minute unless told otherwise, and passes on no variable it is not told about.
  const key = choice.endpoint?.keyName;
  const codex = { tool_timeout_sec: TASK_TOOL_TIMEOUT_S, ...(key ? { env_vars: [key] } : {}) };
  const byHand = target === "codex" && (result.method === "manual" || !addCodexServerSettings(env, entry.name, codex));
  const codexHint = byHand ? `Then put this under [mcp_servers.${entry.name}] in Codex's config.toml, so a whole task has time to finish:\n  ${Object.entries(codex).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n  ")}` : null;
  if (ctx.json) {
    ctx.printJson({ ok: result.method !== "manual", target, driver: path, mcp: result, ...(codexHint ? { note: codexHint } : {}) });
    if (result.method === "manual") process.exitCode = 1;
    return;
  }
  if (result.method === "manual") {
    print(`Clipy could not add itself to ${target}: ${result.reason}`);
    print(result.command ? `Run this yourself:\n  ${result.command}` : `Add this to its MCP settings:\n${result.snippet}`);
    if (codexHint) print(codexHint);
    process.exitCode = 1;
    return;
  }
  print(result.changed ? `Added to ${target}. Restart it to load the tools.` : `Already added to ${target}.`);
  if (codexHint) print(codexHint);
  if (c.mode !== "guide") print(`Your AI agent can click step by step, or hand Clipy a whole task with do_task. ${whoWorks(choice)}`);
  print("Clipy asks you before anything is sent, deleted, paid for, installed or closed.");
}

/** Codex's limit for one tool call: 10 minutes of work, and what comes before the first action. */
const TASK_TOOL_TIMEOUT_S = 900;

/** Who does the whole tasks, and where what it sees goes. */
function whoWorks(c: WorkerChoice): string {
  if (c.endpoint) return `${c.endpoint.model} does those, and what Clipy sees in the windows it uses is sent to ${new URL(c.endpoint.baseUrl).host}.`;
  const who = c.agent ? `Your ${c.agent} command` : "Your own claude or codex command";
  return `${who} does those, on your own account. It gets what Clipy sees in the windows it uses.`;
}

/** stdout belongs to the protocol, so everything for the person goes to stderr. */
async function mcp(ctx: CommandContext, values: Values): Promise<void> {
  const c = choices(ctx, values);
  const choice = workerChoice(ctx, values);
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
    worker: (client) => taskWorker(ctx, c.mode, choice, client),
  });
  await (close as (() => Promise<void>) | null)?.();
}

/** Who does a `do_task`: fixed by the person when Clipy was connected. */
function taskWorker(ctx: CommandContext, mode: ActMode, choice: WorkerChoice, client: string | null): TaskWorker {
  if (mode === "guide") throw new Error(NO_GUIDE);
  let worker: Worker;
  try {
    worker = pickWorker(choice, client);
  } catch (e) {
    if (!(e instanceof NoWorker)) throw e;
    throw new Error(`Clipy has nobody to do a whole task. ${e.message} Do it with the single tools: windows, look, click and type. For the person: ${e.fix} Flags go on clipy computer connect.`);
  }
  return { name: workerName(worker), run: (session, task, signal) => workOn({ session, worker, task, signal, version: ctx.version }) };
}

/** The agent CLI's side of `clipy do` and `do_task`: bytes to and from the process that owns the run. */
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

export async function cmdDo(ctx: CommandContext, rest: string[], values: Values): Promise<void> {
  const task = rest.join(" ").trim();
  if (!task) ctx.usage(DO_USAGE);
  const c = choices(ctx, values);
  if (c.mode === "guide") ctx.usage(NO_GUIDE);
  let worker: Worker;
  try {
    worker = pickWorker(workerChoice(ctx, values));
  } catch (e) {
    if (e instanceof NoWorker) return ctx.fail(e.code, e.message, e.fix);
    throw e;
  }
  if (!locateDriver()) await install(ctx);
  process.stderr.write(
    "endpoint" in worker
      ? `Working with ${worker.endpoint.model}. What Clipy sees in the windows it uses is sent to ${new URL(worker.endpoint.baseUrl).host}.\n`
      : `Working with ${worker.agent}, on your own account. It gets what Clipy sees in the windows it uses.\n`,
  );

  let result;
  try {
    result = await runDo({ ...c, task, title: (values.title as string | undefined)?.trim() || undefined, worker, version: ctx.version, json: ctx.json });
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
