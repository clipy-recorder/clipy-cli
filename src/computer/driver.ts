/**
 * The cua-driver behind Clipy computer use: which release, where it lives, how
 * it is checked, and the environment it is started with.
 *
 * Clipy downloads one pinned release archive from GitHub, checks its SHA-256
 * before unpacking anything, and keeps it in its own folder. It never runs the
 * driver's installer, updater, `connect` or `skills`, and never touches a
 * cua-driver the person installed themselves.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { clipyConfigDir } from "../act/run.js";

export const DRIVER_VERSION = "0.84.1";
const RELEASE = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${DRIVER_VERSION}`;

export interface DriverAsset {
  file: string;
  sha256: string;
  /** Rounded, for the question the person is asked. */
  megabytes: number;
}

/** The `-cli` archives: the driver without its perception models. */
export const DRIVER_ASSETS: Readonly<Record<string, DriverAsset>> = {
  "darwin-arm64": {
    file: `cua-driver-rs-${DRIVER_VERSION}-darwin-arm64-cli.tar.gz`,
    sha256: "2f5b54610ee9d72e81e377697edba34b207c2c7d22b84fbf6c9efbe4cbec4748",
    megabytes: 14,
  },
  "darwin-x64": {
    file: `cua-driver-rs-${DRIVER_VERSION}-darwin-x86_64-cli.tar.gz`,
    sha256: "f0bebd12f6fc74041ef4fa3cb3d4831a54fcf275e56caa5b63971f726a95d60c",
    megabytes: 15,
  },
  "linux-x64": {
    file: `cua-driver-rs-${DRIVER_VERSION}-linux-x86_64-cli.tar.gz`,
    sha256: "bbf2727b15ca95eb37f37786846131b0d09938eb154af7414913735228f8c3da",
    megabytes: 18,
  },
  "linux-arm64": {
    file: `cua-driver-rs-${DRIVER_VERSION}-linux-arm64-cli.tar.gz`,
    sha256: "b7ced7288514e351677306f69f4d261762056e3980b40a90fc1e1d716a8b184d",
    megabytes: 18,
  },
  "win32-x64": {
    file: `cua-driver-rs-${DRIVER_VERSION}-windows-x86_64-cli.zip`,
    sha256: "31780f43beae61b25a8f20d0af99fb7e19c0fcfd016c5ff9d08211d3a161f4a7",
    megabytes: 23,
  },
  "win32-arm64": {
    file: `cua-driver-rs-${DRIVER_VERSION}-windows-arm64-cli.zip`,
    sha256: "531d42cdb8c15f530598540f5782c7b2c96e12b9173772270a2d4e9f3a131587",
    megabytes: 23,
  },
};

export function driverAsset(platform: string = process.platform, arch: string = process.arch): DriverAsset | null {
  return DRIVER_ASSETS[`${platform}-${arch}`] ?? null;
}

export function computerDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(clipyConfigDir(env), "computer");
}
export function driverDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(computerDir(env), "driver", DRIVER_VERSION);
}
/** The driver's own home: its state stays inside Clipy's folder. */
export function driverHome(env: NodeJS.ProcessEnv = process.env): string {
  return join(computerDir(env), "home");
}

/** The program inside an unpacked archive. */
export function driverBinaryIn(dir: string, platform: string = process.platform): string {
  if (platform === "darwin") return join(dir, "CuaDriver.app", "Contents", "MacOS", "cua-driver");
  return join(dir, platform === "win32" ? "cua-driver.exe" : "cua-driver");
}

export interface LocatedDriver {
  path: string;
  source: "override" | "installed";
}

/** The driver to run, or null when setup has not happened. */
export function locateDriver(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): LocatedDriver | null {
  const override = env.CLIPY_CUA_DRIVER?.trim();
  if (override) {
    const path = resolve(override);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new Error(`CLIPY_CUA_DRIVER points to ${path}, which is not a file.`);
    }
    return { path, source: "override" };
  }
  const path = driverBinaryIn(driverDir(env), platform);
  return existsSync(path) ? { path, source: "installed" } : null;
}

// ---------------------------------------------------------------------------
// Unpacking. Two small readers instead of a dependency: the archives are
// pinned by hash, and anything outside their plain shape is refused.
// ---------------------------------------------------------------------------

export interface ArchiveEntry {
  path: string;
  data: Buffer;
  mode: number;
}

function safeEntryPath(raw: string): string {
  const path = raw.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
  if (isAbsolute(path) || /^[a-z]:/iu.test(path) || path.split("/").includes("..") || path.includes("\0")) {
    throw new Error(`the archive holds an unsafe path: ${JSON.stringify(raw)}`);
  }
  return path;
}

