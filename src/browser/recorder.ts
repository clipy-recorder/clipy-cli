/**
 * Records one tab at a time with `Page.startScreencast` into a WebM file.
 *
 * Chrome sends a screencast frame when the page changes, not on a clock, so
 * every frame carries its own time. The frames go to ffmpeg while the run is
 * still going, inside a small Matroska stream (motion JPEG, millisecond
 * timestamps) that keeps those times exactly; a run that dies leaves a file
 * that plays up to the last frame. Nothing is captured while `pause`d (the
 * person signing in), and paused time does not exist on the video's clock.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import type { CdpConnection, CdpEvent } from "../cdpClient.js";

/** At most about 15 frames a second: a page that animates all the time is still readable. */
const MIN_FRAME_GAP_MS = 60;
/** A still page repeats its frame this often, so players and frame grabs can seek. */
const IDLE_REPEAT_MS = 1000;
const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1200;

// ---------------------------------------------------------------------------
// Matroska: just enough of it (EBML header, one MJPEG track, clusters)
// ---------------------------------------------------------------------------

function vint(size: number): Buffer {
  for (let length = 1; length <= 8; length++) {
    if (size < 2 ** (7 * length) - 1) {
      const out = Buffer.alloc(length);
      let rest = size;
      for (let i = length - 1; i >= 0; i--) {
        out[i] = rest % 256;
        rest = Math.floor(rest / 256);
      }
      out[0] |= 0x80 >> (length - 1);
      return out;
    }
  }
  throw new Error("element too large");
}

function element(id: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(id, "hex"), vint(body.length), body]);
}

function uint(id: string, value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do {
    bytes.unshift(rest % 256);
    rest = Math.floor(rest / 256);
  } while (rest > 0);
  return element(id, Buffer.from(bytes));
}

const text = (id: string, value: string) => element(id, Buffer.from(value, "utf8"));
const UNKNOWN_SIZE = Buffer.from("01ffffffffffffff", "hex");

export function mkvHeader(width: number, height: number): Buffer {
  return Buffer.concat([
    element("1a45dfa3", Buffer.concat([
      uint("4286", 1), uint("42f7", 1), uint("42f2", 4), uint("42f3", 8),
      text("4282", "matroska"), uint("4287", 4), uint("4285", 2),
    ])),
    Buffer.from("18538067", "hex"), UNKNOWN_SIZE,
    element("1549a966", Buffer.concat([uint("2ad7b1", 1_000_000), text("4d80", "clipy"), text("5741", "clipy")])),
    element("1654ae6b", element("ae", Buffer.concat([
      uint("d7", 1), uint("73c5", 1), uint("83", 1), text("86", "V_MJPEG"),
      element("e0", Buffer.concat([uint("b0", width), uint("ba", height)])),
    ]))),
  ]);
}

/** One frame in its own cluster, which carries the full millisecond time. */
export function mkvFrame(timeMs: number, jpeg: Buffer): Buffer {
  const block = Buffer.concat([Buffer.from([0x81, 0, 0, 0x80]), jpeg]);
  return element("1f43b675", Buffer.concat([uint("e7", timeMs), element("a3", block)]));
}

/** Width and height from a JPEG's frame header. */
export function jpegSize(jpeg: Buffer): { width: number; height: number } | null {
  let at = 2;
  while (at + 9 < jpeg.length && jpeg[at] === 0xff) {
    const marker = jpeg[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7) };
    }
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

export interface RecordingResult {
  path: string;
  durationMs: number;
  frames: number;
  sizeBytes: number;
}

export class ScreencastRecorder {
  private ffmpeg: ChildProcess | null = null;
  private stderr = "";
  private exited: Promise<number | null> | null = null;
  private sessionId: string | null = null;
  private lastJpeg: Buffer | null = null;
  private lastWrittenMs = -1;
  private pending: { atMs: number; jpeg: Buffer } | null = null;
  private frames = 0;
  /** Pictures Chrome has sent, whether they are in the video yet or not. */
  private arrived = 0;
  private readonly startedAt = Date.now();
  private pausedAt: number | null = null;
  private pausedTotal = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly off: () => void;
  private failed: string | null = null;
  private stopped = false;
  /** When the first page took the place of the empty tab, which is black in dark mode and shows nothing. */
  private pageSince: number | null = null;

