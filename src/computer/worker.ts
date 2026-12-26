/**
 * Who does a whole task, for `clipy do` and the `do_task` tool: the person's
 * own agent CLI, or a model endpoint they name. The person chooses on the
 * command line. An agent has no way to.
 *
 * The session stays with this process. The agent CLI gets a pipe to the tools
 * and nothing else, and the tools it gets have no `do_task`.
 */

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS, agentInstalled, runAgent, type AgentName } from "./agentCli.js";
import { runLoop, type Endpoint } from "./loop.js";
import { serveComputer, type TaskEnd } from "./mcpServer.js";
import type { ComputerSession } from "./session.js";

export type Worker = { agent: AgentName; model?: string } | { endpoint: Endpoint };

/** What the person said on the command line. */
export interface WorkerChoice {
  agent: AgentName | null;
  model?: string;
  /** `keyName` is the variable the key is in, never the key. */
  endpoint: { baseUrl: string; model: string; keyName: string | null } | null;
}

export class NoWorker extends Error {
  constructor(readonly code: "missing_model_key" | "no_agent", message: string, readonly fix: string) {
    super(message);
  }
}

export const workerName = (w: Worker) => ("endpoint" in w ? w.endpoint.model : w.agent);

/** The person's choice, else the CLI of the agent that is asking, else the first one installed. */
export function pickWorker(
  choice: WorkerChoice,
  client: string | null = null,
  env: NodeJS.ProcessEnv = process.env,
  installed: (agent: AgentName) => boolean = (a) => agentInstalled(a, env),
): Worker {
  if (choice.endpoint) {
    const { baseUrl, model, keyName } = choice.endpoint;
    const apiKey = keyName ? env[keyName] || null : null;
    if (keyName && !apiKey) throw new NoWorker("missing_model_key", `The environment variable ${keyName} is empty.`, `Set ${keyName}, or name another one with --api-key-env.`);
    return { endpoint: { baseUrl, model, apiKey } };
  }
  const asking = (a: AgentName) => (client ?? "").toLowerCase().includes(a);
  const wanted = choice.agent ? [choice.agent] : [...AGENTS.filter(asking), ...AGENTS.filter((a) => !asking(a))];
  const agent = wanted.find(installed);
  if (agent) return { agent, model: choice.model };
  throw new NoWorker(
    "no_agent",
    choice.agent ? `The ${choice.agent} command is not installed.` : "Neither the claude nor the codex command is installed.",
    `Install ${choice.agent ?? "one of them"}, or name a model: --model <id> --base-url <url>.`,
  );
}

export interface WorkOptions {
  session: ComputerSession;
  worker: Worker;
  task: string;
  version: string;
  /** Ends the worker at once, and whatever it has under way. */
  signal: AbortSignal;
  /** Asks the person a question about the task, or null when nobody can answer. */
  askPerson?: ((question: string) => Promise<string | null>) | null;
  say?: (text: string) => void;
}

/** One task from start to end, in a session that goes on afterwards. */
export async function workOn(o: WorkOptions): Promise<TaskEnd & { title: string | null }> {
  const { session, worker, task, signal } = o;
  if ("endpoint" in worker) {
    const end = await runLoop({
      session,
      task,
      endpoint: worker.endpoint,
      askPerson: o.askPerson ?? null,
      say: o.say ?? (() => {}),
      preview: session.run.file.mode === "preview",
      signal,
    });
    return { ...end, title: null };
  }
  const pipe = await openPipe(session, o.version, signal);
  // The way to the computer closes first, however long the program takes to end.
  signal.addEventListener("abort", pipe.close, { once: true });
  try {
    if (signal.aborted) return { ok: false, summary: "", title: null };
    const agent = await runAgent({
      agent: worker.agent,
      task,
      model: worker.model,
      server: { command: process.execPath, args: [process.argv[1], "computer", "mcp", "--connect", pipe.path] },
      signal,
    });
    const said = pipe.finished();
    return said
      ? { ok: said.ok && agent.ok, summary: agent.ok ? said.summary : agent.text, title: said.title }
      : { ok: agent.ok, summary: agent.text, title: null };
  } finally {
    signal.removeEventListener("abort", pipe.close);
    pipe.close();
  }
}

/** Clipy's MCP server on a socket only this person can open, for one client. */
async function openPipe(session: ComputerSession, version: string, signal: AbortSignal) {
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
      signal,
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
