/**
 * Talks to cua-driver: newline-delimited JSON-RPC over its stdin and stdout,
 * as MCP defines it. Only the tools named in ALLOWED_TOOLS can be called from
 * here, whatever an agent asks for.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { driverEnv, driverHome, driverLaunch } from "./driver.js";

/**
 * Everything Clipy uses. Left out on purpose: run_script, kill_app,
 * install_extension, set_config, check_for_update, parse_visual_regions,
 * clipboard_read, the driver's browser tools and its recorder.
 */
export const ALLOWED_TOOLS = [
  "list_apps",
  "list_windows",
  "get_window_state",
  "launch_app",
  "bring_to_front",
  "click",
  "type_text",
  "press_key",
  "hotkey",
  "scroll",
  "drag",
  "get_screen_size",
  "check_permissions",
] as const;
export type DriverTool = (typeof ALLOWED_TOOLS)[number];

export interface DriverResult {
  isError: boolean;
  text: string;
  image: { data: string; mimeType: string } | null;
  data: Record<string, unknown>;
}

/** What the session needs from a driver. Tests bring their own. */
export interface Driver {
  call(tool: DriverTool, args: Record<string, unknown>, timeoutMs?: number): Promise<DriverResult>;
  close(): Promise<void>;
}

export class DriverError extends Error {}

const CALL_TIMEOUT_MS = 45_000;

interface Reply {
  result?: { content?: Array<Record<string, unknown>>; structuredContent?: Record<string, unknown>; isError?: boolean } & Record<string, unknown>;
  error?: { code: number; message: string };
}

export class DriverClient implements Driver {
  private readonly child: ChildProcess;
  private nextId = 1;
  private readonly waiting = new Map<number, (r: Reply) => void>();
  private buffer = "";
  private stderr = "";
  private gone: string | null = null;

