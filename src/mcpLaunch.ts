/**
 * Launch planning and spawning for `clipy mcp` (`@clipy/mcp`).
 *
 * On Windows under Node.js 18.20+/20.12+/22+/24+ (CVE-2024-27980 fix), spawning
 * `npx.cmd` directly without a shell throws `EINVAL` synchronously. Passing
 * `shell: true` with arguments also emits Node 24's `DEP0190` warning.
 *
 * To avoid both issues:
 *   - On Windows, prefer invoking npm's `npx-cli.js` directly with
 *     `process.execPath` and `shell: false` (handles spaces in install paths
 *     and never enters `cmd.exe`).
 *   - If `npx-cli.js` is not found beside the Node binary (e.g. unusual version
 *     manager layouts), fall back to `System32\cmd.exe /d /s /c npx.cmd` with
 *     `shell: false` and only the fixed trusted arguments.
 *   - On macOS and Linux, keep spawning `npx -y @clipy/mcp` without a shell.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { win32 } from "node:path";

export const MCP_NPX_ARGS = ["-y", "@clipy/mcp"] as const;

export interface McpLaunchPlan {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly shell: boolean;
  /** Optional child environment override (set on Windows cmd.exe fallback). */
  readonly env?: NodeJS.ProcessEnv;
}

export interface PlanMcpLaunchOptions {
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
  readonly realpath?: (path: string) => string;
}

/** Case-insensitive lookup for Windows env vars on copied env objects. */
function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && value?.trim()) return value.trim();
  }
  return undefined;
}

const NO_DEFAULT_CWD_KEY = "NoDefaultCurrentDirectoryInExePath";

/**
 * Clone `env` without mutating it, removing any case-variant duplicate of
 * `NoDefaultCurrentDirectoryInExePath`, and force it to `"1"` so `cmd.exe`
 * does not execute a planted `npx.cmd` from the current working directory.
 */
function withNoDefaultCwdInExePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  const target = NO_DEFAULT_CWD_KEY.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== target) next[key] = value;
  }
  next[NO_DEFAULT_CWD_KEY] = "1";
  return next;
}

function windowsCmdExe(env: NodeJS.ProcessEnv): string {
  const root = windowsEnv(env, "SystemRoot") ?? windowsEnv(env, "windir") ?? "C:\\Windows";
  return win32.join(root, "System32", "cmd.exe");
}

function windowsNpxCliCandidates(
  execPath: string,
  realpath: (path: string) => string,
): string[] {
  const nodeDirs: string[] = [];
  const addDir = (dir: string) => {
    if (!nodeDirs.includes(dir)) nodeDirs.push(dir);
  };
  try {
    addDir(win32.dirname(realpath(execPath)));
  } catch {
    // Keep the unresolved directory when realpath fails (e.g. virtual paths).
  }
  addDir(win32.dirname(execPath));

  const candidates: string[] = [];
  for (const nodeDir of nodeDirs) {
    // Official Windows installer, zip, scoop, nvm-windows, volta:
    candidates.push(win32.join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js"));
    // POSIX-style / MSYS / custom layouts:
    candidates.push(win32.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"));
  }
  return candidates;
}

/**
 * Build the spawn plan for `clipy mcp`. Pure with injected fs/env hooks so
 * Windows, macOS, and Linux layouts can be tested on any host.
 */
export function planMcpLaunch(options: PlanMcpLaunchOptions = {}): McpLaunchPlan {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { cmd: "npx", args: [...MCP_NPX_ARGS], shell: false };
  }

  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const realpath = options.realpath ?? realpathSync;

  for (const cli of windowsNpxCliCandidates(execPath, realpath)) {
    if (exists(cli)) {
      return { cmd: execPath, args: [cli, ...MCP_NPX_ARGS], shell: false };
    }
  }

  // Fallback when npx-cli.js is not adjacent to node.exe: call System32 cmd.exe
  // directly (/d disables AutoRun) with fixed trusted args and shell: false so
  // we avoid both Node EINVAL on .cmd files and DEP0190 warnings. Setting
  // NoDefaultCurrentDirectoryInExePath=1 prevents cmd.exe from running a
  // planted npx.cmd from the current directory (explicit `.` or unsafe entries
  // on PATH itself remain the caller's trust boundary, matching POSIX npx).
  return {
    cmd: windowsCmdExe(env),
    args: ["/d", "/s", "/c", "npx.cmd", ...MCP_NPX_ARGS],
    shell: false,
    env: withNoDefaultCwdInExePath(env),
  };
}

export interface LaunchMcpDeps {
  readonly spawnFn?: typeof spawn;
  readonly onExit?: (code: number) => void;
  readonly onError?: (message: string) => void;
}

/**
 * Spawn the MCP server with inherited stdio, handling both synchronous spawn
 * throws (e.g. EINVAL) and asynchronous child process errors. All error output
 * goes through `onError` so MCP stdout is never polluted.
 */
export function launchMcp(
  plan: McpLaunchPlan = planMcpLaunch(),
  deps: LaunchMcpDeps = {},
): ChildProcess | null {
  const spawnFn = deps.spawnFn ?? spawn;
  const onExit = deps.onExit ?? ((code: number) => process.exit(code));
  const onError =
    deps.onError ??
    ((message: string) => {
      process.stderr.write(`error: ${message}\n`);
      process.exit(1);
    });

  let settled = false;
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    const message = error instanceof Error ? error.message : String(error);
    onError(`failed to launch @clipy/mcp via npx: ${message}`);
  };

  let child: ChildProcess;
  try {
    child = spawnFn(plan.cmd, [...plan.args], {
      stdio: "inherit",
      shell: plan.shell,
      ...(plan.env ? { env: plan.env } : {}),
    });
  } catch (error) {
    fail(error);
    return null;
  }

  child.on("exit", (code) => {
    if (settled) return;
    settled = true;
    onExit(code ?? 0);
  });
  child.on("error", (error) => {
    fail(error);
  });
  return child;
}
