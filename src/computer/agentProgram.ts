/**
 * Which program to start for `claude` or `codex`.
 *
 * On Windows, npm puts a .cmd wrapper on PATH. Node does not start one without
 * a shell, and cmd.exe cannot carry a prompt with quotes and line breaks. The
 * wrapper names the program it runs, so that program is started directly.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface AgentProgram {
  command: string;
  /** Arguments that come before the agent's own. */
  before: string[];
}

/** The script or program an npm .cmd wrapper runs, or null. */
export function wrapperTarget(file: string, text: string): string | null {
  // npm writes "%dp0%\node_modules\…", older versions "%~dp0\node_modules\…".
  const targets = [...text.matchAll(/"%(?:~dp0|dp0%)\\([^"%]+\.(?:js|cjs|mjs|exe))"/giu)]
    .map((m) => m[1])
    .filter((t) => basename(t.replaceAll("\\", "/")).toLowerCase() !== "node.exe");
  const last = targets.pop();
  return last ? join(dirname(file), ...last.split("\\")) : null;
}

export function agentProgram(name: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): AgentProgram {
  const plain = { command: name, before: [] };
  if (platform !== "win32") return plain;
  // A copied environment is case-sensitive, and Windows spells it "Path".
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  const separator = process.platform === "win32" ? ";" : ":";
  for (const dir of (key ? (env[key] ?? "") : "").split(separator).filter(Boolean)) {
    const exe = join(dir, `${name}.exe`);
    if (existsSync(exe)) return { command: exe, before: [] };
    const wrapper = join(dir, `${name}.cmd`);
    if (!existsSync(wrapper)) continue;
    const target = wrapperTarget(wrapper, readFileSync(wrapper, "utf8"));
    if (!target || !existsSync(target)) continue;
    return /\.exe$/iu.test(target) ? { command: target, before: [] } : { command: process.execPath, before: [target] };
  }
  return plain;
}

/** Ends the agent, and on Windows whatever it started as well. */
export function endAgent(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  child.kill();
  // One that does not listen is ended all the same.
  setTimeout(() => child.kill("SIGKILL"), 2000).unref();
}
