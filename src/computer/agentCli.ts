/**
 * Runs the person's own `claude` or `codex` with Clipy's computer tools and
 * nothing else: no shell, no files, no web, no other MCP servers. Without
 * `server` it gets no tools at all and only answers in text.
 *
 * Checked against claude 2.1.356 (a real run) and codex 0.179.0 (its --help,
 * and a run against a local stand-in for the model).
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProgram, endAgent } from "./agentProgram.js";
import { INSTRUCTIONS } from "./mcpServer.js";

export type AgentName = "claude" | "codex";
export const AGENTS: readonly AgentName[] = ["claude", "codex"];

/** The name Clipy's server has inside the agent's run. */
const SERVER = "clipy";
const TOOL_TIMEOUT_S = 300;

export interface AgentRun {
  agent: AgentName;
  task: string;
  model?: string;
  /** How the agent starts Clipy's server; absent means no tools at all. */
  server?: { command: string; args: string[] };
  /** Its instructions, in place of the ones for computer use. */
  system?: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface AgentEnd {
  ok: boolean;
  /** Its last words, or what went wrong. */
  text: string;
}

export const AGENT_PROMPT = `${INSTRUCTIONS}
You have no other tools: no shell, no files, no web access of your own. Work only through these windows.
Nobody reads along while you work, so do not ask questions in text. If you cannot go on, call finish and say what you need.`;

export function claudeArgs(run: Pick<AgentRun, "model" | "server" | "system">): string[] {
  return [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--tools", "",
    "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: run.server ? { [SERVER]: run.server } : {} }),
    "--setting-sources", "",
    ...(run.server ? ["--allowedTools", `mcp__${SERVER}`] : []),
    "--permission-mode", "dontAsk",
    "--permission-prompts", "none",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--no-chrome",
    "--system-prompt", run.system ?? AGENT_PROMPT,
    ...(run.model ? ["--model", run.model] : []),
  ];
}

/** Everything that would give Codex another way to act. */
export const CODEX_OFF = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "image_generation",
  "multi_agent",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "apps",
  "plugins",
  "hooks",
  "goals",
];

export function codexArgs(run: Pick<AgentRun, "model" | "server">, features: readonly string[]): string[] {
  const set = (key: string, value: unknown) => ["-c", `${key}=${JSON.stringify(value)}`];
  const server = `mcp_servers.${SERVER}`;
  return [
    "exec",
    "--json",
    "--strict-config",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--ephemeral",
    // It still offers a patch tool: read-only and nobody to approve means refused.
    "--sandbox", "read-only",
    ...set("approval_policy", "never"),
    ...set("web_search", "disabled"),
    ...CODEX_OFF.filter((f) => features.includes(f)).flatMap((f) => ["--disable", f]),
    ...(run.server
      ? [
          ...set(`${server}.command`, run.server.command),
          ...set(`${server}.args`, run.server.args),
          ...set(`${server}.tool_timeout_sec`, TOOL_TIMEOUT_S),
          // Codex asks nobody about these calls: Clipy's own gate does the asking.
          ...set(`${server}.default_tools_approval_mode`, "approve"),
        ]
      : []),
    ...(run.model ? ["--model", run.model] : []),
    "-",
  ];
}

/** `codex features list`: a name it does not know would stop the run. Throws when this codex cannot run without its shell. */
export function codexFeatures(env: NodeJS.ProcessEnv): string[] {
  const codex = agentProgram("codex", env);
  const r = spawnSync(codex.command, [...codex.before, "features", "list"], { encoding: "utf8", env, timeout: 20_000, windowsHide: true });
  const names = (r.stdout ?? "").split("\n").map((l) => l.trim().split(/\s+/u)[0]).filter(Boolean);
  if (!names.includes("shell_tool")) {
    throw new Error("This codex cannot be started without its shell, so Clipy does not start it. Update codex, or use --agent claude.");
  }
  return names;
}

