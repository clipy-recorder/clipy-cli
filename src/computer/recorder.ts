/**
 * The recording of a run: the window the agent works in and nothing else,
 * unless the person asked for the whole screen.
 *
 * Linux: the CLI's own X11 window recorder. When the agent moves on to another
 * window, that one is recorded next and the parts are joined.
 * macOS and Windows: the Clipy app, over its agent bridge. It records the
 * first window and saves the recording itself.
 *
 * When only the named window cannot be recorded, there is no recording and
 * the result says so. It never falls back to the whole screen by itself.
 */

import { spawn } from "node:child_process";
import { chmodSync, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "../act/run.js";
import {
  defaultDisplay,
  ffmpegCaps,
  finalizeArgs,
  isWaylandSession,
  listDisplays,
  realRunner,
  segmentsWithGaps,
  startScreenRecorder,
  type FfmpegCaps,
  type LinuxTarget,
  type Runner,
  type ScreenRecorder,
} from "../linuxScreen.js";
import { bridgeRequest, readBridgeInfo, type BridgeInfo } from "../macBridge.js";
import { discardUnlessKept, settleLocalAudio } from "../onDevice.js";
import type { Driver } from "./driverClient.js";
import type { WindowInfo } from "./session.js";

export interface RecordingEnd {
  /** The finished video. */
  file?: string;
  /** Where the Clipy app saved it, when the app recorded. */
  published?: { watchUrl: string | null; arec: string | null };
  /** Why there is no recording, when it was thrown away. */
  discarded?: string;
}

export interface Recorder {
  start(window: WindowInfo, run: Run): Promise<{ startedAt: number; what: string }>;
  /** The agent works in this window now. */
  follow(window: WindowInfo): Promise<void>;
  note(text: string): void;
  /** When it may not be published, nothing is uploaded, now or later. */
  finish(mayPublish: boolean): Promise<RecordingEnd>;
}

export type RecordScope = "window" | "screen";

interface Part {
  path: string;
  startedAt: number;
  endedAt: number;
}

export class LinuxRecorder implements Recorder {
  private live: { recorder: ScreenRecorder; window: number | null; timer: NodeJS.Timeout; target: LinuxTarget; ended: boolean; failed: string | null } | null = null;
  private readonly parts: Part[] = [];
  private readonly bounds = new Map<number, { x: number; y: number; width: number; height: number } | null>();
  private run: Run | null = null;
  private caps: FfmpegCaps | null = null;
  private frame: { width: number; height: number } | null = null;

  constructor(
    private readonly driver: Driver,
    private readonly scope: RecordScope,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async start(window: WindowInfo, run: Run): Promise<{ startedAt: number; what: string }> {
    this.run = run;
    const display = this.env.DISPLAY;
    if (!display || isWaylandSession(this.env)) {
      throw new Error("this desktop runs Wayland, which does not let the CLI record a window. The run's steps are kept.");
    }
    this.caps = ffmpegCaps(realRunner, this.env);
    if (!this.caps.available) throw new Error("recording needs ffmpeg. Install it, for example with: sudo apt install ffmpeg");
    const startedAt = await this.open(window);
    return { startedAt, what: this.scope === "screen" ? "the whole screen" : `the ${window.app || "app"} window` };
  }

  private async open(window: WindowInfo): Promise<number> {
    const display = this.env.DISPLAY!;
    let target: LinuxTarget;
    if (this.scope === "screen") {
      target = { kind: "display", display: defaultDisplay({ xDisplay: display, displays: listDisplays(display, realRunner, this.env), windows: [] }) };
    } else {
      await this.refresh(window);
      const b = this.bounds.get(window.id);
      if (!b) throw new Error("the window to record is closed or minimized");
      target = { kind: "window", window: { id: window.id, app_name: window.app, title: window.title, ...b } };
    }
    const recorder = await startScreenRecorder({
      xDisplay: display,
      target,
      tmpDir: join(this.run!.dir, `part-${this.parts.length}`),
      caps: this.caps!,
      env: this.env,
      run: this.geometryRunner(window),
    });
    const live = { recorder, window: this.scope === "screen" ? null : window.id, target, ended: false, failed: null as string | null, timer: undefined as unknown as NodeJS.Timeout };
    live.timer = setInterval(() => {
      if (live.ended) return;
      if (live.window !== null) void this.refresh(window).catch(() => {});
      try {
        recorder.tick();
        live.ended = recorder.ended();
      } catch (e) {
        live.ended = true;
        live.failed = e instanceof Error ? e.message : String(e);
      }
    }, 400);
    live.timer.unref();
    this.live = live;
    return recorder.startedAt;
  }

  /** Where the window is, from the driver: xwininfo is often not installed. */
  private async refresh(window: WindowInfo): Promise<void> {
    const result = await this.driver.call("list_windows", { on_screen_only: true });
    if (result.isError) return;
    const list = Array.isArray(result.data.windows) ? (result.data.windows as Array<Record<string, unknown>>) : [];
    const w = list.find((x) => x.window_id === window.id);
    this.bounds.set(window.id, w ? { x: Number(w.x) || 0, y: Number(w.y) || 0, width: Number(w.width) || 0, height: Number(w.height) || 0 } : null);
  }

  /** Answers the recorder's xwininfo questions with what the driver said. */
  private geometryRunner(window: WindowInfo): Runner {
    return (cmd, args, env) => {
      if (cmd !== "xwininfo" || args[0] !== "-id") return realRunner(cmd, args, env);
      const b = this.bounds.get(window.id);
      if (!b) return { status: 1, stdout: "", stderr: "" };
      const lines = [
        `  Absolute upper-left X:  ${b.x}`,
        `  Absolute upper-left Y:  ${b.y}`,
        `  Width: ${b.width}`,
        `  Height: ${b.height}`,
        "  Map State: IsViewable",
      ];
      return { status: 0, stdout: lines.join("\n"), stderr: "" };
    };
  }

  private async closeLive(): Promise<void> {
    const live = this.live;
    if (!live) return;
    this.live = null;
    clearInterval(live.timer);
    const dir = join(this.run!.dir, `part-${this.parts.length}`);
    const endedAt = Date.now();
    const file = await live.recorder.finish();
    const kept = join(this.run!.dir, `.part-${this.parts.length}${file.endsWith(".mp4") ? ".mp4" : ".webm"}`);
    renameSync(file, kept);
    chmodSync(kept, 0o600);
    rmSync(dir, { recursive: true, force: true });
    const size = live.target.kind === "window" ? live.target.window : live.target.display;
    this.frame ??= { width: size.width, height: size.height };
    this.parts.push({ path: kept, startedAt: live.recorder.startedAt, endedAt });
  }

  async follow(window: WindowInfo): Promise<void> {
    if (!this.run || this.scope === "screen" || (this.live?.window === window.id && !this.live.ended)) return;
    await this.closeLive();
    await this.open(window);
  }

  note(): void {
    // Notes are in steps.jsonl and travel with the upload.
  }

  async finish(): Promise<RecordingEnd> {
    await this.closeLive();
    if (this.parts.length === 0) throw new Error("the recording is empty");
    const webm = this.parts[0].path.endsWith(".webm");
    const out = this.run!.videoPath(webm ? "webm" : "mp4");
    if (this.parts.length === 1) {
      renameSync(this.parts[0].path, out);
      return { file: out };
    }
    const args = finalizeArgs({
      segments: segmentsWithGaps(this.parts),
      frame: this.frame!,
      encoder: webm ? "libvpx" : "libx264",
      output: out,
    });
    const code = await new Promise<number | null>((done) => {
      const child = spawn("ffmpeg", args, { stdio: "ignore", env: this.env });
      child.on("error", () => done(1));
      child.on("close", done);
    });
    if (code !== 0 || !existsSync(out) || statSync(out).size === 0) throw new Error(`the parts are in ${this.run!.dir}, but ffmpeg could not join them`);
    for (const p of this.parts) rmSync(p.path, { force: true });
    chmodSync(out, 0o600);
    return { file: out };
  }
}

/** macOS and Windows: the Clipy app records the window and saves the recording. */
export class AppRecorder implements Recorder {
  private info: BridgeInfo | null = null;
  /** The recorded window, and those already said to be missing. */
  private readonly windows = new Set<number>();

  constructor(
    private readonly local: boolean,
    private readonly scope: RecordScope,
    private readonly title: string,
  ) {}

  async start(window: WindowInfo): Promise<{ startedAt: number; what: string }> {
    const info = readBridgeInfo(this.local ? "local" : "cloud");
    let source: Record<string, unknown> | undefined;
    if (this.scope === "window") {
      const sources = await bridgeRequest(info, "sources");
      const windows = Array.isArray(sources.windows) ? (sources.windows as Array<{ id: number }>) : [];
      if (!windows.some((w) => w.id === window.id)) throw new Error("the Clipy app cannot see this window");
      source = { type: "window", id: window.id };
    }
    const audio = this.local ? await settleLocalAudio(info) : { onDevice: false };
    const started = await bridgeRequest(info, "start", {
      audio: { includeSystemAudio: false, includeMic: false },
      maxSec: 1800,
      title: this.title,
      notes: [],
      ...(source ? { source } : {}),
      ...(audio.onDevice ? { onDevice: true } : {}),
    });
    if (this.local && started.local !== true) {
      await bridgeRequest(info, "abort").catch(() => {
        throw new Error("the Clipy app started a recording that uploads, and it could not be stopped from here. Cancel it in the Clipy app");
      });
      throw new Error("the Clipy app cannot keep this recording on the computer, so it was thrown away. Update Clipy from https://clipy.online/download");
    }
    await discardUnlessKept(info, audio, started);
    this.info = info;
    this.windows.add(window.id);
    return { startedAt: Date.now(), what: this.scope === "screen" ? "the whole screen" : `the ${window.app || "app"} window` };
  }

  async follow(window: WindowInfo): Promise<void> {
    // The app records one window per take.
    if (!this.info || this.scope === "screen" || this.windows.has(window.id)) return;
    this.windows.add(window.id);
    throw new Error("the Clipy app records one window at a time");
  }

  note(text: string): void {
    if (this.info && text) void bridgeRequest(this.info, "mark", { text }).catch(() => {});
  }

  async finish(mayPublish: boolean): Promise<RecordingEnd> {
    if (!this.info) throw new Error("the recording never started");
    // The app publishes the link as part of "stop", so a run that may not
    // be published is thrown away instead. A local recording never leaves the computer.
    if (!mayPublish && !this.local) {
      return bridgeRequest(this.info, "abort").then(
        () => ({ discarded: "the run was stopped, so the recording was thrown away and nothing was uploaded." }),
        () => ({ discarded: "the run was stopped, but the Clipy app did not throw the recording away. Cancel it in the Clipy app, or it can upload." }),
      );
    }
    const r = await bridgeRequest(this.info, "stop");
    const text = (...keys: string[]) => keys.map((k) => r[k]).find((v): v is string => typeof v === "string" && v !== "") ?? null;
    const watchUrl = text("shareUrl");
    return { published: { watchUrl, arec: text("contextUrl", "arecPath") ?? (watchUrl ? `${watchUrl}.arec` : null) } };
  }
}

export function makeRecorder(opts: { driver: Driver; local: boolean; scope: RecordScope; title: string; platform?: string }): Recorder {
  return (opts.platform ?? process.platform) === "linux"
    ? new LinuxRecorder(opts.driver, opts.scope)
    : new AppRecorder(opts.local, opts.scope, opts.title);
}
