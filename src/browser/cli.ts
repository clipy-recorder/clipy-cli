/** `clipy browser ...`: reads the command line, talks to the session, prints. */

import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { chromeHome, instanceError } from "../chromeForClipy.js";
import { DEFAULT_LIMITS, isActMode, type ActMode } from "../act/safety.js";
import { callSession, serve, startDaemon } from "./daemon.js";
import { browserRuns, publishById } from "./publish.js";
import { renderReply } from "./render.js";
import { BrowserError, leftOpen, readSessionFile, type Args, type Reply } from "./session.js";

export const BROWSER_USAGE = `clipy browser <command> [--instance <name>] [--json]

Lets your AI agent use a website in Chrome for Clipy, in a window that stays in
the background, and records the run.

  open <url> [--task "<what for>"] [--title <t>] [--mode preview] [--no-record]
             [--max-actions <n>] [--max-minutes <n>] [--keep-text] [--new-tab]
  snapshot [--interactive] [--max-chars <n>]   the page as text, with refs like @e1
             wherever a command takes <@ref|css>, a line of it works too: 'button "Save"'
  click <@ref|css> [--double] [--button right|middle]
  fill <@ref|css> <text>                       replaces what the field holds
  type <@ref|css> <text>                       adds to it
  press <key> [--on <@ref|css>]                Enter, Tab, Escape, ArrowDown, Control+a
  select <@ref|css> <option> [option ...]
  hover <@ref|css>
  scroll [up|down|left|right] [pixels] [--in <@ref|css>]
  wait [<@ref|css>|<milliseconds>] [--text <t>] [--url <pattern with *>] [--gone] [--timeout <seconds>]
  get <text|html|value|attr|box|count|url|title> [@ref|css] [attribute]
  check <--text <t> | --url <pattern with *> | @ref|css [--value <text>] [--usable] | --fits> [--gone] [--timeout <seconds>]
                                               writes pass or fail into the run
  screenshot [file.png] [--full]
  tabs [list | new <url> | switch <tab> | close [tab]]
  back | forward | reload
  dialog <accept|dismiss> [--text <answer>]    answers a question the page is asking
  signin [url] [--timeout <seconds>]           brings the window to the person to sign in
  note "<what you saw>"                        a line on the recording's timeline
  finish [--summary <s>] [--title <t>] [--local [--out <dir>]] [--no-upload] [--wait]
  finish --run <id> [...]                      saves an earlier run
  close                                        ends the session and keeps the run on this computer
  status
  mcp                                          the same as an MCP server on stdio

Sending, deleting, paying, posting, submitting forms and closing accounts ask
the person first, in a dialog on their screen. Passwords are never read or
typed: use signin.

\`clipy qa save\` turns a finished run into a test you can run again.`;

const OPTIONS = {
  json: { type: "boolean" }, help: { type: "boolean", short: "h" }, instance: { type: "string" },
  task: { type: "string" }, title: { type: "string" }, agent: { type: "string" }, mode: { type: "string" },
  "no-record": { type: "boolean" }, "keep-text": { type: "boolean" }, "new-tab": { type: "boolean" },
  "max-actions": { type: "string" }, "max-minutes": { type: "string" },
  interactive: { type: "boolean", short: "i" }, "max-chars": { type: "string" },
  double: { type: "boolean" }, button: { type: "string" }, on: { type: "string" }, in: { type: "string" },
  text: { type: "string" }, value: { type: "string" }, url: { type: "string" }, gone: { type: "boolean" }, usable: { type: "boolean" }, fits: { type: "boolean" }, timeout: { type: "string" },
  full: { type: "boolean" }, summary: { type: "string" }, local: { type: "boolean" }, out: { type: "string" },
  "no-upload": { type: "boolean" }, wait: { type: "boolean" }, run: { type: "string" }, "api-url": { type: "string" },
} as const;

const usage = (message: string) => new BrowserError("usage", message);

function positive(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw usage(`--${name} needs a number above zero`);
  return value;
}

/** Runs a `clipy browser` command line and returns the exit code. */
export async function browserCommand(argv: string[]): Promise<number> {
  const code = await answer(argv);
  // The caller exits next, and a pipe may still hold the end of a long page.
  await new Promise<void>((done) => process.stdout.write("", () => done()));
  return code;
}