function parsePaxPath(data: Buffer): string | null {
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const lenStr = data.subarray(offset, space).toString("ascii");
    if (!/^\d+$/.test(lenStr)) break;
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(recLen) || recLen <= space - offset + 1 || offset + recLen > data.length) break;
    const rec = data.subarray(space + 1, offset + recLen).toString("utf8");
    offset += recLen;
    if (rec.startsWith("path=") && rec.endsWith("\n")) {
      return rec.slice("path=".length, -1);
    }
  }
  return null;
}

export function readTarGz(archive: Buffer): ArchiveEntry[] {
  const tar = gunzipSync(archive, { maxOutputLength: 512 * 1024 * 1024 });
  const entries: ArchiveEntry[] = [];
  const text = (b: Buffer) => b.toString("utf8").replace(/\0[\s\S]*$/u, "");
  let longName: string | null = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const head = tar.subarray(at, at + 512);
    if (head.every((b) => b === 0)) break;
    const size = parseInt(text(head.subarray(124, 136)).trim() || "0", 8);
    const mode = parseInt(text(head.subarray(100, 108)).trim() || "0", 8);
    const type = String.fromCharCode(head[156] || 48);
    const prefix = head.subarray(257, 262).toString("latin1") === "ustar" ? text(head.subarray(345, 500)) : "";
    if (!Number.isFinite(size) || size < 0 || at + 512 + size > tar.length) throw new Error("the archive is damaged");
    if (!Number.isFinite(mode) || mode < 0) throw new Error("the archive is damaged");
    const data = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      longName = parsePaxPath(data) ?? longName;
      continue;
    }
    if (type === "L") {
      longName = text(data);
      continue;
    }
    if (type === "g") continue;
    const path = safeEntryPath(longName ?? (prefix ? `${prefix}/` : "") + text(head.subarray(0, 100)));
    longName = null;
    if (type === "5") continue;
    if (type !== "0") throw new Error(`the archive holds a link or device: ${path}`);
    if (path) entries.push({ path, data, mode });
  }
  return entries;
}

export function readZip(archive: Buffer): ArchiveEntry[] {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error("the archive is damaged");
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const entries: ArchiveEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (archive.readUInt32LE(at) !== 0x02014b50) throw new Error("the archive is damaged");
    const method = archive.readUInt16LE(at + 10);
    const packed = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const unixMode = archive.readUInt32LE(at + 38) >>> 16;
    const raw = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    const path = safeEntryPath(raw);
    if (/[\\/]$/u.test(raw)) continue;
    if ((unixMode & 0o170000) === 0o120000) throw new Error(`the archive holds a link: ${path}`);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const body = archive.subarray(start, start + packed);
    if (method !== 0 && method !== 8) throw new Error(`the archive uses an unknown compression for ${path}`);
    const data = method === 8 ? inflateRawSync(body, { maxOutputLength: 512 * 1024 * 1024 }) : body;
    if (data.length !== size) throw new Error("the archive is damaged");
    entries.push({ path, data, mode: unixMode & 0o777 });
  }
  return entries;
}

/** Writes the entries, dropping the one folder some archives wrap them in. */
export function unpackDriver(archive: Buffer, file: string, dest: string): void {
  const entries = file.endsWith(".zip") ? readZip(archive) : readTarGz(archive);
  if (entries.length === 0) throw new Error("the archive is empty");
  const top = new Set(entries.map((e) => e.path.split("/")[0]));
  const strip = top.size === 1 && entries.every((e) => e.path.includes("/")) ? `${[...top][0]}/` : "";
  for (const entry of entries) {
    const path = join(dest, entry.path.slice(strip.length));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entry.data);
    chmodSync(path, entry.mode & 0o111 ? 0o755 : 0o644);
  }
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

export interface InstallOptions {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  /** Read the archive from here instead of GitHub (tests, offline installs). The hash is checked the same way. */
  archive?: string;
  fetch?: typeof fetch;
  onProgress?: (fraction: number) => void;
}

