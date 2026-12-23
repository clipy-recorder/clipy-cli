/**
 * The run folder: what Clipy did on a computer or in a browser, step by step.
 * Computer use, the browser and `clipy do` all write this one shape:
 *
 *   ~/.config/clipy/runs/<runId>/          0700
 *     run.json       what was asked, where, how it ended
 *     steps.jsonl    one line per step, on the video's clock
 *     recording.mp4 or recording.webm
 *     frames/
 *
 * Typed text is kept as its length unless the person asked to keep it, and
 * nothing typed into a password field is kept at all. Nothing here uploads by
 * itself: `publishRun` hands the video and the steps to `clipy proof`, which
 * is the one upload (or --local) path the CLI has.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Replay } from "../qa/script.js";
import type { ActAction, ActMode, ActTarget, ConfirmKind, RefuseKind } from "./safety.js";

export type RunKind = "computer" | "browser" | "do" | "guide";
export type RunStatus = "running" | "done" | "stopped" | "failed";
/** What the driver said happened, as far as it could tell. */
export type StepVerdict =
  | "confirmed"
  | "partial"
  | "unverifiable"
  | "suspected_noop"
  | "refused"
  | "preview"
  | "failed"
  | "note";
/** How a step that needed a yes was answered. */
export type StepConfirmed = "not_needed" | "yes" | "no" | "no_one_to_ask";

export interface RunFile {
  schema: 1;
  id: string;
  kind: RunKind;
  title: string;
  task: string;
  mode: ActMode;
  startedAt: string;
  endedAt: string | null;
  status: RunStatus;
  /** Who drove: "claude", "codex", "cursor", a model id, or null. */
  agent: string | null;
  /** Apps, windows and sites it touched, in order. */
  targets: string[];
  /** File name of the video in this folder, or null when nothing was recorded. */
  video: string | null;
  summary?: string;
}

export interface RunStep {
  schema: 1;
  n: number;
  /** Milliseconds on the video's clock (from the run's start without a video). */
  tMs: number;
  /** "click", "type", "key", ... or "note" for something the agent said. */
  action: string;
  /** The control in plain words: `button "Save" in Text Editor`. */
  target: string | null;
  /** Typed text, only with keepText and never from a password field. */
  text: string | null;
  /** How long the typed text was. */
  textLength?: number;
  ok: boolean;
  verdict: StepVerdict;
  confirmed: StepConfirmed;
  /** Why it asked or was refused. */
  risk?: ConfirmKind | RefuseKind;
  note: string | null;
  /** Where the time went, for steps that were timed. */
  timing?: StepTiming;
  /** What `clipy qa save` needs to do this step again. Stays in this folder. */
  replay?: Replay;
}

/** Milliseconds. */
export interface StepTiming {
  /** From the previous answer to this request: the agent thinking. */
  thinkMs?: number;
  /** Reading the target again right before acting. */
  readMs?: number;
  /** Waiting for the person's yes or no. */
  askMs?: number;
  /** The driver doing it. */
  actMs?: number;
  /** Until the window stopped changing. */
  settleMs?: number;
}

export interface StepInput {
  action: ActAction | { type: "note" | "check" };
  target?: ActTarget | null;
  ok: boolean;
  verdict: StepVerdict;
  confirmed?: StepConfirmed;
  risk?: ConfirmKind | RefuseKind | null;
  note?: string;
  /** When it happened (Date.now() clock). Defaults to now. */
  at?: number;
  timing?: StepTiming;
  replay?: Replay;
}

export interface CreateRunOptions {
  kind: RunKind;
  task: string;
  mode: ActMode;
  title?: string;
  agent?: string | null;
  /** Keep the text that was typed, not only its length. */
  keepText?: boolean;
  /** Parent folder, for tests. Defaults to runsRoot(). */
  root?: string;
}

/** `~/.config/clipy`, or the same under XDG_CONFIG_HOME: where config.json lives. */
export function clipyConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "clipy");
}

export function runsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(clipyConfigDir(env), "runs");
}

/** Sortable by time, safe as a folder name on every platform. */
function newRunId(now = new Date()): string {
  return `${now.toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z")}-${randomBytes(4).toString("hex")}`;
}

