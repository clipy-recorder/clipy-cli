/**
 * The process that keeps a session open between shell commands. It listens on
 * 127.0.0.1 only, on a port of the system's choosing, and answers only calls
 * that carry the token from a file only this user can read. A web page cannot
 * reach it: it has no token, and any request with an Origin is turned away.
 *
 * No call here can answer a safety question. That happens in a system dialog
 * this process opens itself.
 */

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { chromeHome } from "../chromeForClipy.js";
import { askOnScreen } from "./confirm.js";
import { BrowserError, BrowserSession, readSessionFile, type Args, type OpenOptions, type Reply } from "./session.js";

export type StartOptions = Omit<OpenOptions, "ask" | "notify" | "closeTabs" | "endpoint" | "home" | "env" | "platform">;

type Wire = { ok: true; result: Reply } | { ok: false; code: string; error: string };

const MAX_BODY = 1024 * 1024;

function failure(error: unknown): Wire {
  return {
    ok: false,
    code: error instanceof BrowserError ? error.code : "failed",
    error: error instanceof Error ? error.message : String(error),
  };
}

function readAll(stream: IncomingMessage | NodeJS.ReadStream, limit = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) reject(new Error("too large"));
      else chunks.push(chunk);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

/** `clipy browser __serve`, started by `open`. Options come in on stdin, one line goes out on stdout. */
export async function serve(): Promise<number> {
  const say = (wire: Wire) => new Promise<void>((done) => process.stdout.write(`${JSON.stringify(wire)}\n`, () => done()));
  const token = randomBytes(32).toString("hex");
  let session: BrowserSession | null = null;
  const server = createServer((req, res) => {
    const reply = (status: number, wire: Wire) => {
      res.writeHead(status, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(wire));
    };
    const given = Buffer.from(String(req.headers.authorization ?? ""));
    const wanted = Buffer.from(`Bearer ${token}`);
    const allowed = given.length === wanted.length && timingSafeEqual(given, wanted);
    if (!allowed || req.method !== "POST" || req.headers.origin !== undefined || !/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? "")) {
      return reply(403, { ok: false, code: "forbidden", error: "forbidden" });
    }
    readAll(req)
      .then((body) => {
        const { command, args } = JSON.parse(body) as { command: string; args?: Args };
        if (!session) throw new BrowserError("no_session", "the session is still starting");
        // Only the QA runner tries quietly: whatever an agent does is written down.
        return session.execute(String(command), { ...args, trying: false });
      })
      .then((result) => reply(200, { ok: true, result }), (error) => reply(200, failure(error)));
  });
  try {
    const options = JSON.parse(await readAll(process.stdin)) as StartOptions;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    session = await BrowserSession.open({
      ...options, ask: (question, stop) => askOnScreen(question, stop), endpoint: { port: (server.address() as AddressInfo).port, token },
    });
  } catch (error) {
    server.close();
    await say(failure(error));
    return 1;
  }
  const live = session;
  const ended = new Promise<void>((resolve) => {
    live.onEnd = resolve;
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void live.shutdown());
  await say({ ok: true, result: { runId: live.run.id } });
  await ended;
  // Lets the answer to `finish` leave first.
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    setTimeout(resolve, 3_000).unref();
  });
  return 0;
}

/** Starts a session in a process of its own and returns once it is ready. */
export function startDaemon(options: StartOptions, notify: (message: string) => void): Promise<Reply> {
  const env = { ...process.env };
  // It drives a browser; it has no use for the person's Clipy keys.
  for (const name of ["CLIPY_API_KEY", "CLIPY_ADMIN_KEY"]) delete env[name];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [process.argv[1], "browser", "__serve"], {
      detached: true, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    let out = "";
    const slow = setTimeout(() => notify("Starting Chrome for Clipy..."), 3_000);
    const finish = () => {
      clearTimeout(slow);
      child.stdout.destroy();
      child.unref();
    };
    child.on("error", (error) => {
      finish();
      reject(new BrowserError("failed", `the browser session did not start: ${error.message}`));
    });
    child.on("exit", (code) => {
      if (out.includes("\n")) return;
      finish();
      reject(new BrowserError("failed", `the browser session did not start (exit ${code})`));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const end = out.indexOf("\n");
      if (end < 0) return;
      finish();
      const wire = JSON.parse(out.slice(0, end)) as Wire;
      if (wire.ok) resolve(wire.result);
      else reject(new BrowserError(wire.code, wire.error));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(options));
  });
}

/** Sends one command to the running session. */
export function callSession(instance: string | undefined, command: string, args: Args = {}): Promise<Reply> {
  const file = readSessionFile(chromeHome(homedir(), instance));
  if (!file) {
    return Promise.reject(new BrowserError("no_session", "no browser session is running; start one with `clipy browser open <url>`"));
  }
  if (!file.port || !file.token) {
    return Promise.reject(new BrowserError("busy", "that session belongs to an MCP client and can only be used from there; use --instance <name> for one of your own"));
  }
  const body = JSON.stringify({ command, args });
  return new Promise((resolve, reject) => {
    const lost = () => reject(new BrowserError("no_session", "the browser session stopped answering; start a new one with `clipy browser open <url>`"));
    // No timeout: the person may be reading a question or signing in.
    const req = request(
      { host: "127.0.0.1", port: file.port, method: "POST", path: "/", headers: { authorization: `Bearer ${file.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      (res) => {
        readAll(res, 64 * MAX_BODY)
          .then((raw) => {
            const wire = JSON.parse(raw) as Wire;
            if (wire.ok) resolve(wire.result);
            else reject(new BrowserError(wire.code, wire.error));
          })
          .catch(lost);
      },
    );
    req.on("error", lost);
    req.end(body);
  });
}