async function answer(argv: string[]): Promise<number> {
  if (argv[0] === "__serve") return serve();
  const json = argv.includes("--json");
  try {
    return await run(argv, json);
  } catch (error) {
    const known = error instanceof BrowserError;
    const message = error instanceof Error ? error.message : String(error);
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, code: known ? error.code : "failed", error: message }, null, 2)}\n`);
    else process.stderr.write(`error: ${message}\n`);
    return known && error.code === "usage" ? 2 : 1;
  }
}

async function run(argv: string[], json: boolean): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw usage(`${error instanceof Error ? error.message : String(error)}. Text that starts with a dash goes after --`);
  }
  const { values: v, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (!command || v.help || command === "help") {
    process.stdout.write(`${BROWSER_USAGE}\n`);
    return command || v.help ? 0 : 2;
  }
  if (v.instance !== undefined) {
    const bad = instanceError(v.instance);
    if (bad) throw usage(bad);
  }
  if (v.mode !== undefined && !isActMode(v.mode)) throw usage("--mode is background (the default) or preview");
  const mode = v.mode as ActMode | undefined;
  const print = (reply: Reply): number => {
    process.stdout.write(json ? `${JSON.stringify({ ok: true, ...reply }, null, 2)}\n` : `${renderReply(command, reply)}\n`);
    return 0;
  };
  const need = (n: number, how: string) => {
    if (rest.length < n) throw usage(`usage: clipy browser ${how}`);
  };
  const atMost = (n: number, how: string) => {
    if (rest.length > n) throw usage(`usage: clipy browser ${how} (put text with spaces in quotes)`);
  };
  const call = (name: string, args: Args = {}) => callSession(v.instance, name, args).then(print);

  switch (command) {
    case "mcp": {
      const { serveMcp } = await import("./mcp.js");
      return serveMcp({ instance: v.instance, mode, record: v["no-record"] !== true });
    }
    case "open": {
      atMost(1, "open <url>");
      const live = readSessionFile(chromeHome(homedir(), v.instance));
      let started: Reply = {};
      if (!live) {
        need(1, "open <url> [--task \"<what for>\"]");
        started = await startDaemon(
          {
            instance: v.instance, mode, task: v.task, title: v.title, agent: v.agent ?? null, record: v["no-record"] !== true, keepText: v["keep-text"] === true,
            maxActions: positive(v["max-actions"], "max-actions"),
            maxMs: v["max-minutes"] === undefined ? DEFAULT_LIMITS.maxMs : positive(v["max-minutes"], "max-minutes")! * 60_000,
          },
          (message) => process.stderr.write(`${message}\n`),
        );
      } else if (v.mode || v.task || v.title || v["no-record"] || v["max-actions"] || v["max-minutes"] || v["keep-text"]) {
        throw new BrowserError("busy", "a session is already open, so its task, mode and limits are set. `clipy browser finish` it first, or open this page in it with only the address");
      }
      need(1, "open <url>");
      try {
        return print({ ...started, ...(await callSession(v.instance, "open", { url: rest[0], newTab: v["new-tab"] === true })) });
      } catch (error) {
        // A first address that does not open leaves nothing worth keeping open.
        if (!live) await callSession(v.instance, "close").catch(() => {});
        throw error;
      }
    }
    case "snapshot":
      return call("snapshot", { interactive: v.interactive === true, maxChars: positive(v["max-chars"], "max-chars") });
    case "click":
      need(1, "click <@ref|css>");
      atMost(1, "click <@ref|css>");
      if (v.button && !["left", "right", "middle"].includes(v.button)) throw usage("--button is left, right or middle");
      return call("click", { target: rest[0], double: v.double === true, button: v.button });
    case "hover":
      need(1, "hover <@ref|css>");
      atMost(1, "hover <@ref|css>");
      return call("hover", { target: rest[0] });
    case "fill":
    case "type":
      need(2, `${command} <@ref|css> <text>`);
      atMost(2, `${command} <@ref|css> <text>`);
      return call(command, { target: rest[0], text: rest[1] });
    case "press":
      need(1, "press <key> [--on <@ref|css>]");
      atMost(1, "press <key> [--on <@ref|css>]");
      return call("press", { key: rest[0], target: v.on });
    case "select":
      need(2, "select <@ref|css> <option> [option ...]");
      return call("select", { target: rest[0], values: rest.slice(1) });
    case "scroll":
      atMost(2, "scroll [up|down|left|right] [pixels] [--in <@ref|css>]");
      return call("scroll", { direction: rest[0], amount: positive(rest[1], "pixels"), target: v.in });
    case "wait": {
      atMost(1, "wait [<@ref|css>|<milliseconds>] [--text <t>] [--url <pattern>] [--gone]");
      const ms = rest[0] !== undefined && /^\d+$/.test(rest[0]) ? Number(rest[0]) : undefined;
      const seconds = positive(v.timeout, "timeout");
      return call("wait", { ms, target: ms === undefined ? rest[0] : undefined, text: v.text, url: v.url, gone: v.gone === true, timeoutMs: seconds ? seconds * 1000 : undefined });
    }
    case "check": {
      atMost(1, "check <--text <t> | --url <pattern> | @ref|css [--value <text>] [--usable] | --fits> [--gone]");
      const seconds = positive(v.timeout, "timeout");
      return call("check", { target: rest[0], text: v.text, url: v.url, value: v.value, gone: v.gone === true, usable: v.usable === true, fits: v.fits === true, timeoutMs: seconds ? seconds * 1000 : undefined });
    }
    case "get":
      need(1, "get <text|html|value|attr|box|count|url|title> [@ref|css] [attribute]");
      atMost(3, "get <what> [@ref|css] [attribute]");
      return call("get", { what: rest[0], target: rest[1], name: rest[2], maxChars: positive(v["max-chars"], "max-chars") });
    case "screenshot":
      atMost(1, "screenshot [file.png] [--full]");
      return call("screenshot", { path: rest[0], cwd: process.cwd(), full: v.full === true });
    case "tabs": {
      atMost(2, "tabs [list | new <url> | switch <tab> | close [tab]]");
      const action = rest[0] ?? "list";
      return call("tabs", { action, ...(action === "new" ? { url: rest[1] } : { tab: rest[1] }) });
    }
    case "back":
    case "forward":
    case "reload":
      return call(command);
    case "status": {
      const file = readSessionFile(chromeHome(homedir(), v.instance));
      if (file) {
        const reply = await callSession(v.instance, "status");
        if (json) return print({ running: true, ...reply });
        process.stdout.write(`Session ${String(reply.runId)}, ${String(reply.actionsLeft)} actions and ${String(reply.secondsLeft)} seconds left${reply.recording ? ", recording" : ", not recording"}.\n`);
        return 0;
      }
      const last = browserRuns()[0];
      if (json) return print({ running: false, lastRun: last ? { id: last.id, title: last.title, status: last.status } : null });
      process.stdout.write(`No browser session is running.${last ? ` The last run was ${last.id}; \`clipy browser finish --run ${last.id}\` saves it.` : ""}\n`);
      return 0;
    }
    case "dialog":
      if (rest.length !== 1 || !["accept", "dismiss"].includes(rest[0])) throw usage("usage: clipy browser dialog <accept|dismiss> [--text <answer>]");
      return call("dialog", { accept: rest[0] === "accept", text: v.text });
    case "signin": {
      atMost(1, "signin [url] [--timeout <seconds>]");
      process.stderr.write("Waiting for the person to sign in, in the Chrome for Clipy window. Nothing is recorded until they are done.\n");
      const seconds = positive(v.timeout, "timeout");
      return call("signin", { url: rest[0], timeoutMs: seconds ? seconds * 1000 : undefined });
    }
    case "note":
      need(1, 'note "<what you saw>"');
      return call("note", { text: rest.join(" ") });
    case "close": {
      const reply = await callSession(v.instance, "close");
      if (json) return print(reply);
      process.stdout.write(`${[`Session ended. The run is kept in ${String(reply.runDir)}`, leftOpen(reply)].filter(Boolean).join("\n")}\n`);
      return 0;
    }
    case "finish": {
      const ended: Reply = v.run ? { runId: v.run } : await callSession(v.instance, "finish", { summary: v.summary });
      return finish(ended, { json, title: v.title, summary: v.summary, local: v.local === true, out: v.out, noUpload: v["no-upload"] === true, wait: v.wait === true, apiUrl: v["api-url"] });
    }
    default:
      throw usage(`unknown command: ${command.slice(0, 40)}. See \`clipy browser --help\``);
  }
}