export function agentInstalled(agent: AgentName, env: NodeJS.ProcessEnv = process.env): boolean {
  const program = agentProgram(agent, env);
  const r = spawnSync(program.command, [...program.before, "--version"], { stdio: "ignore", env, timeout: 20_000, windowsHide: true });
  return !r.error && r.status === 0;
}

/** What one line of the agent's output says. */
export type AgentEvent = { kind: "text"; text: string } | { kind: "end"; ok: boolean; text: string } | { kind: "foreign"; what: string } | null;

export function readEvent(agent: AgentName, line: string): AgentEvent {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (agent === "claude") {
    if (m.type === "system" && m.subtype === "init") {
      const foreign = (Array.isArray(m.tools) ? m.tools : ["an unknown set of tools"]).map(String).filter((t) => !t.startsWith(`mcp__${SERVER}__`));
      return foreign.length > 0 ? { kind: "foreign", what: foreign.join(", ") } : null;
    }
    if (m.type === "result") return { kind: "end", ok: m.is_error !== true, text: String(m.result ?? "") };
    return null;
  }
  const item = (m.item ?? {}) as Record<string, unknown>;
  if (m.type === "turn.failed" || m.type === "error") {
    return { kind: "end", ok: false, text: String((m.error as { message?: string } | undefined)?.message ?? m.message ?? "Codex failed.") };
  }
  if (item.type === "command_execution" || item.type === "file_change" || item.type === "web_search") return { kind: "foreign", what: String(item.type) };
  if (item.type === "mcp_tool_call" && item.server !== SERVER) return { kind: "foreign", what: `${String(item.server)} ${String(item.tool)}` };
  if (m.type === "item.completed" && item.type === "agent_message") return { kind: "text", text: String(item.text ?? "") };
  return null;
}

export async function runAgent(run: AgentRun): Promise<AgentEnd> {
  const env: NodeJS.ProcessEnv = { ...(run.env ?? process.env), MCP_TOOL_TIMEOUT: String(TOOL_TIMEOUT_S * 1000) };
  const args = run.agent === "claude" ? claudeArgs(run) : codexArgs(run, codexFeatures(env));
  const program = agentProgram(run.agent, env);
  // An empty folder: no project files, no project instructions.
  const cwd = mkdtempSync(join(tmpdir(), "clipy-do-"));
  try {
    return await new Promise<AgentEnd>((done) => {
      const child = spawn(program.command, [...program.before, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let last: AgentEnd | null = null;
      let foreign: string | null = null;
      let stderr = "";
      let buffer = "";
      const kill = () => endAgent(child);
      const onLine = (line: string) => {
        const e = readEvent(run.agent, line);
        if (e?.kind === "foreign") {
          foreign ??= e.what;
          kill();
        } else if (e?.kind === "end") last = { ok: e.ok, text: e.text };
        else if (e?.kind === "text") last = { ok: true, text: e.text };
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const l of lines) onLine(l);
      });
      child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
      child.stdin.on("error", () => {});
      // On stdin, so the task is not in the process list.
      child.stdin.end(run.agent === "claude" ? run.task : `${run.system ?? AGENT_PROMPT}\n\nThe task: ${run.task}`);
      run.signal.addEventListener("abort", kill, { once: true });
      if (run.signal.aborted) kill();
      child.on("error", (e: NodeJS.ErrnoException) =>
        done({ ok: false, text: e.code === "ENOENT" ? `The \`${run.agent}\` command is not on PATH.` : e.message }),
      );
      child.on("close", (code) => {
        run.signal.removeEventListener("abort", kill);
        if (buffer.trim()) onLine(buffer);
        if (foreign) return done({ ok: false, text: `Stopped: ${run.agent} started with something other than Clipy's tools (${foreign}).` });
        const end = last as AgentEnd | null;
        if (end && (code === 0 || !end.ok)) return done(end);
        const said = stderr.trim().split("\n").pop();
        done({ ok: false, text: said || `${run.agent} ended with code ${code}.` });
      });
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
