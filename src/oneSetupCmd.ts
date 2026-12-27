/**
 * `clipy setup` for the whole computer, at the terminal: the question, the
 * progress, `--undo`, and the first show and tell. What it installs and how is
 * in oneSetup.ts and appInstall.ts, which take everything they touch as
 * arguments; this file is where they meet the real computer.
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type InstalledApp, openApp } from "./appInstall.js";
import { agentOpenCommand, cmdSafe, handOffPrompt, recordFirstShow } from "./firstShow.js";
import { askEnter, askLine, isAutomatedRun, openKeyboard, saidYes } from "./hostedOffer.js";
import { CAPTURE_OVER, type LocalEnv } from "./local/commands.js";
import { installEnv, npmCommand, realSpeechEngine, type SpeechEngine } from "./local/speechEngine.js";
import { readBridgeInfo } from "./macBridge.js";
import { keepsOnDevice, setKeepsOnDevice } from "./onDevice.js";
import {
  AGENT_NAMES,
  type OneSetupEnv,
  type SetupPlan,
  SETUP_COMMAND,
  nextTimeNote,
  planSetup,
  readReceipt,
  renderPlan,
  runPlan,
  undoList,
  undoSetup,
} from "./oneSetup.js";
import type { CommandResult, SetupEnv } from "./setupTypes.js";

export interface SetupCli {
  apiUrl: string;
  version: string;
  /** The bundled SKILL.md. */
  skill: string;
  receiptPath: string;
  setup: SetupEnv;
  local: LocalEnv;
  printJson: (data: unknown) => void;
}

export interface SetupOptions {
  json: boolean;
  yes: boolean;
  undo: boolean;
  /** Say what setup would install, and stop there. */
  dryRun: boolean;
  /** Keep the recordings the Clipy app makes on this computer (`onDevice.ts`). */
  onDevice: boolean;
  /** Install the desktop app; false with --no-app. */
  app: boolean;
  /** Offer the first show and tell at the end. */
  record: boolean;
}