  private constructor(child: ChildProcess) {
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.read(chunk));
    child.stderr?.on("data", (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    child.stdin?.on("error", () => {});
    child.on("error", (e) => this.fail(`the driver could not start: ${e.message}`));
    child.on("exit", (code, signal) => this.fail(`the driver stopped (${signal ?? `code ${code}`})`));
  }

  static async start(path: string, opts: { env?: NodeJS.ProcessEnv; platform?: string; onNotice?: (m: string) => void } = {}): Promise<DriverClient> {
    const base = opts.env ?? process.env;
    const env = driverEnv(base);
    mkdirSync(driverHome(base), { recursive: true, mode: 0o700 });
    const launch = driverLaunch(path, base, opts.platform);
    if (launch.daemon) await ensureDaemon(path, launch.daemon, env, opts.onNotice);
    const client = new DriverClient(
      spawn(launch.command, launch.args, { env, cwd: driverHome(base), stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
    );
    try {
      const hello = await client.request(
        "initialize",
        { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "clipy", version: "1" } },
        20_000,
      );
      if (hello.error) throw new DriverError(hello.error.message);
      client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return client;
    } catch (e) {
      await client.close();
      const said = client.stderr.trim().split("\n").pop();
      throw new DriverError(`Could not start the computer use driver. ${e instanceof Error ? e.message : String(e)}${said ? ` (${said})` : ""}`);
    }
  }

  async call(tool: DriverTool, args: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<DriverResult> {
    if (!(ALLOWED_TOOLS as readonly string[]).includes(tool)) throw new DriverError(`${tool} is not a tool Clipy uses`);
    const reply = await this.request("tools/call", { name: tool, arguments: args }, timeoutMs);
    if (reply.error) return { isError: true, text: reply.error.message, image: null, data: {} };
    const content = reply.result?.content ?? [];
    const picture = content.find((c) => c.type === "image");
    const text = content.filter((c) => c.type === "text").map((c) => String(c.text)).join("\n");
    const pending = reply.result?.isError === true && text.startsWith(PERMISSIONS_PENDING);
    return {
      isError: reply.result?.isError === true,
      text: pending ? MAC_PERMISSION_PENDING : text,
      image: picture ? { data: String(picture.data), mimeType: String(picture.mimeType ?? "image/png") } : null,
      data: reply.result?.structuredContent ?? {},
    };
  }

  async close(): Promise<void> {
    const { child } = this;
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    child.stdin?.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
    await exited;
    clearTimeout(kill);
  }

  private send(message: object): void {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: object, timeoutMs: number): Promise<Reply> {
    if (this.gone) return Promise.reject(new DriverError(this.gone));
    const id = this.nextId++;
    return new Promise((done, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new DriverError(`the driver did not answer in ${Math.round(timeoutMs / 1000)} seconds`));
      }, timeoutMs);
      this.waiting.set(id, (reply) => {
        clearTimeout(timer);
        if (reply.error?.code === -1 && this.gone) reject(new DriverError(this.gone));
        else done(reply);
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    for (let i = this.buffer.indexOf("\n"); i >= 0; i = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      let message: Reply & { id?: number; method?: string };
      try {
        message = JSON.parse(line) as Reply & { id?: number; method?: string };
      } catch {
        continue;
      }
      if (typeof message.id !== "number") continue;
      if (message.method) {
        // The driver asking us something: Clipy offers it nothing.
        this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported" } });
        continue;
      }
      const done = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      done?.(message);
    }
  }

  private fail(why: string): void {
    this.gone ??= why;
    for (const [id, done] of this.waiting) {
      this.waiting.delete(id);
      done({ error: { code: -1, message: why } });
    }
  }
}

// ---------------------------------------------------------------------------
// macOS: the driver app
// ---------------------------------------------------------------------------

export function socketAnswers(socket: string): Promise<boolean> {
  return new Promise((done) => {
    const c = createConnection({ path: socket });
    const finish = (ok: boolean) => {
      c.destroy();
      done(ok);
    };
    c.once("connect", () => finish(true));
    c.once("error", () => finish(false));
    c.setTimeout(1000, () => finish(false));
  });
}

/** A folder only this user can enter: whoever reaches the socket drives the Mac. */
function ensureSocketDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) {
    throw new DriverError(`${dir} belongs to someone else, so Clipy will not use it.`);
  }
  chmodSync(dir, 0o700);
}

async function ensureDaemon(
  path: string,
  daemon: { args: string[]; socket: string },
  env: NodeJS.ProcessEnv,
  onNotice?: (m: string) => void,
): Promise<void> {
  ensureSocketDir(dirname(daemon.socket));
  if (await socketAnswers(daemon.socket)) return;
  onNotice?.(MAC_PERMISSION_TEXT);
  const child = spawn(path, daemon.args, { env, detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  // The first start waits for the person to turn two switches on.
  const until = Date.now() + 5 * 60_000;
  while (Date.now() < until) {
    if (await socketAnswers(daemon.socket)) return;
    if (child.exitCode !== null && child.exitCode !== 0) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new DriverError(`Cua Driver is not ready. ${MAC_PERMISSION_TEXT}`);
}

// macOS 27 renamed the Accessibility page.
const CONTROL_PAGE = "Device Control and Data Access (called Accessibility on older versions of macOS)";
const SCREEN_PAGE = "Screen & System Audio Recording";
export const MAC_PERMISSION_TEXT =
  "On a Mac, Cua Driver (the app that clicks and types for Clipy) needs two permissions once. " +
  `In System Settings, Privacy & Security, turn on Cua Driver under ${CONTROL_PAGE}, then under ${SCREEN_PAGE}. ` +
  "Your terminal and your AI agent do not get them.";

/** What the driver answers until the person has turned both switches on. */
const PERMISSIONS_PENDING = "permissions_pending";
export const MAC_PERMISSION_PENDING =
  `macOS has not allowed Cua Driver yet. Ask the person to open System Settings, Privacy & Security, and turn on Cua Driver under ${CONTROL_PAGE}, then under ${SCREEN_PAGE}.`;

/** Stops the driver app Clipy started. Only ever the one on Clipy's own socket. */
export async function stopDaemon(path: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): Promise<boolean> {
  const launch = driverLaunch(path, env, platform);
  if (!launch.daemon || !(await socketAnswers(launch.daemon.socket))) return false;
  await new Promise<void>((done) => {
    const child = spawn(path, ["stop", "--socket", launch.daemon!.socket], { env: driverEnv(env), stdio: "ignore" });
    child.on("error", () => done());
    child.on("exit", () => done());
  });
  return true;
}
