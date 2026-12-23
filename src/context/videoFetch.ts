/**
 * Gets a local video file to extract frames from, for as short a time as
 * possible.
 *
 * Downloaded media is a liability: it is large, it is someone else's content,
 * and the user did not ask for a copy of it on their disk. So every download
 * here is bounded (resolution, bytes, duration), goes to a temp directory, and
 * is deleted on every exit path — success, throw, or Ctrl-C.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BASELINE_DOWNLOAD_ARGS,
  DEFAULT_FORMAT,
  MAX_ATTEMPTS,
  PROGRESSIVE_FALLBACK,
  RETRY_BACKOFF_MS,
  TOKEN_FREE_CLIENT_ARGS,
  classifyFailure,
  isRetriable,
  retryNotice,
  sleep,
} from "./retry.js";
import { cookieArgs } from "./ytdlp.js";

/** A 720p video-only rendition of a long talk still runs to hundreds of MB;
 *  past this we are no longer "borrowing" the file. */
const MAX_BYTES = 1_500_000_000;
/** Past four hours the download dominates the import and the frame set is too
 *  sparse to be worth it. */
export const MAX_DURATION_MS = 4 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 20 * 60 * 1000;
const SIZE_POLL_MS = 2_000;

/** Every temp dir currently holding borrowed media, so a signal can wipe them
 *  all even if we die between mkdtemp and the finally block. */
const live = new Set<string>();
let handlersInstalled = false;

function purge(): void {
  for (const dir of live) rmSync(dir, { recursive: true, force: true });
  live.clear();
}

function installSignalHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      purge();
      // Re-raise with the default disposition so the exit code stays honest.
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
  process.on("exit", purge);
}

export interface BorrowedVideo {
  path: string;
  /** Cleanup is idempotent; a local source resolves to a no-op. */
  release: () => void;
}

/**
 * A copy the import keeps: the same picture, with its sound, in a file an
 * ordinary player opens. H.264 and AAC in MP4 when the site has them, because
 * that plays everywhere; yt-dlp joins the two tracks with ffmpeg.
 */
export interface KeepPlan {
  ffmpegBin: string;
}

const KEEP_FORMAT = "bv*[height<=720]+ba/b[height<=720]";
const KEEP_LOOM_FORMAT = "bv*[height<=720]+ba/b[height<=720]/bv*+ba/b";

function keepArgs(keep: KeepPlan): string[] {
  return ["--ffmpeg-location", keep.ffmpegBin, "--merge-output-format", "mp4", "-S", "vcodec:h264,acodec:aac"];
}

export class VideoUnavailableError extends Error {
  /** The site answered and the answer was no: asking again changes nothing. */
  fatal = false;
  constructor(message: string) {
    super(message);
    this.name = "VideoUnavailableError";
  }
}

/** Local imports already have the file — copying it would double the disk cost
 *  for no benefit. */
export function borrowLocalVideo(path: string): BorrowedVideo {
  return { path, release: () => {} };
}

function dirBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir)) {
    try {
      total += statSync(join(dir, entry)).size;
    } catch {
      // The file can vanish under us as yt-dlp renames its parts.
    }
  }
  return total;
}

type AttemptResult =
  | { ok: true }
  /** yt-dlp's own failure — classifiable, possibly worth another go. */
  | { ok: false; stderr: string }
  /** Our own bound was hit. Never retried: the next attempt hits the same wall. */
  | { ok: false; abort: string };

/** Leftovers from a failed attempt would be mistaken for a finished download. */
function clearDir(dir: string): void {
  for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
}

interface AttemptPlan {
  format: string;
  extraArgs: string[];
}