  constructor(
    private readonly conn: CdpConnection,
    private readonly ffmpegPath: string,
    readonly outputPath: string,
  ) {
    this.off = conn.onEvent((event) => this.onEvent(event));
    this.timer = setInterval(() => this.tick(), 100);
    this.timer.unref?.();
  }

  /** Milliseconds on the video's clock. */
  clockMs(wall = Date.now()): number {
    return Math.max(0, (this.pausedAt ?? wall) - this.startedAt - this.pausedTotal);
  }

  /** Why there is no usable recording, once something broke. */
  get problem(): string | null {
    return this.failed;
  }

  /** The most recent picture of the page, for steps that cannot take their own. */
  latestFrame(): Buffer | null {
    return this.pausedAt === null ? this.lastJpeg : null;
  }

  /** Records this tab from now on; the previous one stops. */
  async follow(sessionId: string): Promise<void> {
    if (this.sessionId === sessionId || this.stopped) return;
    const previous = this.sessionId;
    this.sessionId = sessionId;
    if (previous) await this.conn.send("Page.stopScreencast", {}, previous, 5_000).catch(() => {});
    if (this.pausedAt === null) await this.startCast();
  }

  private async startCast(): Promise<void> {
    if (!this.sessionId) return;
    await this.conn.send(
      "Page.startScreencast",
      { format: "jpeg", quality: 80, maxWidth: MAX_WIDTH, maxHeight: MAX_HEIGHT, everyNthFrame: 1 },
      this.sessionId,
      10_000,
    );
  }

  /** Stops looking at the page. Used while a person signs in. */
  async pause(): Promise<void> {
    if (this.pausedAt !== null) return;
    this.flushPending();
    this.pausedAt = Date.now();
    if (this.sessionId) await this.conn.send("Page.stopScreencast", {}, this.sessionId, 5_000).catch(() => {});
  }

  async resume(): Promise<void> {
    if (this.pausedAt === null) return;
    this.pausedTotal += Date.now() - this.pausedAt;
    this.pausedAt = null;
    if (!this.stopped) await this.startCast().catch(() => {});
  }

  /**
   * Shows the page as it is now for `ms` in the video, without anyone waiting
   * that long: only the video's clock moves on. Used for the outline around
   * what is about to be clicked.
   */
  async hold(ms: number): Promise<void> {
    if (this.pausedAt !== null || this.stopped) return;
    const before = this.arrived;
    for (let waited = 0; this.arrived === before && waited < 120; waited += 10) await new Promise<void>((done) => setTimeout(done, 10));
    if (this.pausedAt !== null || this.stopped) return;
    this.flushPending();
    this.pausedTotal -= ms;
  }

  private onEvent(event: CdpEvent): void {
    if (event.method === "Page.frameNavigated" && event.sessionId === this.sessionId) {
      const { frame } = event.params as { frame: { url: string; parentId?: string } };
      if (!frame.parentId && frame.url !== "about:blank") this.pageSince ??= Date.now();
    }
    if (event.method !== "Page.screencastFrame") return;
    const params = event.params as { data: string; sessionId: number; metadata?: { timestamp?: number } };
    void this.conn.send("Page.screencastFrameAck", { sessionId: params.sessionId }, event.sessionId, 5_000).catch(() => {});
    // A frame that was already on its way when the tab changed or the pause began.
    if (event.sessionId !== this.sessionId || this.pausedAt !== null || this.stopped) return;
    const jpeg = Buffer.from(params.data, "base64");
    const wall = params.metadata?.timestamp ? params.metadata.timestamp * 1000 : Date.now();
    if (this.pageSince === null) return;
    // Chrome's own capture time, unless the clock says something impossible.
    const at = this.clockMs(Math.abs(wall - Date.now()) < 5_000 ? wall : Date.now());
    this.pending = { atMs: Math.round(at), jpeg };
    this.arrived++;
    if (at - this.lastWrittenMs >= MIN_FRAME_GAP_MS) this.flushPending();
  }