export async function cmdOneSetup(cli: SetupCli, opts: SetupOptions): Promise<void> {
  let progressShown = false;
  const say = (line: string) => {
    if (progressShown) process.stderr.write("\r\x1b[2K");
    progressShown = false;
    (opts.json ? process.stderr : process.stdout).write(`${line}\n`);
  };
  const keyboard = !opts.json && process.stdout.isTTY && !isAutomatedRun(process.env) ? openKeyboard() : null;

  const direct = (command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv } = {}): Promise<CommandResult> =>
    new Promise((resolveRun) => {
      const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"], env: options.env ?? process.env, windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", (e: Error) => resolveRun({ code: -1, stdout, stderr, spawnError: e.message }));
      child.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
    });
  /** A program with the person's own terminal, while setup itself reads nothing from it. */
  const attended = (command: string, args: readonly string[], shell = false): Promise<number> =>
    new Promise((resolveRun) => {
      keyboard?.input.pause();
      const child = spawn(command, [...args], { stdio: [keyboard?.input ?? "ignore", "inherit", "inherit"], shell });
      child.on("error", () => resolveRun(-1));
      child.on("close", (code) => resolveRun(code ?? 1));
    });
  const self = (args: readonly string[]) => {
    const child = spawn(process.execPath, [process.argv[1], ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let endCapture = () => {};
    const over = new Promise<void>((resolveOver) => (endCapture = resolveOver));
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      if (stderr.includes(CAPTURE_OVER)) endCapture();
    });
    const done = new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun) => {
      child.on("error", (e: Error) => resolveRun({ code: -1, stdout, stderr: e.message }));
      child.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
    });
    void done.then(endCapture);
    return { child, over, done };
  };
  const enter = (prompt: string, signal?: AbortSignal) => (keyboard ? askEnter(prompt, keyboard.input, { signal }) : Promise.resolve(false));

  const npm = npmCommand();
  const percent = (label: string) => {
    let last = -1;
    return (fraction: number) => {
      const pct = Math.min(100, Math.floor(fraction * 100));
      if (!process.stderr.isTTY || pct === last) return;
      last = pct;
      progressShown = true;
      process.stderr.write(`\r\x1b[2K  ${label}: ${pct}%`);
    };
  };
  const appProgress = percent("Clipy app");
  const env: OneSetupEnv = {
    version: cli.version,
    receiptPath: cli.receiptPath,
    say,
    setup: cli.setup,
    skill: cli.skill,
    attended: keyboard ? attended : null,
    npm: (args) =>
      new Promise((resolveRun) => {
        const child = spawn(npm.cmd, [...npm.args, ...args], { stdio: ["ignore", "ignore", "pipe"], shell: npm.shell, env: installEnv(process.env), windowsHide: true });
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
        child.on("error", (e: Error) => resolveRun({ code: -1, stdout: "", stderr, spawnError: e.message }));
        child.on("close", (code) => resolveRun({ code: code ?? 1, stdout: "", stderr }));
      }),
    speech: speechFor(cli.local, cli.local.speech ?? realSpeechEngine(), percent("Speech model")),
    app: {
      platform: process.platform,
      arch: process.arch,
      home: homedir(),
      env: process.env,
      run: direct,
      launch: (command, args, options = {}) => {
        const child = spawn(command, [...args], { detached: true, stdio: "ignore", env: options.env ?? process.env });
        child.on("error", () => {});
        child.unref();
      },
      fetch,
      apiUrl: cli.apiUrl,
      userAgent: `clipy-cli/${cli.version}`,
      progress: (done, total) => total > 0 && appProgress(done / total),
    },
  };

  try {
    if (opts.undo) {
      const list = undoList(readReceipt(env.receiptPath));
      if (list.length === 0) {
        if (opts.json) cli.printJson({ ok: true, mode: "undo", removed: [] });
        else say("Setup has installed nothing here that is left to remove.");
        return;
      }
      say(["This removes what setup installed:", ...list.map((what) => `  - ${what}`), "Your recordings, your settings and ffmpeg stay."].join("\n"));
      if (opts.dryRun) {
        if (opts.json) cli.printJson({ ok: true, mode: "plan", undo: list });
        return;
      }
      if (!opts.yes) {
        const answer = keyboard ? await askLine("Remove it? [y/N] ", keyboard.input) : "";
        if (!saidYes(answer)) {
          say(keyboard ? "Nothing was removed." : "Nothing was removed. Add --yes to go ahead.");
          if (!keyboard) process.exitCode = 2;
          return;
        }
      }
      const removed = await undoSetup(env);
      if (opts.json) cli.printJson({ ok: removed.every((r) => !r.error), mode: "undo", removed });
      else for (const r of removed) say(r.error ? `  ✗ ${r.what}: ${r.error}` : `  ✓ ${r.what}${r.note ? `: ${r.note}` : ""}`);
      if (removed.some((r) => r.error)) process.exitCode = 1;
      return;
    }

    const plan = await planSetup(env, { app: opts.app });
    const settings = dirname(env.receiptPath);
    const onDevice = opts.onDevice || keepsOnDevice(settings);
    say(`\n${renderPlan(plan, { dryRun: opts.dryRun, onDevice })}\n`);
    const todo = plan.steps.some((s) => s.will !== null);
    if (opts.dryRun) {
      if (opts.json) cli.printJson({ ok: true, mode: "plan", steps: plan.steps.map(planStep), recordings: onDevice ? "on-device" : "online" });
      return;
    }
    if (todo && !opts.yes && !(await enter("Press Enter to start, or Ctrl-C to stop. "))) {
      say(keyboard ? "Nothing was installed." : `Nothing was installed. To go ahead, run: ${SETUP_COMMAND} --yes`);
      if (!keyboard) process.exitCode = 2;
      return;
    }
    if (opts.onDevice) setKeepsOnDevice(settings, true);
    const steps = await runPlan(env, plan);
    const failed = steps.filter((s) => s.status === "failed");
    if (failed.length > 0) process.exitCode = 1;
    if (opts.json) {
      cli.printJson({ ok: failed.length === 0, mode: "all", steps, undo: `${SETUP_COMMAND} --undo`, restartRequired: true });
      return;
    }
    if (todo) say(failed.length === 0 ? "\nClipy is ready." : `\n${failed.length} of ${steps.length} steps did not finish. Fix them as above and run setup again: it carries on from there.`);

    // The first show and tell needs a person, a screen and a recorder that works here.
    const wayland = process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
    const ready = (id: string) => steps.some((s) => s.id === id && (s.status === "installed" || s.status === "present"));
    const canShow = process.platform === "linux" ? Boolean(process.env.DISPLAY) && !wayland && ready("ffmpeg") && ready("speech") : plan.app() !== null;
    if (keyboard && opts.record && canShow) {
      const app = plan.app();
      const newApp = steps.some((s) => s.id === "app" && s.status === "installed");
      if (app && !newApp && process.platform !== "linux") await openIfClosed(env, app);
      say("\nNow show your agent something: a bug, a design, or how you do a task.");
      const taken = await recordFirstShow({
        platform: process.platform,
        newApp,
        onDevice,
        say,
        enter,
        clipy: (args) => self(args).done,
        start: self,
      });
      if (taken) {
        say(`\nYour recording: ${taken.arec}`);
        const prompt = handOffPrompt(taken.arec);
        const agent = plan.agents.find((a) => a.command && agentOpenCommand(a.target, prompt));
        const open = agent ? agentOpenCommand(agent.target, prompt) : null;
        const windows = process.platform === "win32";
        if (agent && open && (!windows || cmdSafe(prompt))) {
          say(`Opening ${AGENT_NAMES[agent.target]} with it...\n`);
          // On Windows the agent's command is a .cmd shim, which only starts through a shell.
          if ((await attended(open.cmd, windows ? open.args.map((a) => `"${a}"`) : open.args, windows)) !== -1) return;
        }
        say(`Give your agent this:\n\n  ${prompt}\n`);
      }
    }
    say(`\n${nextTimeNote(process.platform, plan.agents, plan.app() !== null)}`);
  } finally {
    keyboard?.close();
  }
}