interface FinishOptions {
  json: boolean;
  title?: string;
  summary?: string;
  local: boolean;
  out?: string;
  noUpload: boolean;
  wait: boolean;
  apiUrl?: string;
}

/** Saves the run a session left behind. A failed upload loses nothing. */
export async function saveRun(ended: Reply, opts: Omit<FinishOptions, "json">): Promise<{ ok: boolean; reply: Reply; lines: string[] }> {
  const runId = String(ended.runId);
  const lines: string[] = [];
  if (ended.runDir) lines.push(`Run saved in ${String(ended.runDir)}`);
  const open = leftOpen(ended);
  if (open) lines.push(open);
  if (opts.noUpload || (ended.runDir && !ended.recording)) {
    if (ended.noRecording) lines.push(`No video: ${String(ended.noRecording)}.`);
    return { ok: true, reply: ended, lines };
  }
  const saved = await publishById(runId, {
    title: opts.title, description: opts.summary, local: opts.local, out: opts.out, wait: opts.wait, apiUrl: opts.apiUrl,
  });
  const reply: Reply = { ...ended, runDir: saved.runDir, published: saved.ok, watchUrl: saved.watchUrl, contextUrl: saved.arec, recordingId: saved.recordingId };
  if (saved.ok) {
    if (saved.watchUrl) lines.push(`Watch: ${saved.watchUrl}`);
    if (saved.arec) lines.push(`For agents: ${saved.arec}`);
    return { ok: true, reply, lines };
  }
  const retry = `clipy browser finish --run ${runId}`;
  lines.push(`The recording was not saved to Clipy: ${saved.error}`, `Nothing is lost. Try again with \`${retry}\`, or add --local to make a recording file on this computer.`);
  return { ok: false, reply: { ...reply, error: saved.error, retry }, lines };
}

async function finish(ended: Reply, opts: FinishOptions): Promise<number> {
  const { ok, reply, lines } = await saveRun(ended, opts);
  process.stdout.write(opts.json ? `${JSON.stringify({ ok, ...reply }, null, 2)}\n` : `${lines.join("\n")}\n`);
  return ok ? 0 : 1;
}
