/**
 * ffmpeg/ffprobe resolution for the visual profile.
 *
 * Mirrors ytdlp.ts in lookup order — prefer Clipy's own copy in ~/.clipy/bin,
 * then a system install on PATH — but does NOT auto-download. yt-dlp publishes
 * SHA2-256SUMS alongside its release binaries so downloads can be verified,
 * whereas ffmpeg ships no official binaries and third-party static builds (such
 * as johnvansickle.com) do not publish SHA-256 checksums or signatures for
 * versionless URLs. So when ffmpeg/ffprobe is missing we print the platform
 * install command instead of executing an unverified remote tarball.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STDERR_CAP = 16_384;

export type FfTool = "ffmpeg" | "ffprobe";

function clipyBinDir(): string {
  return join(homedir(), ".clipy", "bin");
}

function exeName(tool: FfTool): string {
  return process.platform === "win32" ? `${tool}.exe` : tool;
}

function managedPath(tool: FfTool): string {
  return join(clipyBinDir(), exeName(tool));
}

function onPath(tool: FfTool): string | null {
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of (process.env.PATH ?? "").split(sep)) {
    if (!dir) continue;
    const candidate = join(dir, exeName(tool));
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function installHint(): string {
  if (process.platform === "darwin") return "brew install ffmpeg";
  if (process.platform === "win32") return "winget install Gyan.FFmpeg";
  return "sudo apt install ffmpeg";
}

export class FfmpegMissingError extends Error {
  constructor(tool: FfTool) {
    super(
      `${tool} is needed to extract visual evidence for this video, and Clipy has no trustworthy automatic download for ${process.platform}/${process.arch}.\n` +
        `  Install it with: ${installHint()}\n` +
        `  Then re-run this command to add the frames. (Or pass --no-frames to stay transcript-only on purpose.)`,
    );
    this.name = "FfmpegMissingError";
  }
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Always an argument array — never a shell string. Paths here are
 *  user-controlled and must not be re-parsed by anything. `stdoutCap` is for
 *  the one caller whose answer IS the output (the scene scan); everything else
 *  keeps the small default. */
export function runFf(bin: string, args: string[], timeoutMs: number, stdoutCap = STDERR_CAP): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      if (stdoutBytes >= stdoutCap) return;
      const slice = d.length > stdoutCap - stdoutBytes ? d.subarray(0, stdoutCap - stdoutBytes) : d;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderrBytes >= STDERR_CAP) return;
      const slice = d.length > STDERR_CAP - stderrBytes ? d.subarray(0, STDERR_CAP - stderrBytes) : d;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      resolveRun({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

const cache = new Map<FfTool, string>();

export async function resolveFf(tool: FfTool, _notify: (msg: string) => void): Promise<string> {
  const hit = cache.get(tool);
  if (hit) return hit;

  const managed = managedPath(tool);
  if (existsSync(managed)) {
    cache.set(tool, managed);
    return managed;
  }
  const found = onPath(tool);
  if (found) {
    cache.set(tool, found);
    return found;
  }

  throw new FfmpegMissingError(tool);
}

let webpSupport: boolean | null = null;

/**
 * Homebrew's default ffmpeg ships without libwebp, so the still format has to
 * be probed rather than assumed. Probed once per process.
 */
export async function supportsWebp(bin: string): Promise<boolean> {
  if (webpSupport !== null) return webpSupport;
  try {
    const res = await runFf(bin, ["-hide_banner", "-encoders"], 30_000);
    webpSupport = res.code === 0 && /^\s*\S*V\S*\s+libwebp(_anim)?\s/m.test(res.stdout);
  } catch {
    webpSupport = false;
  }
  return webpSupport;
}

/** Test seam: lets the suite assert both still formats without a second ffmpeg. */
export function __setWebpSupportForTests(value: boolean | null): void {
  webpSupport = value;
}