/** One line of the plan, for `--dry-run --json`. */
function planStep(step: SetupPlan["steps"][number]): { id: string; name: string; status: "to-install" | "present" | "skipped"; detail: string } {
  const { id, name } = step;
  if (step.will !== null) return { id, name, status: "to-install", detail: step.will };
  return { id, name, status: step.already === undefined ? "skipped" : "present", detail: step.already ?? step.skipped ?? "" };
}

/** On a second run the app may be installed but closed: open it, and give it a moment to answer. */
async function openIfClosed(env: OneSetupEnv, app: InstalledApp): Promise<void> {
  const running = () => {
    try {
      return Boolean(readBridgeInfo("cloud"));
    } catch {
      return false;
    }
  };
  if (running()) return;
  await openApp(env.app, app);
  for (let i = 0; i < 30 && !running(); i += 1) await sleep(500);
}

/** On-device speech for the whole-computer setup: the model local mode is set to, and the engine that runs it. */
function speechFor(local: LocalEnv, engine: SpeechEngine, progress: (fraction: number) => void): OneSetupEnv["speech"] {
  const deps = local.deps();
  let chosen: ReturnType<typeof deps.loadConfig>["transcription"];
  try {
    chosen = deps.loadConfig().transcription;
  } catch {
    return null;
  }
  // Someone else transcribes (their own key): there is nothing to download.
  if (chosen.kind !== "local") return null;
  const model = chosen.model;
  return {
    model,
    modelReady: () => deps.modelStatus(model).installed,
    downloadModel: () => deps.downloadModel(model, { onProgress: progress }),
    engineReady: () => engine.status().installed,
    installEngine: async () => (await engine.install()).dir,
  };
}
