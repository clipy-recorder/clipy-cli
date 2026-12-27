/**
 * `clipy setup` with no agent named: the whole of Clipy in one command.
 *
 * It looks at what this computer has, says what it will install, and after one
 * Enter does all of it: the Clipy app, the `clipy` command, ffmpeg, on-device
 * speech, and the plugins or skill of every coding agent it finds. It ends with
 * the person's first show and tell. No account is needed for any of it.
 *
 * `clipy setup <agent>` is the other form: it signs in and connects one agent to
 * a Clipy account (cmdSetup in index.ts).
 *
 * Every step is safe to run again: what is there already is left alone, and
 * what setup itself added is written to a receipt, so `clipy setup --undo`
 * removes that and nothing else.
 */

import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import {
  AppInstallError,
  type AppEnv,
  type AppRelease,
  type InstalledApp,
  appDownloadSize,
  appPlatform,
  fetchAppRelease,
  findInstalledApp,
  installApp,
  openApp,
  removeApp,
} from "./appInstall.js";
import { compareVersions } from "./macBridge.js";
import { ONLINE_COMMAND } from "./onDevice.js";
import { claudePluginsHere, installClaudePlugins, skillPathFor } from "./setup.js";
import {
  CLIPY_MARKETPLACE_NAME,
  CLIPY_PLUGINS,
  SETUP_TARGETS,
  type CommandResult,
  type SetupEnv,
  type SetupTarget,
} from "./setupTypes.js";

export const SETUP_COMMAND = "npx -y @clipy/cli@latest setup";

export const AGENT_NAMES: Record<SetupTarget, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  windsurf: "Windsurf",
  opencode: "OpenCode",
};

// ---------------------------------------------------------------------------
// Receipt: what setup added, so undo removes that and nothing else
// ---------------------------------------------------------------------------

export interface SetupReceipt {
  version: 1;
  app?: string;
  cli?: boolean;
  model?: string;
  speechEngine?: string;
  /** Skill files setup created. */
  skills?: string[];
  /** Skill files that were there before: where the person's own version is kept. */
  kept?: Record<string, string>;
  /** sha256 of each skill file as setup wrote it, so a later change to it is seen. */
  wrote?: Record<string, string>;
  plugins?: string[];
}

export function readReceipt(path: string): SetupReceipt {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as SetupReceipt;
    if (value && value.version === 1) return value;
  } catch {
    // No receipt yet.
  }
  return { version: 1 };
}

function writeReceipt(path: string, receipt: SetupReceipt): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
}

const plus = (list: string[] | undefined, more: string[]): string[] => [...new Set([...(list ?? []), ...more])];

// ---------------------------------------------------------------------------
// Looking around
// ---------------------------------------------------------------------------

/**
 * A program on the person's own PATH. `npx` puts its cache first, where this
 * very CLI answers to `clipy`, so those folders do not count.
 */
export function findOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, skip: (path: string) => boolean = () => false): string | null {
  const raw = env.PATH ?? env.Path ?? "";
  const names = platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT").split(";").map((ext) => `${name}${ext.toLowerCase()}`) : [name];
  for (const folder of raw.split(delimiter)) {
    if (!folder || /[\\/]_npx[\\/]|[\\/]node_modules[\\/]\.bin[\\/]?$/.test(folder)) continue;
    for (const file of names) {
      const path = join(folder, file);
      if (existsSync(path) && !skip(path)) return path;
    }
  }
  return null;
}

/**
 * The Linux packages of the desktop app install it as `clipy` too. That program
 * opens the app whatever it is asked, so it must not be taken for the CLI, which
 * npm installs as a script.
 */
export function isDesktopProgram(path: string): boolean {
  try {
    const real = realpathSync(path);
    if (!/^clipy/i.test(basename(real))) return false;
    const file = openSync(real, "r");
    try {
      const start = Buffer.alloc(4);
      return readSync(file, start, 0, 4, 0) === 4 && start.toString("latin1") === "\x7fELF";
    } finally {
      closeSync(file);
    }
  } catch {
    return false;
  }
}