async function download(url: string, get: typeof fetch, onProgress?: (fraction: number) => void): Promise<Buffer> {
  const res = await get(url, { redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`GitHub answered ${res.status} for ${basename(url)}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const chunks: Buffer[] = [];
  let seen = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    seen += value.length;
    if (seen > 256 * 1024 * 1024) throw new Error("the download is far larger than the driver");
    if (total > 0) onProgress?.(seen / total);
  }
  return Buffer.concat(chunks);
}

/** Downloads, checks and unpacks the pinned driver. Returns the program's path. */
export async function installDriver(opts: InstallOptions = {}): Promise<string> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const asset = driverAsset(platform, opts.arch ?? process.arch);
  if (!asset) {
    throw new Error(`Clipy computer use does not run on ${platform} ${opts.arch ?? process.arch} yet.`);
  }
  const dest = driverDir(env);
  const existing = driverBinaryIn(dest, platform);
  if (existsSync(existing)) return existing;

  const archive = opts.archive
    ? readFileSync(opts.archive)
    : await download(`${RELEASE}/${asset.file}`, opts.fetch ?? fetch, opts.onProgress);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  if (sha256 !== asset.sha256) {
    throw new Error(
      `The download does not match the checksum Clipy expects, so it was thrown away. Expected ${asset.sha256}, got ${sha256}.`,
    );
  }
  const parent = dirname(dest);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(parent, ".unpack-"));
  try {
    unpackDriver(archive, asset.file, temp);
    if (!existsSync(driverBinaryIn(temp, platform))) throw new Error("the archive does not hold the driver");
    for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      if (!existsSync(join(temp, notice))) throw new Error(`the archive is missing its ${notice}`);
    }
    try {
      renameSync(temp, dest);
    } catch (e) {
      // Another Clipy process finished first.
      if (!existsSync(existing)) throw e;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return existing;
}

/** Removes every downloaded driver and its private state. Runs stay. */
export function removeDriver(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed: string[] = [];
  for (const dir of [join(computerDir(env), "driver"), driverHome(env)]) {
    if (!existsSync(dir)) continue;
    rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

export function installedVersions(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    return readdirSync(join(computerDir(env), "driver")).filter((n) => !n.startsWith("."));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// The environment
// ---------------------------------------------------------------------------

/** Names whose value is likely a secret. Apps the driver opens inherit its environment. */
const SECRET_NAME = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|DSN)$|^CLIPY_|^SENTRY_/iu;

/**
 * The driver's environment: the person's own, minus every CUA_* setting (one
 * of them turns its approvals off, another opens a port) and anything that
 * looks like a secret, plus telemetry, update checks and script running off.
 */
export function driverEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || /^CUA/iu.test(name) || SECRET_NAME.test(name)) continue;
    out[name] = value;
  }
  const home = driverHome(env);
  return {
    ...out,
    CUA_HOME: home,
    CUA_DRIVER_RS_HOME: home,
    CUA_DRIVER_TELEMETRY_HOME: home,
    // Every spelling the driver and its libraries read.
    DO_NOT_TRACK: "1",
    CUA_TELEMETRY: "0",
    CUA_TELEMETRY_ENABLED: "false",
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    CUA_DRIVER_RS_UPDATE_CHECK: "false",
    // Its own limits on top of Clipy's gate.
    CUA_DRIVER_PERMISSION_MODE: "standard",
    CUA_DRIVER_DISABLE_RUN_SCRIPT: "1",
    CUA_DRIVER_DISABLE_UNRESTRICTED: "1",
  };
}

export interface DriverLaunch {
  /** The stdio MCP process. */
  command: string;
  args: string[];
  /** macOS: the driver app that has to run first, and the socket it answers on. */
  daemon: { args: string[]; socket: string } | null;
}

/**
 * How to start the driver.
 *
 * Linux and Windows: the MCP process does the work itself and goes away with
 * us.
 *
 * macOS ties Accessibility and Screen Recording to an app identity, and gives
 * a program started from a terminal or an agent the identity of that terminal
 * or agent. So Clipy starts the signed CuaDriver app's own `serve`, which
 * makes itself the responsible process: the two switches the person turns on
 * say "Cua Driver", keep working whichever agent is used, and never hand the
 * whole terminal control of the Mac. `mcp --socket` then only passes messages
 * to it. Plain `cua-driver mcp` is not used: it looks for
 * /Applications/CuaDriver.app and would start a copy Clipy did not check.
 */
export function driverLaunch(path: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): DriverLaunch {
  if (platform !== "darwin") return { command: path, args: ["mcp", "--legacy-mcp"], daemon: null };
  // Unix socket paths are limited to 104 bytes on macOS, so not under the
  // driver's home, which can sit deep.
  const tag = createHash("sha256").update(driverHome(env)).digest("hex").slice(0, 12);
  const socket = join("/tmp", `clipy-cua-${process.getuid?.() ?? 0}-${tag}`, "driver.sock");
  return { command: path, args: ["mcp", "--socket", socket], daemon: { args: ["serve", "--socket", socket], socket } };
}