function attemptDownload(
  dir: string,
  input: { ytDlpBin: string; url: string },
  plan: AttemptPlan,
): Promise<AttemptResult> {
  return new Promise<AttemptResult>((resolveRun, reject) => {
    const child = spawn(
      input.ytDlpBin,
      [
        "--ignore-config",
        "--no-playlist",
        ...cookieArgs(),
        "--no-part",
        "--no-progress",
        ...BASELINE_DOWNLOAD_ARGS,
        ...plan.extraArgs,
        "--max-filesize",
        `${Math.floor(MAX_BYTES / 1_000_000)}M`,
        "-f",
        plan.format,
        "-o",
        join(dir, "source.%(ext)s"),
        input.url,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";
    let aborted: string | null = null;
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 16_384) stderr += d.toString("utf8");
    });

    // --max-filesize only knows sizes the server declared up front, so watch
    // the bytes actually landing too.
    const poll = setInterval(() => {
      try {
        if (dirBytes(dir) > MAX_BYTES) {
          aborted = `the download passed the ${Math.round(MAX_BYTES / 1_000_000_000)}GB ceiling`;
          child.kill("SIGKILL");
        }
      } catch {
        // Directory already gone; the close handler will sort it out.
      }
    }, SIZE_POLL_MS);

    const timer = setTimeout(() => {
      aborted = "the download timed out";
      child.kill("SIGKILL");
    }, DOWNLOAD_TIMEOUT_MS);

    const done = (): void => {
      clearInterval(poll);
      clearTimeout(timer);
    };

    child.on("error", (e) => {
      done();
      reject(e);
    });
    child.on("close", (code) => {
      done();
      if (aborted) {
        resolveRun({ ok: false, abort: aborted });
        return;
      }
      if (code !== 0) {
        resolveRun({ ok: false, stderr: stderr.trim() || `exit ${code}` });
        return;
      }
      resolveRun({ ok: true });
    });
  });
}

interface Escalation {
  plan: AttemptPlan;
  notice: string;
  success: string;
}

/**
 * YouTube's ladder. Every rung is YouTube-specific — `player_client` is that
 * extractor's argument and format 18 is one of its itags — so no other provider
 * may borrow it: on a non-YouTube URL these turn a retriable failure into
 * "Requested format is not available", which classifies as fatal.
 *
 * The reasoning behind each rung is in docs/research/2026-07-29-ytdlp-403-fallbacks.md §3.
 */
const YOUTUBE_ESCALATIONS: Escalation[] = [
  {
    plan: { format: DEFAULT_FORMAT, extraArgs: TOKEN_FREE_CLIENT_ARGS },
    notice: "Still blocked — trying YouTube's token-free player clients (tv, android_vr, web_embedded)…",
    success: "A different player client worked — continuing with frame extraction.",
  },
  {
    plan: PROGRESSIVE_FALLBACK,
    notice: "Still blocked — falling back to a pre-muxed progressive format (lower resolution, but it downloads in one piece)…",
    success: "The progressive format worked — continuing with frame extraction.",
  },
];

/**
 * Loom serves a small ladder of HLS renditions and no itags, so there is
 * nothing to escalate to — yt-dlp's own retries plus our three attempts are the
 * whole strategy. The format spec ends in an unconstrained pair because a Loom
 * recorded straight to 1080p may publish no rendition at or under 720p, and "no
 * frames because the only copy was too tall" is a worse answer than one larger
 * download that the byte and duration ceilings still bound.
 */
const LOOM_FORMAT = "bv*[height<=720]/b[height<=720]/bv*/b";

/**
 * Three attempts on yt-dlp's own defaults, then whatever escalations the
 * provider has.
 *
 * The 403 this exists for is not a verdict about the video — the identical
 * command succeeds a minute later, because the media URL YouTube signed has
 * expired and only a fresh extraction mints a new one. Re-running the binary IS
 * the re-extraction, which is why the outer loop earns its keep even though
 * BASELINE_DOWNLOAD_ARGS already makes yt-dlp retry internally.
 */
async function downloadWithRetries(
  dir: string,
  input: { ytDlpBin: string; url: string; notify: (msg: string) => void },
  base: AttemptPlan,
  escalations: Escalation[],
): Promise<void> {
  let last = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) clearDir(dir);
    const result = await attemptDownload(dir, input, base);
    if (result.ok) return;
    if ("abort" in result) throw new VideoUnavailableError(`${result.abort}, so frames were skipped.`);

    last = result.stderr;
    const kind = classifyFailure(last);
    if (!isRetriable(kind)) {
      const error = new VideoUnavailableError(`yt-dlp could not download the video for frame extraction: ${lastLine(last)}`);
      error.fatal = true;
      throw error;
    }
    if (attempt === MAX_ATTEMPTS) break;

    input.notify(retryNotice(last, kind, attempt + 1, MAX_ATTEMPTS));
    await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? 5_000);
  }

  for (const step of escalations) {
    input.notify(step.notice);
    clearDir(dir);
    const result = await attemptDownload(dir, input, step.plan);
    if (result.ok) {
      input.notify(step.success);
      return;
    }
    if ("abort" in result) throw new VideoUnavailableError(`${result.abort}, so frames were skipped.`);
    last = result.stderr;
    // A fatal answer from a different client is the video's real answer.
    if (!isRetriable(classifyFailure(last))) break;
  }

  throw new VideoUnavailableError(
    `yt-dlp could not download the video for frame extraction: ${lastLine(last)}`,
  );
}

