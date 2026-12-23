/**
 * `clipy do "<task>"`: one task on this computer, done by the person's own
 * agent CLI or by a model endpoint they name.
 *
 * This process holds the screen, the questions to the person, the limits and
 * the recording. The agent CLI gets a pipe to the tools and nothing else.
 */

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { makeAsker } from "../act/confirm.js";
import { describeStep, oneLine, type PublishResult } from "../act/run.js";
import { runAgent, type AgentName } from "./agentCli.js";
import { runLoop, type Endpoint } from "./loop.js";
import { serveComputer } from "./mcpServer.js";
import type { ComputerSession } from "./session.js";
import { publishSession, startSession, type RunChoices } from "./start.js";

export interface DoOptions extends RunChoices {
  task: string;
  title?: string;
  agent: AgentName | null;
  endpoint: Endpoint | null;
  model?: string;
  version: string;
  json: boolean;
}

export interface DoResult {
  ok: boolean;
  status: string;
  summary: string;
  session: ComputerSession;
  published: PublishResult;
}

export async function runDo(o: DoOptions): Promise<DoResult> {
  const say = (text: string) => process.stderr.write(`${text}\n`);
  const { session, close } = await startSession({
    ...o,
    kind: "do",
    title: o.title || oneLine(o.task, 80),
    agent: o.agent ?? o.model ?? null,
    // Always a window on this screen: the agent must not be the one that answers.
    ask: makeAsker(null),
    notify: say,
    onStep: (s) => say(`  ${s.ok ? "✓" : "✗"} ${describeStep(s)}`),
  });
  const onSignal = (signal: NodeJS.Signals) => session.stop(signal === "SIGINT" ? "you pressed Ctrl-C." : "Clipy was told to quit.", true);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);
  let end: { ok: boolean; summary: string };
  let title: string | null = null;
  try {
    if (o.endpoint) {
      end = await runLoop({
        session,
        task: o.task,
        endpoint: o.endpoint,
        askPerson: !o.json && process.stdin.isTTY ? askInTerminal : null,
        say: (t) => say(`  ${t}`),
        preview: o.mode === "preview",
      });
    } else {
      const pipe = await openPipe(session, o.version);
      try {
        const agent = await runAgent({
          agent: o.agent!,
          task: o.task,
          model: o.model,
          server: { command: process.execPath, args: [process.argv[1], "computer", "mcp", "--connect", pipe.path] },
          signal: session.signal,
        });
        const said = pipe.finished();
        title = said?.title ?? null;
        end = said ? { ok: said.ok && agent.ok, summary: agent.ok ? said.summary : agent.text } : { ok: agent.ok, summary: agent.text };
      } finally {
        pipe.close();
      }
    }
  } catch (e) {
    end = { ok: false, summary: e instanceof Error ? e.message : String(e) };
  }
  // What the agent said last is not how a stopped run ended.
  if (session.stoppedByPerson) end = { ok: false, summary: `Stopped: ${session.stopped}` };
  if (title && !o.title) session.run.setTitle(title);
  const ok = end.ok && !session.stopped;
  const { published: app } = await session.finish(session.stopped ? "stopped" : ok ? "done" : "failed", end.summary);
  await close();
  const published = await publishSession(session, app, o);
  for (const signal of signals) process.off(signal, onSignal);
  return { ok, status: session.run.file.status, summary: end.summary, session, published };
}

function askInTerminal(question: string): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((done) => {
    rl.on("close", () => done(null));
    rl.question(`${question}\n> `, (answer) => {
      done(answer.trim() || null);
      rl.close();
    });
  });
}

/** Clipy's MCP server on a socket only this person can open, for one client. */
async function openPipe(session: ComputerSession, version: string) {
  const windows = process.platform === "win32";
  const dir = windows ? null : mkdtempSync(join(tmpdir(), "clipy-do-"));
  const path = dir ? join(dir, "mcp.sock") : `\\\\.\\pipe\\clipy-do-${randomBytes(16).toString("hex")}`;
  let finished: { summary: string; ok: boolean; title: string | null } | null = null;
  let client: Socket | null = null;
  const server: Server = createServer((socket) => {
    if (client) return void socket.destroy();
    client = socket;
    socket.on("error", () => {});
    void serveComputer({
      input: socket,
      output: socket,
      version,
      open: async () => session,
      publish: null,
      onFinish: (summary, ok, title) => {
        finished = { summary, ok, title };
      },
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(path, () => done());
  });
  return {
    path,
    finished: () => finished,
    close: () => {
      client?.destroy();
      server.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}