export interface FoundAgent {
  target: SetupTarget;
  /** Its command is on the PATH, so setup can use the agent's own installer and open it. */
  command: boolean;
}

/** The coding agents this computer has: their command, or the folder they keep their settings in. */
export function findAgents(env: SetupEnv, platform: NodeJS.Platform): FoundAgent[] {
  const found: FoundAgent[] = [];
  for (const target of SETUP_TARGETS) {
    const command = findOnPath(target, env.env, platform) !== null;
    // <settings>/skills/clipy/SKILL.md
    const settings = dirname(dirname(dirname(skillPathFor(target, env))));
    if (command || existsSync(settings)) found.push({ target, command });
  }
  return found;
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

export type StepStatus = "installed" | "present" | "skipped" | "failed";

export interface StepResult {
  id: "app" | "cli" | "ffmpeg" | "speech" | SetupTarget;
  name: string;
  status: StepStatus;
  detail: string;
  fix?: string;
}

export interface Speech {
  model: string;
  modelReady: () => boolean;
  downloadModel: () => Promise<string>;
  engineReady: () => boolean;
  installEngine: () => Promise<string>;
}

export interface OneSetupEnv {
  app: AppEnv;
  setup: SetupEnv;
  version: string;
  receiptPath: string;
  speech: Speech | null;
  npm: (args: readonly string[]) => Promise<CommandResult>;
  /** The bundled SKILL.md. */
  skill: string;
  /** Runs a program on the person's terminal, so they answer its own questions. */
  attended: ((command: string, args: readonly string[]) => Promise<number>) | null;
  say: (line: string) => void;
}

interface PlannedStep {
  id: StepResult["id"];
  name: string;
  /** What happens, for the plan; null when there is nothing to do. */
  will: string | null;
  /** Why there is nothing to do. */
  already?: string;
  skipped?: string;
  run: () => Promise<StepResult>;
}

const mb = (bytes: number): string => `${Math.round(bytes / 1_000_000)} MB`;
const oneLine = (text: string): string => text.trim().split("\n")[0]?.slice(0, 200) ?? "";
/** npm's error in one line: the sentence, not the "npm error code" line above it. */
const npmReason = (stderr: string): string => {
  const lines = stderr.split("\n").map((l) => l.replace(/^npm (error|ERR!)\s*/, "").trim()).filter(Boolean);
  return (lines.find((l) => !/^(code|errno|syscall|path|network)\b/.test(l)) ?? lines[0] ?? "").slice(0, 200);
};

function settled(id: StepResult["id"], name: string, status: "present" | "skipped", detail: string): PlannedStep {
  return {
    id,
    name,
    will: null,
    ...(status === "present" ? { already: detail } : { skipped: detail }),
    run: async () => ({ id, name, status, detail }),
  };
}

export interface SetupPlan {
  steps: PlannedStep[];
  agents: FoundAgent[];
  /** The app, once it is known to be on this computer. */
  app: () => InstalledApp | null;
}

/** `app: false` is --no-app: an app that is already here stays, and none is looked up or installed. */
export async function planSetup(env: OneSetupEnv, want: { app: boolean } = { app: true }): Promise<SetupPlan> {
  const steps: PlannedStep[] = [];
  let app = await findInstalledApp(env.app);

  // --- the app -------------------------------------------------------------
  const build = appPlatform(env.app);
  if (app) {
    steps.push(settled("app", "Clipy app", "present", app.version ? `version ${app.version}` : app.path));
  } else if (!want.app) {
    steps.push(settled("app", "Clipy app", "skipped", "--no-app"));
  } else if ("reason" in build) {
    steps.push(settled("app", "Clipy app", "skipped", build.reason));
  } else {
    let release: AppRelease | null = null;
    let problem: AppInstallError | null = null;
    try {
      release = await fetchAppRelease(env.app, build.platform);
    } catch (error) {
      problem = error instanceof AppInstallError ? error : new AppInstallError((error as Error).message);
    }
    const size = release ? await appDownloadSize(env.app, release) : null;
    steps.push({
      id: "app",
      name: "Clipy app",
      will: `the screen recorder${release ? `, version ${release.version}` : ""}${size ? `, ${mb(size)}` : ""}`,
      run: async () => {
        try {
          if (!release) throw problem ?? new AppInstallError("no release found");
          app = await installApp(env.app, release);
          record(env, (r) => (r.app = app?.path));
          await openApp(env.app, app);
          return { id: "app", name: "Clipy app", status: "installed", detail: `version ${app.version}, at ${app.path}` };
        } catch (error) {
          const known = error instanceof AppInstallError ? error : null;
          return { id: "app", name: "Clipy app", status: "failed", detail: (error as Error).message, ...(known?.fix ? { fix: known.fix } : {}) };
        }
      },
    });
  }

  steps.push(await planCli(env));
  steps.push(await planFfmpeg(env));
  if (env.speech) steps.push(planSpeech(env, env.speech));

  const agents = findAgents(env.setup, env.app.platform);
  for (const agent of agents) steps.push(await planAgent(env, agent));
  return { steps, agents, app: () => app };
}

function record(env: OneSetupEnv, change: (receipt: SetupReceipt) => void): void {
  const receipt = readReceipt(env.receiptPath);
  change(receipt);
  writeReceipt(env.receiptPath, receipt);
}

async function planCli(env: OneSetupEnv): Promise<PlannedStep> {
  const name = "Clipy CLI";
  const here = findOnPath("clipy", env.setup.env, env.app.platform, isDesktopProgram);
  let current = "";
  if (here) {
    // By its path: under npx a bare `clipy` is npx's own copy, always the newest.
    // On Windows this runs through a shell, so the path needs its own quotes.
    const result = await env.setup.run(env.app.platform === "win32" ? `"${here}"` : here, ["--version"]);
    current = result.code === 0 ? (result.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? "") : "";
    if (current && compareVersions(current, env.version) >= 0) return settled("cli", name, "present", `version ${current}`);
  }
  return {
    id: "cli",
    name,
    will: current ? `the clipy command, from version ${current} to ${env.version}, with npm` : `the clipy command, version ${env.version}, with npm`,
    run: async () => {
      const result = await env.npm(["install", "--global", `@clipy/cli@${env.version}`, "--no-audit", "--no-fund", "--no-update-notifier", "--loglevel=error"]);
      if (result.code !== 0 || result.spawnError) {
        // Everything else runs the CLI through npx, so this is a convenience.
        return {
          id: "cli",
          name,
          status: "skipped",
          detail: `npm could not install it globally (${(result.spawnError ?? npmReason(result.stderr)) || `exit code ${result.code}`}), so it runs through npx`,
        };
      }
      if (!here) record(env, (r) => (r.cli = true));
      return { id: "cli", name, status: "installed", detail: `version ${env.version}` };
    },
  };
}

interface FfmpegInstaller {
  command: string;
  args: string[];
  with: string;
  /** It asks the person something itself: a password, or terms to accept. */
  asks: boolean;
}

function ffmpegInstaller(env: OneSetupEnv): FfmpegInstaller | null {
  const { platform } = env.app;
  const has = (name: string) => findOnPath(name, env.setup.env, platform) !== null;
  if (platform === "darwin") return has("brew") ? { command: "brew", args: ["install", "ffmpeg"], with: "Homebrew", asks: false } : null;
  if (platform === "win32") {
    return has("winget") ? { command: "winget", args: ["install", "--id", "Gyan.FFmpeg", "--exact"], with: "winget", asks: true } : null;
  }
  if (!has("sudo")) return null;
  if (has("apt-get")) return { command: "sudo", args: ["apt-get", "install", "-y", "ffmpeg"], with: "apt; asks for your password", asks: true };
  if (has("dnf")) return { command: "sudo", args: ["dnf", "install", "-y", "ffmpeg"], with: "dnf; asks for your password", asks: true };
  if (has("pacman")) return { command: "sudo", args: ["pacman", "-S", "--needed", "--noconfirm", "ffmpeg"], with: "pacman; asks for your password", asks: true };
  return null;
}

async function planFfmpeg(env: OneSetupEnv): Promise<PlannedStep> {
  const name = "ffmpeg";
  const found = await env.app.run(env.setup.env.CLIPY_FFMPEG?.trim() || "ffmpeg", ["-version"]);
  if (found.code === 0 && !found.spawnError) return settled("ffmpeg", name, "present", "ready");
  const installer = ffmpegInstaller(env);
  const byHand = installer ? [installer.command, ...installer.args].join(" ") : "https://ffmpeg.org/download.html";
  if (!installer || (installer.asks && !env.attended)) {
    return settled("ffmpeg", name, "skipped", `needed to read video files; install it with: ${byHand}`);
  }
  return {
    id: "ffmpeg",
    name,
    will: `reads video files (${installer.with})`,
    run: async () => {
      const code = env.attended
        ? await env.attended(installer.command, installer.args)
        : (await env.setup.run(installer.command, installer.args)).code;
      return code === 0
        ? { id: "ffmpeg", name, status: "installed", detail: `with ${installer.with.split(";")[0]}` }
        : { id: "ffmpeg", name, status: "failed", detail: `${installer.command} did not install it`, fix: `Run: ${byHand}` };
    },
  };
}

function planSpeech(env: OneSetupEnv, speech: Speech): PlannedStep {
  const name = "On-device speech";
  const model = speech.modelReady();
  const engine = speech.engineReady();
  if (model && engine) return settled("speech", name, "present", "ready");
  return {
    id: "speech",
    name,
    will: `turns your voice into text on this computer, about ${(model ? 0 : 104) + (engine ? 0 : 35)} MB`,
    run: async () => {
      try {
        if (!model) {
          const path = await speech.downloadModel();
          record(env, (r) => (r.model = path));
        }
        if (!engine) {
          const path = await speech.installEngine();
          record(env, (r) => (r.speechEngine = path));
        }
        return { id: "speech", name, status: "installed", detail: "ready" };
      } catch (error) {
        return { id: "speech", name, status: "failed", detail: oneLine((error as Error).message), fix: "Run setup again to carry on" };
      }
    },
  };
}

function hasSkill(path: string, skill: string): boolean {
  try {
    return readFileSync(path, "utf8") === skill;
  } catch {
    return false;
  }
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Someone else wrote this skill file: it was here before setup, or it changed after. */
function isTheirs(receipt: SetupReceipt, path: string, text: string): boolean {
  const wrote = receipt.wrote?.[path];
  // 0.28.0 did not note what it wrote, only which files it created.
  return wrote ? wrote !== sha256(text) : !receipt.skills?.includes(path);
}

/** Writes the bundled skill. A file that is the person's own is kept first, and undo puts it back. */
function writeSkill(env: OneSetupEnv, target: SetupTarget, path: string): void {
  const old = existsSync(path) ? readFileSync(path, "utf8") : null;
  const receipt = readReceipt(env.receiptPath);
  const theirs = old !== null && isTheirs(receipt, path, old);
  if (theirs) {
    // Beside the receipt, not in the skill's folder, which the agent reads.
    const folder = join(dirname(env.receiptPath), "kept-skills");
    mkdirSync(folder, { recursive: true });
    const kept = join(folder, `${target}-${sha256(old).slice(0, 12)}.md`);
    writeFileSync(kept, old);
    record(env, (r) => {
      r.kept = { ...r.kept, [path]: kept };
      r.skills = r.skills?.filter((p) => p !== path);
    });
  } else if (old === null && !receipt.kept?.[path]) {
    record(env, (r) => (r.skills = plus(r.skills, [path])));
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, env.skill);
  record(env, (r) => (r.wrote = { ...r.wrote, [path]: sha256(env.skill) }));
}

async function planAgent(env: OneSetupEnv, agent: FoundAgent): Promise<PlannedStep> {
  const { target } = agent;
  const name = AGENT_NAMES[target];
  const path = skillPathFor(target, env.setup);
  const plugins = target === "claude" && agent.command;
  const gets = plugins ? "/record, /watch, the Record with Clipy button and the Clipy skill" : "the Clipy skill";
  const have = plugins ? await claudePluginsHere(env.setup) : new Set<string>();
  const skillReady = hasSkill(path, env.skill);
  const pluginsReady = !plugins || CLIPY_PLUGINS.every((plugin) => have.has(plugin));
  if (skillReady && pluginsReady) return settled(target, name, "present", gets);
  const newer = !skillReady && existsSync(path) ? "the current Clipy skill (yours is kept, and --undo puts it back)" : "the Clipy skill";
  const parts = [...(pluginsReady ? [] : ["/record, /watch and the Record with Clipy button"]), ...(skillReady ? [] : [newer])];
  return {
    id: target,
    name,
    will: parts.join(", and "),
    run: async () => {
      try {
        if (!skillReady) writeSkill(env, target, path);
      } catch (error) {
        return { id: target, name, status: "failed", detail: `could not write ${path}: ${(error as Error).message}` };
      }
      if (!pluginsReady) {
        const result = await installClaudePlugins(env.setup, have);
        const added = result.plugins.filter((p) => p.installed && !p.alreadyInstalled).map((p) => p.name);
        if (added.length > 0) record(env, (r) => (r.plugins = plus(r.plugins, added)));
        if (!result.ok) {
          const reason = result.marketplace.error ?? result.plugins.find((p) => p.error)?.error ?? "the plugins did not install";
          return { id: target, name, status: "failed", detail: reason, ...(result.command ? { fix: `Run: ${result.command}` } : {}) };
        }
      }
      return { id: target, name, status: "installed", detail: gets };
    },
  };
}

// ---------------------------------------------------------------------------
// What the person sees
// ---------------------------------------------------------------------------

const NAME_WIDTH = 18;

export function renderPlan(plan: SetupPlan, opts: { dryRun?: boolean; onDevice?: boolean } = {}): string {
  const row = (mark: string, step: PlannedStep, text: string) => `  ${mark} ${step.name.padEnd(NAME_WIDTH)}${text}`;
  const todo = plan.steps.filter((s) => s.will !== null);
  const already = plan.steps.filter((s) => s.already !== undefined);
  const skipped = plan.steps.filter((s) => s.skipped !== undefined);
  const nothing = todo.length === 0;
  return [
    "Clipy setup: record your screen, talk it through, and your AI agent gets to work.",
    "",
    ...(nothing ? ["Everything is set up already."] : ["This installs:", ...todo.map((s) => row("+", s, s.will ?? ""))]),
    ...(already.length > 0 ? ["", "Already here:", ...already.map((s) => row("✓", s, s.already ?? ""))] : []),
    ...(skipped.length > 0 ? ["", "Left out:", ...skipped.map((s) => row("-", s, s.skipped ?? ""))] : []),
    ...(plan.agents.length === 0 ? ["", "No coding agent found here. Install Claude Code, Codex or Cursor, then run this again to connect it."] : []),
    "",
    ...(nothing ? [] : [opts.dryRun ? `Nothing is installed yet. To install it: ${SETUP_COMMAND}` : `Only this list, nothing installed: ${SETUP_COMMAND} --dry-run`]),
    ...(todo.some((s) => s.id === "app") ? [`Everything but the app: ${SETUP_COMMAND} --no-app`] : []),
    ...(plan.steps.some((s) => s.id === "app" && s.skipped === undefined)
      ? opts.onDevice
        ? ["", `Your recordings stay on this computer: nothing is sent to Clipy. (To change that: ${ONLINE_COMMAND})`, ""]
        : ["", "If you sign in to the Clipy app, the audio of your recordings goes to Clipy, for a faster and more accurate transcript.", `To keep it all on this computer: ${SETUP_COMMAND} --on-device`, ""]
      : []),
    `No account needed. To take it all out again: ${SETUP_COMMAND} --undo`,
  ].join("\n");
}

export function renderStep(step: StepResult): string {
  const mark = { installed: "✓", present: "✓", skipped: "-", failed: "✗" }[step.status];
  return `  ${mark} ${step.name.padEnd(NAME_WIDTH)}${step.detail}${step.fix ? `\n    ${step.fix}` : ""}`;
}

/** What to do in the app the first time. The clicks are the person's: macOS and Clipy ask, setup cannot answer. */
export function appFirstRunNote(platform: NodeJS.Platform): string {
  const account = 'Sign in, or choose "Use without an account" to keep every recording on this computer.';
  if (platform === "darwin") {
    return [
      "Clipy is open. In its setup window:",
      `  1. ${account}`,
      "     (Not in that window? Close it, then click the Clipy icon in the menu bar.)",
      "  2. Allow Screen Recording, Accessibility and Microphone when macOS asks.",
      "  3. If macOS wants to quit and reopen Clipy, let it.",
    ].join("\n");
  }
  const tray = platform === "win32" ? "system tray" : "panel";
  return ["Clipy is open. In its setup window:", `  ${account}`, `  (Not in that window? Close it, then click the Clipy icon in the ${tray}.)`].join("\n");
}

/** How to show an agent something from now on. */
export function nextTimeNote(platform: NodeJS.Platform, agents: readonly FoundAgent[], app: boolean): string {
  const claude = agents.some((a) => a.target === "claude" && a.command);
  const lines = ["Any time from now on:"];
  if (claude && app && platform !== "linux") {
    lines.push('  In Claude Code, press "Record with Clipy" or type  /record fix the bug I\'m about to show you');
    lines.push("  (restart Claude Code first if it was open)");
  } else {
    lines.push("  Run  clipy record --local --mic  and give your agent the recording.arec path it prints");
    if (!app && platform !== "linux") lines.push(`  To record with the Clipy app and /record too, run  ${SETUP_COMMAND}`);
  }
  if (claude) lines.push("  To have Claude watch a video, type  /watch <YouTube, Loom or X link, or a file>");
  lines.push(`  For share links and your recordings in the cloud, run  ${SETUP_COMMAND} claude`);
  return lines.join("\n");
}

/** Runs the plan in order and says how each step went. */
export async function runPlan(env: OneSetupEnv, plan: SetupPlan): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (const step of plan.steps) {
    const result = await step.run().catch((error: Error): StepResult => ({ id: step.id, name: step.name, status: "failed", detail: oneLine(error.message) }));
    results.push(result);
    if (step.will !== null) env.say(renderStep(result));
    // The app's own setup needs the person, so they can do it while the rest downloads.
    if (step.id === "app" && result.status === "installed") env.say(`\n${appFirstRunNote(env.app.platform)}\n`);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

/** The names of what undo will remove, for the question. Empty: nothing to undo. */
export function undoList(receipt: SetupReceipt): string[] {
  return [
    ...(receipt.app ? [`the Clipy app (${receipt.app})`] : []),
    ...(receipt.plugins?.length ? [`the Claude Code plugins ${receipt.plugins.join(", ")}`] : []),
    ...(receipt.skills ?? []).map((path) => `the Clipy skill (${path})`),
    ...Object.keys(receipt.kept ?? {}).map((path) => `the current Clipy skill (${path}); the one you had comes back`),
    ...(receipt.model ? [`the speech model (${receipt.model})`] : []),
    ...(receipt.speechEngine ? [`the speech engine (${receipt.speechEngine})`] : []),
    ...(receipt.cli ? ["the clipy command (npm, global)"] : []),
  ];
}

export interface UndoneStep {
  what: string;
  error?: string;
  /** What happened instead of removing it. */
  note?: string;
}

/** Removes what the receipt names. What could not be removed stays on it, so undo can be run again. */
export async function undoSetup(env: OneSetupEnv): Promise<UndoneStep[]> {
  const done: UndoneStep[] = [];
  const attempt = async (what: string, remove: () => Promise<void> | void | string, clear: (r: SetupReceipt) => void) => {
    try {
      const note = await remove();
      record(env, clear);
      done.push({ what, ...(note ? { note } : {}) });
    } catch (error) {
      done.push({ what, error: oneLine((error as Error).message) });
    }
  };
  const receipt = readReceipt(env.receiptPath);
  const { app, plugins, skills, kept, model, speechEngine } = receipt;
  if (app) await attempt("the Clipy app", () => removeApp(env.app, app), (r) => delete r.app);
  if (plugins?.length) {
    await attempt(
      "the Claude Code plugins",
      async () => {
        for (const name of plugins) {
          // Only names this CLI knows ever reach the command line.
          if (!(CLIPY_PLUGINS as readonly string[]).includes(name)) continue;
          const result = await env.setup.run("claude", ["plugin", "uninstall", `${name}@${CLIPY_MARKETPLACE_NAME}`, "--scope", "user"]);
          if (result.spawnError) throw new Error("the `claude` command is not on PATH");
          if (result.code !== 0 && !/not (installed|found)/i.test(`${result.stdout}${result.stderr}`)) throw new Error(oneLine(result.stderr || result.stdout));
        }
      },
      (r) => delete r.plugins,
    );
  }
  // A skill file that changed after setup wrote it is no longer setup's to touch.
  const changed = (path: string) => existsSync(path) && isTheirs(receipt, path, readFileSync(path, "utf8"));
  for (const path of skills ?? []) {
    await attempt(
      `the Clipy skill (${path})`,
      () => {
        if (changed(path)) return "changed since setup, so it stays";
        rmSync(path, { force: true });
      },
      (r) => {
        r.skills = r.skills?.filter((p) => p !== path);
        delete r.wrote?.[path];
      },
    );
  }
  for (const [path, copy] of Object.entries(kept ?? {})) {
    await attempt(
      `the Clipy skill (${path})`,
      () => {
        if (changed(path)) return `changed since setup, so it stays; the one from before setup is ${copy}`;
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, readFileSync(copy, "utf8"));
        rmSync(copy, { force: true });
        return "yours is back";
      },
      (r) => {
        delete r.kept?.[path];
        delete r.wrote?.[path];
      },
    );
  }
  // Both live in Clipy's own cache folder; a path anywhere else is not one setup wrote.
  const removeCached = (path: string) => {
    if (!/[\\/]clipy-local[\\/]/.test(path)) throw new Error(`${path} is not in Clipy's cache folder, so it was left alone`);
    rmSync(path, { recursive: true, force: true });
  };
  if (model) await attempt("the speech model", () => removeCached(model), (r) => delete r.model);
  if (speechEngine) await attempt("the speech engine", () => removeCached(speechEngine), (r) => delete r.speechEngine);
  if (receipt.cli) {
    await attempt(
      "the clipy command",
      async () => {
        const result = await env.npm(["uninstall", "--global", "@clipy/cli", "--no-update-notifier", "--loglevel=error"]);
        if (result.code !== 0 || result.spawnError) throw new Error((result.spawnError ?? npmReason(result.stderr)) || "npm could not remove it");
      },
      (r) => delete r.cli,
    );
  }
  return done;
}