  private tick(): void {
    if (this.pausedAt !== null || this.stopped) return;
    const now = Math.round(this.clockMs());
    if (this.pending && now - this.lastWrittenMs >= MIN_FRAME_GAP_MS) this.flushPending();
    else if (this.lastJpeg && now - this.lastWrittenMs >= IDLE_REPEAT_MS) this.write(now, this.lastJpeg);
  }

  private flushPending(): void {
    if (!this.pending) return;
    const { atMs, jpeg } = this.pending;
    this.pending = null;
    this.write(atMs, jpeg);
  }

  private write(atMs: number, jpeg: Buffer): void {
    if (this.failed) return;
    if (!this.ffmpeg && !this.launch(jpeg)) return;
    // The first picture stands for the time it took to arrive.
    const time = this.frames === 0 ? 0 : Math.max(this.lastWrittenMs + 1, atMs);
    this.lastJpeg = jpeg;
    this.lastWrittenMs = time;
    this.frames++;
    this.ffmpeg?.stdin?.write(mkvFrame(time, jpeg));
  }

  private launch(first: Buffer): boolean {
    const size = jpegSize(first);
    if (!size) {
      this.failed = "Chrome sent a picture that could not be read";
      return false;
    }
    const width = Math.max(2, Math.floor(size.width / 2) * 2);
    const height = Math.max(2, Math.floor(size.height / 2) * 2);
    const child = spawn(this.ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "matroska", "-i", "pipe:0",
      // Tabs can differ in size; the video keeps the first tab's.
      "-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1,format=yuv420p`,
      "-an", "-enc_time_base", "1:1000",
      "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "4", "-threads", "2",
      "-b:v", "3M", "-crf", "12", "-g", "150", "-auto-alt-ref", "0",
      "-f", "webm", this.outputPath,
    ], { stdio: ["pipe", "ignore", "pipe"] });
    this.ffmpeg = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-2000);
    });
    child.stdin?.on("error", () => {}); // reported through the exit code
    this.exited = new Promise((resolve) => {
      child.once("error", (error) => {
        this.failed = `ffmpeg could not start: ${error.message}`;
        resolve(null);
      });
      child.once("close", (code) => {
        if (code !== 0 || !this.stopped) this.failed ??= `ffmpeg stopped early${this.stderr ? `: ${this.stderr.trim().split("\n").pop()}` : ""}`;
        resolve(code);
      });
    });
    child.stdin?.write(mkvHeader(width, height));
    return true;
  }

  /** Ends the video and waits for the file. Null when nothing usable was recorded. */
  async stop(): Promise<RecordingResult | null> {
    if (this.stopped) return null;
    const end = Math.round(this.clockMs());
    this.flushPending();
    if (this.lastJpeg) this.write(Math.max(end, this.lastWrittenMs + 1), this.lastJpeg);
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.off();
    if (this.sessionId) await this.conn.send("Page.stopScreencast", {}, this.sessionId, 3_000).catch(() => {});
    if (!this.ffmpeg || !this.exited) {
      this.failed ??= "Chrome sent no pictures of the page";
      return null;
    }
    this.ffmpeg.stdin?.end();
    const child = this.ffmpeg;
    const kill = setTimeout(() => child.kill("SIGKILL"), 60_000);
    await this.exited;
    clearTimeout(kill);
    if (this.failed || !existsSync(this.outputPath) || statSync(this.outputPath).size === 0) {
      this.failed ??= "the video file is empty";
      return null;
    }
    return { path: this.outputPath, durationMs: this.lastWrittenMs, frames: this.frames, sizeBytes: statSync(this.outputPath).size };
  }
}