/** One line, no control characters, bounded. Screen text ends up in notes. */
export function oneLine(text: string, max = 200): string {
  const flat = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** `button "Save" in Text Editor`, or null when nothing is known. */
export function describeTarget(target: ActTarget | null | undefined): string | null {
  if (!target) return null;
  const role = (target.role ?? "")
    .replace(/^AX/u, "")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/^push button$/iu, "button")
    .toLowerCase();
  const name = oneLine(target.name || target.altNames?.find((n) => n.trim()) || "", 80);
  const place = oneLine(target.app || target.title || target.url || "", 60);
  const what = target.password
    ? "password field"
    : [role, name ? `"${name}"` : ""].filter(Boolean).join(" ");
  if (!what) return place || null;
  return place ? `${what} in ${place}` : what;
}

/** One step in the words of the person watching the video. */
export function describeStep(step: RunStep): string {
  const on = step.target ? ` ${step.target}` : "";
  const length = step.textLength ? ` ${step.textLength} character${step.textLength === 1 ? "" : "s"}` : "";
  let text: string;
  switch (step.action) {
    case "note":
      return step.note ?? "";
    case "check":
      return `${step.ok ? "Checked" : "Check failed"}: ${step.note ?? ""}`;
    case "click":
      text = `Clicked${on || " the screen"}`;
      break;
    case "type":
      text = step.text !== null ? `Typed "${oneLine(step.text, 160)}"` : `Typed${length}`;
      if (step.target) text += ` into ${step.target}`;
      break;
    case "key":
      text = `Pressed a key${step.target ? ` on ${step.target}` : ""}`;
      break;
    case "scroll":
      text = `Scrolled${on}`;
      break;
    case "drag":
      text = `Dragged${on}`;
      break;
    case "open":
    case "navigate":
      text = `Opened${on || " an app"}`;
      break;
    default:
      text = `${step.action.charAt(0).toUpperCase()}${step.action.slice(1)}${on}`;
  }
  if (step.note) text += step.action === "key" || step.action === "open" || step.action === "navigate" ? `: ${step.note}` : ` (${step.note})`;
  if (step.verdict === "preview") return `Preview, not done: ${text}`;
  if (step.verdict === "refused") return `Not done: ${text}`;
  if (!step.ok) return `Did not work: ${text}`;
  if (step.confirmed === "yes") return `${text}, after the person said yes`;
  return text;
}

export class Run {
  readonly dir: string;
  readonly file: RunFile;
  readonly steps: RunStep[] = [];
  private readonly keepText: boolean;
  private clockStart: number;

  private constructor(dir: string, file: RunFile, keepText: boolean, startedAt: number) {
    this.dir = dir;
    this.file = file;
    this.keepText = keepText;
    this.clockStart = startedAt;
  }

  static create(opts: CreateRunOptions): Run {
    const now = new Date();
    const id = newRunId(now);
    const root = opts.root ?? runsRoot();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = join(root, id);
    mkdirSync(dir, { mode: 0o700 });
    // The umask can only take bits away; an existing root may be looser.
    chmodSync(dir, 0o700);
    mkdirSync(join(dir, "frames"), { mode: 0o700 });
    const task = opts.task.trim();
    const run = new Run(
      dir,
      {
        schema: 1,
        id,
        kind: opts.kind,
        title: oneLine(opts.title?.trim() || task || "Clipy run", 120),
        task,
        mode: opts.mode,
        startedAt: now.toISOString(),
        endedAt: null,
        status: "running",
        agent: opts.agent ?? null,
        targets: [],
        video: null,
      },
      opts.keepText === true,
      now.getTime(),
    );
    writeFileSync(join(dir, "steps.jsonl"), "", { mode: 0o600 });
    run.save();
    return run;
  }

  get id(): string {
    return this.file.id;
  }
  get framesDir(): string {
    return join(this.dir, "frames");
  }
  /** Where the recorder should write. */
  videoPath(container: "mp4" | "webm"): string {
    return join(this.dir, `recording.${container}`);
  }

  /** The video starts now (or at `at`): later steps are timed from here, and earlier ones sit at its start. */
  markVideoStart(at = Date.now()): void {
    this.clockStart = at;
    if (this.steps.length === 0) return;
    for (const step of this.steps) step.tMs = 0;
    writeFileSync(join(this.dir, "steps.jsonl"), this.steps.map((s) => `${JSON.stringify(s)}\n`).join(""), { mode: 0o600 });
  }

  /** Milliseconds on the video's clock. */
  elapsedMs(at = Date.now()): number {
    return Math.max(0, Math.round(at - this.clockStart));
  }