function lastLine(stderr: string): string {
  return stderr.split("\n").filter(Boolean).pop() ?? "unknown error";
}

/**
 * Downloads a bounded rendition of a YouTube video into a temp directory.
 * Throws VideoUnavailableError when the source is out of bounds — callers treat
 * that as "stay transcript-only", not as a failed import.
 */
export function borrowYoutubeVideo(input: {
  ytDlpBin: string;
  url: string;
  durationMs: number;
  notify: (msg: string) => void;
  /** Set when the import keeps the copy: it is then downloaded with its sound. */
  keep?: KeepPlan;
}): Promise<BorrowedVideo> {
  const classic = { base: { format: DEFAULT_FORMAT, extraArgs: [] as string[] }, escalations: YOUTUBE_ESCALATIONS };
  if (!input.keep) return borrowRemoteVideo(input, classic.base, classic.escalations);
  const extra = keepArgs(input.keep);
  return borrowRemoteVideo(
    input,
    { format: KEEP_FORMAT, extraArgs: extra },
    YOUTUBE_ESCALATIONS.map((step) => ({
      ...step,
      plan: {
        format: step.plan.format === DEFAULT_FORMAT ? KEEP_FORMAT : step.plan.format,
        extraArgs: [...step.plan.extraArgs, ...extra],
      },
    })),
    classic,
  );
}

/** The same borrow, against Loom's renditions and without YouTube's ladder. */
export function borrowLoomVideo(input: {
  ytDlpBin: string;
  url: string;
  durationMs: number;
  notify: (msg: string) => void;
  keep?: KeepPlan;
}): Promise<BorrowedVideo> {
  const classic = { base: { format: LOOM_FORMAT, extraArgs: [] as string[] }, escalations: [] as Escalation[] };
  if (!input.keep) return borrowRemoteVideo(input, classic.base, classic.escalations);
  return borrowRemoteVideo(input, { format: KEEP_LOOM_FORMAT, extraArgs: keepArgs(input.keep) }, [], classic);
}

async function borrowRemoteVideo(
  input: { ytDlpBin: string; url: string; durationMs: number; notify: (msg: string) => void; keep?: KeepPlan },
  base: AttemptPlan,
  escalations: Escalation[],
  /** The picture-only plan, tried when the plan with sound is refused outright. */
  pictureOnly?: { base: AttemptPlan; escalations: Escalation[] },
): Promise<BorrowedVideo> {
  if (input.durationMs > MAX_DURATION_MS) {
    throw new VideoUnavailableError(
      `the video is ${Math.round(input.durationMs / 3_600_000)}h long — over the ${MAX_DURATION_MS / 3_600_000}h ceiling for frame extraction, so no video was downloaded.`,
    );
  }

  installSignalHandlers();
  const dir = mkdtempSync(join(tmpdir(), "clipy-frames-"));
  live.add(dir);

  const release = (): void => {
    rmSync(dir, { recursive: true, force: true });
    live.delete(dir);
  };

  try {
    input.notify(
      input.keep
        ? "Downloading a copy of the video (720p at most, with its sound). It stays in the import's folder so you can watch it…"
        : "Downloading a low-resolution (≤720p) copy of the video for frame extraction — it is deleted the moment the frames are cut…",
    );
    try {
      await downloadWithRetries(dir, input, base, escalations);
    } catch (e) {
      // A refusal of the plan with sound (no such format, no way to join the
      // tracks) says nothing about the picture, and the frames need only that.
      if (!pictureOnly || !(e instanceof VideoUnavailableError) || !e.fatal) throw e;
      input.notify("note: the copy with sound was refused; downloading the picture alone so the frames can still be cut.");
      clearDir(dir);
      await downloadWithRetries(dir, input, pictureOnly.base, pictureOnly.escalations);
    }

    // When yt-dlp could not join the tracks it leaves both on disk; the
    // picture is the larger one, and the only one frames can be cut from.
    const file = readdirSync(dir)
      .filter((f) => f.startsWith("source.") && statSync(join(dir, f)).size > 0)
      .sort((a, b) => statSync(join(dir, b)).size - statSync(join(dir, a)).size)[0];
    if (!file) {
      throw new VideoUnavailableError("the download produced no usable video file, so frames were skipped.");
    }

    return { path: join(dir, file), release };
  } catch (e) {
    release();
    throw e;
  }
}