  addTarget(label: string | null | undefined): void {
    const clean = label ? oneLine(label, 120) : "";
    if (!clean || this.file.targets.includes(clean)) return;
    this.file.targets.push(clean);
    this.save();
  }

  setTitle(title: string): void {
    const clean = oneLine(title, 120);
    if (!clean) return;
    this.file.title = clean;
    this.save();
  }

  setVideo(path: string | null): void {
    this.file.video = path ? basename(path) : null;
    this.save();
  }

  /** The video's full path, when there is one on disk. */
  video(): string | null {
    if (!this.file.video) return null;
    const path = join(this.dir, this.file.video);
    return existsSync(path) ? path : null;
  }

  step(input: StepInput): RunStep {
    const { action, target } = input;
    const typed = action.type === "type" ? action.text : null;
    const secret = Boolean(target?.password) || input.risk === "password" || input.risk === "credentials";
    let note = input.note ? oneLine(input.note, 500) : null;
    if (!note && action.type === "key") {
      // A single character is typed text, not a shortcut.
      const keys = action.keys.trim();
      note = [...keys].length === 1 && !this.keepText ? null : secret ? null : keys;
    }
    if (!note && action.type === "open") note = oneLine(action.what, 200);
    if (!note && action.type === "navigate") note = oneLine(action.url.replace(/[?#].*$/u, ""), 200);
    const step: RunStep = {
      schema: 1,
      n: this.steps.length + 1,
      tMs: this.elapsedMs(input.at),
      action: action.type,
      target: describeTarget(target),
      text: typed !== null && this.keepText && !secret ? typed : null,
      ...(typed !== null && !target?.password ? { textLength: [...typed].length } : {}),
      ok: input.ok,
      verdict: input.verdict,
      confirmed: input.confirmed ?? "not_needed",
      ...(input.risk ? { risk: input.risk } : {}),
      note,
      ...(input.timing ? { timing: input.timing } : {}),
      ...(input.replay && input.ok && input.verdict !== "preview" ? { replay: this.withoutTyped(input.replay, secret) } : {}),
    };
    this.steps.push(step);
    appendFileSync(join(this.dir, "steps.jsonl"), `${JSON.stringify(step)}\n`, { mode: 0o600 });
    if (input.target) this.addTarget(input.target.app || input.target.title || input.target.url);
    return step;
  }

  /** Typed text and what an address carries after the ? are kept only with keepText, like everywhere else. */
  private withoutTyped(replay: Replay, secret: boolean): Replay {
    if (this.keepText && !secret) return replay;
    if (replay.do === "fill" || replay.do === "type") return { ...replay, text: null };
    if (replay.do === "dialog" && replay.text !== undefined) return { ...replay, text: null };
    if (replay.do === "check" && replay.value !== undefined) return { ...replay, value: null };
    if (replay.do === "press" && [...(replay.key ?? "")].length === 1) return { ...replay, key: null };
    for (const field of ["url", "what"] as const) {
      const full = replay.do === "open" ? replay[field] : undefined;
      if (full === undefined || !/^https?:/iu.test(full)) continue;
      const url = full.replace(/[?#].*$/u, "");
      return url === full ? replay : { ...replay, [field]: url, cut: true };
    }
    return replay;
  }

  note(text: string, at?: number): RunStep {
    return this.step({ action: { type: "note" }, ok: true, verdict: "note", note: text, at });
  }

  finish(status: Exclude<RunStatus, "running">, summary?: string): void {
    this.file.status = status;
    this.file.endedAt = new Date().toISOString();
    if (summary?.trim()) this.file.summary = oneLine(summary, 2000);
    this.save();
  }

  private save(): void {
    // Written whole and renamed, so a reader never sees half a file.
    const path = join(this.dir, "run.json");
    writeFileSync(`${path}.tmp`, `${JSON.stringify(this.file, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
}

/** Reads a finished run back, skipping a last line cut short by a crash. */
export function readRun(dir: string): { file: RunFile; steps: RunStep[] } {
  const file = JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as RunFile;
  const steps: RunStep[] = [];
  for (const line of readFileSync(join(dir, "steps.jsonl"), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      steps.push(JSON.parse(line) as RunStep);
    } catch {
      break;
    }
  }
  return { file, steps };
}

/** `clipy proof` takes at most this many notes. */
export const MAX_PROOF_NOTES = 200;

/**
 * The steps as timestamped notes for the transcript. They say what the agent
 * reported doing: driver-attested, not checked by Clipy.
 */
export function stepsToNotes(steps: readonly RunStep[], max = MAX_PROOF_NOTES): Array<{ tMs: number; text: string }> {
  const notes = steps
    .map((s) => ({ tMs: s.tMs, text: oneLine(describeStep(s), 400), note: s.action === "note" }))
    .filter((n) => n.text !== "");
  if (notes.length <= max) return notes.map(({ tMs, text }) => ({ tMs, text }));
  // Too many: what the agent said stays, and steps go from the middle out.
  const said = notes.filter((n) => n.note).slice(0, max - 1);
  const room = max - 1 - said.length;
  const acted = notes.filter((n) => !n.note);
  const every = room > 0 ? acted.length / room : 0;
  const kept = room > 0 ? Array.from({ length: Math.min(room, acted.length) }, (_, i) => acted[Math.floor(i * every)]) : [];
  const out = [...said, ...kept].sort((a, b) => a.tMs - b.tMs).map(({ tMs, text }) => ({ tMs, text }));
  out.push({ tMs: out[out.length - 1]?.tMs ?? 0, text: `${notes.length - out.length} more steps are in the run folder.` });
  return out;
}

export interface PublishOptions {
  /** Build the AREC on this machine and upload nothing. */
  local?: boolean;
  /** Folder for --local. */
  out?: string;
  description?: string;
  recordingKind?: string;
  /** Wait until the transcript is ready before returning. */
  wait?: boolean;
  /**
   * Connection settings. The key goes to the child in its environment, never
   * on its command line, where other programs could read it.
   */
  apiUrl?: string;
  apiKey?: string | null;
  /** This CLI's entry file, for tests. */
  cliPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PublishResult {
  ok: boolean;
  /** Watch page, for a hosted recording. */
  watchUrl: string | null;
  /** AREC address, or the path of the local .arec file. */
  arec: string | null;
  recordingId: string | null;
  /** The JSON `clipy proof` printed. */
  raw: Record<string, unknown> | null;
  /** Plain words, when ok is false. */
  error: string | null;
  runDir: string;
}

function firstString(raw: Record<string, unknown> | null, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = raw?.[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

/**
 * Sends the video and the steps through `clipy proof --video`, in a process of
 * its own, so a failure there never takes the caller down. The run folder
 * stays as it is either way.
 */
export async function publishRun(run: Run, opts: PublishOptions = {}): Promise<PublishResult> {
  const none = (error: string): PublishResult => ({
    ok: false,
    watchUrl: null,
    arec: null,
    recordingId: null,
    raw: null,
    error,
    runDir: run.dir,
  });
  const video = run.video();
  if (!video) return none("There is no recording for this run.");
  const cli = opts.cliPath ?? process.argv[1];
  const args = [cli, "proof", "--video", video, "--title", run.file.title, "--type", opts.recordingKind ?? "demo", "--json"];
  const description = opts.description ?? run.file.summary;
  if (description) args.push(`--description=${oneLine(description, 1000)}`);
  for (const note of stepsToNotes(run.steps)) args.push(`--note=${(note.tMs / 1000).toFixed(1)}: ${note.text}`);
  if (opts.wait) args.push("--wait");
  if (opts.local) args.push("--local", "--out", opts.out ?? join(run.dir, "local"));
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  if (opts.apiUrl) env.CLIPY_API_URL = opts.apiUrl;
  if (opts.apiKey) env.CLIPY_API_KEY = opts.apiKey;

  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    child.on("error", (e) => done({ code: 1, stdout: out, stderr: e.message }));
    child.on("close", (c) => done({ code: c, stdout: out, stderr: err }));
  });
  let raw: Record<string, unknown> | null = null;
  try {
    raw = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    raw = null;
  }
  if (code !== 0 || !raw) {
    const said = stderr.replace(/\u001b\[[0-9;]*m/gu, "").trim().split("\n").filter(Boolean).pop() ?? "";
    const detail = firstString(raw, "error") ?? said.replace(/^error:\s*/u, "");
    return { ...none(detail || "The recording could not be saved."), raw };
  }
  return {
    ok: true,
    watchUrl: firstString(raw, "shareUrl"),
    arec: firstString(raw, "contextUrl", "arecPath", "arec"),
    recordingId: firstString(raw, "id"),
    raw,
    error: null,
    runDir: run.dir,
  };
}
