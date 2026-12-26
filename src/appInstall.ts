/**
 * Installs the released Clipy desktop app for `clipy setup`.
 *
 * What is installed is the same signed release the app's own updater installs:
 * the version and its signature come from Clipy's release endpoint, and the
 * download is checked against the updater key pinned below before anything is
 * unpacked or run. On a Mac the app must also carry Clipy's Apple team id.
 *
 * Nothing here answers a system prompt for the person: macOS screen, microphone
 * and accessibility permissions are theirs to click, in the app's own setup.
 *
 * Platform, home, network and subprocesses come from AppEnv, so every path is
 * tested against temporary folders (scripts/app-install.test.mjs).
 */

import { createHash, createPublicKey, verify } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { release as osRelease, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { CommandResult } from "./setupTypes.js";

export const APP_BUNDLE_ID = "online.clipy.desktop";
export const APP_TEAM_ID = "Q9W6QS6H7Y";
export const APP_DOWNLOAD_PAGE = "https://clipy.online/download";

/** The updater key in desktop/src-tauri/tauri.conf.json; the test compares the two. */
export const APP_UPDATE_KEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDI5QjlGQUUxRDZFNUQ1MUUKUldRZTFlWFc0ZnE1S1FTYTdFcUJla1VaN1pmRmUrNVU3dWp6NGl4TDJYU3JhTkFSMUFjczVLWUcK";

/** macOS 13, the oldest the released app runs on, is Darwin 22. */
const MIN_DARWIN_MAJOR = 22;
const MAX_APP_BYTES = 600 * 1024 * 1024;

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
}

export interface AppEnv {
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  env: NodeJS.ProcessEnv;
  /** Runs a program without a shell and returns what it printed. */
  run: (command: string, args: readonly string[], options?: RunOptions) => Promise<CommandResult>;
  /** Starts a program and leaves it running. */
  launch: (command: string, args: readonly string[], options?: RunOptions) => void;
  fetch: typeof fetch;
  apiUrl: string;
  userAgent: string;
  progress?: (doneBytes: number, totalBytes: number) => void;
  /** Tests only. */
  updateKey?: string;
  osRelease?: string;
  systemApplications?: string;
}

export interface AppRelease {
  platform: string;
  version: string;
  url: string;
  signature: string;
}

export interface InstalledApp {
  version: string;
  /** The .app on a Mac, the .exe on Windows, the .AppImage on Linux. */
  path: string;
}

export class AppInstallError extends Error {
  constructor(message: string, readonly fix?: string) {
    super(message);
    this.name = "AppInstallError";
  }
}

// ---------------------------------------------------------------------------
// Which build
// ---------------------------------------------------------------------------

/** The release this computer takes, or why there is none. */
export function appPlatform(env: AppEnv): { platform: string } | { reason: string } {
  switch (env.platform) {
    case "darwin": {
      const major = Number.parseInt(env.osRelease ?? osRelease(), 10);
      if (major < MIN_DARWIN_MAJOR) return { reason: "the Clipy app needs macOS 13 or newer" };
      return { platform: env.arch === "arm64" ? "darwin-aarch64" : "darwin-x86_64" };
    }
    case "win32":
      // Windows on Arm runs the x64 app.
      return { platform: "windows-x86_64" };
    case "linux":
      if (env.arch !== "x64") return { reason: "the Clipy app for Linux is x86_64 only; the CLI works here" };
      if (!env.env.DISPLAY && !env.env.WAYLAND_DISPLAY) return { reason: "this computer has no desktop session; the CLI works here" };
      return { platform: "linux-x86_64-appimage" };
    default:
      return { reason: `there is no Clipy app for ${env.platform}` };
  }
}

export async function fetchAppRelease(env: AppEnv, platform: string): Promise<AppRelease> {
  const url = `${env.apiUrl}/api/releases/latest?channel=stable&platform=${platform}&format=tauri-manifest`;
  let body: { version?: unknown; platforms?: Record<string, { url?: unknown; signature?: unknown } | undefined> };
  try {
    const res = await env.fetch(url, {
      headers: { Accept: "application/json", "User-Agent": env.userAgent },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    body = (await res.json()) as typeof body;
  } catch (error) {
    throw new AppInstallError(`could not ask Clipy for the current app version (${(error as Error).message})`, `Download it from ${APP_DOWNLOAD_PAGE}`);
  }
  const entry = body.platforms?.[platform];
  if (typeof body.version !== "string" || typeof entry?.url !== "string" || typeof entry.signature !== "string" || !entry.signature) {
    throw new AppInstallError("Clipy's release list has no signed app for this computer", `Download it from ${APP_DOWNLOAD_PAGE}`);
  }
  return { platform, version: body.version, url: entry.url, signature: entry.signature };
}

/** Download size for the plan, or null when the server does not say. */
export async function appDownloadSize(env: AppEnv, release: AppRelease): Promise<number | null> {
  try {
    const res = await env.fetch(release.url, { method: "HEAD", headers: { "User-Agent": env.userAgent }, signal: AbortSignal.timeout(8_000) });
    const size = Number(res.headers.get("content-length"));
    return res.ok && size > 0 ? size : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Checking the download
// ---------------------------------------------------------------------------

/** DER prefix of a raw 32-byte Ed25519 public key. */
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

function payloadLines(encoded: string): string[] {
  return Buffer.from(encoded, "base64").toString("utf8").split(/\r?\n/).filter(Boolean);
}

/**
 * Checks a minisign signature the way Tauri writes it (base64 of the whole
 * .sig file) against the BLAKE2b-512 digest of the download.
 */
export function verifyUpdateSignature(digest: Buffer, signature: string, key: string = APP_UPDATE_KEY): boolean {
  try {
    const publicKey = Buffer.from(payloadLines(key)[1] ?? "", "base64");
    const lines = payloadLines(signature);
    const signed = Buffer.from(lines[1] ?? "", "base64");
    const comment = lines[2]?.replace(/^trusted comment: /, "");
    const commentSignature = Buffer.from(lines[3] ?? "", "base64");
    if (publicKey.length !== 42 || signed.length !== 74 || commentSignature.length !== 64 || comment === undefined) return false;
    // "ED" is the prehashed form, the only one Tauri produces.
    if (signed.toString("latin1", 0, 2) !== "ED") return false;
    if (!signed.subarray(2, 10).equals(publicKey.subarray(2, 10))) return false;
    const keyObject = createPublicKey({ key: Buffer.concat([ED25519_SPKI, publicKey.subarray(10)]), format: "der", type: "spki" });
    const raw = signed.subarray(10);
    return verify(null, digest, keyObject, raw) && verify(null, Buffer.concat([raw, Buffer.from(comment, "utf8")]), keyObject, commentSignature);
  } catch {
    return false;
  }
}

async function downloadApp(env: AppEnv, release: AppRelease, file: string): Promise<void> {
  if (!release.url.startsWith("https://") && !env.updateKey) throw new AppInstallError("Clipy's release list gave an address that is not https");
  const hash = createHash("blake2b512");
  try {
    const res = await env.fetch(release.url, { headers: { "User-Agent": env.userAgent }, signal: AbortSignal.timeout(20 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length")) || 0;
    let done = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        done += chunk.length;
        if (done > MAX_APP_BYTES) return next(new Error("the download is larger than any Clipy app"));
        hash.update(chunk);
        env.progress?.(done, total);
        next(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), meter, createWriteStream(file, { mode: 0o600, flags: "wx" }));
  } catch (error) {
    throw new AppInstallError(`the app did not download (${(error as Error).message})`, `Run setup again, or download it from ${APP_DOWNLOAD_PAGE}`);
  }
  if (!verifyUpdateSignature(hash.digest(), release.signature, env.updateKey)) {
    throw new AppInstallError("the download is not signed by Clipy, so it was not installed", `Download the app from ${APP_DOWNLOAD_PAGE}`);
  }
}

// ---------------------------------------------------------------------------
// What is here already
// ---------------------------------------------------------------------------

function macAppFolders(env: AppEnv): string[] {
  return [env.systemApplications ?? "/Applications", join(env.home, "Applications")];
}

async function macPlistValue(env: AppEnv, app: string, key: string): Promise<string | null> {
  const result = await env.run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")]);
  return result.code === 0 ? result.stdout.trim() : null;
}

function linuxAppImage(env: AppEnv): string {
  return join(linuxDataHome(env), "clipy", "Clipy.AppImage");
}

function linuxDataHome(env: AppEnv): string {
  return env.env.XDG_DATA_HOME?.trim() || join(env.home, ".local", "share");
}

const WINDOWS_UNINSTALL_KEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Clipy";

/** The values the Windows installer wrote for Clipy, from the person's own hive first. */
async function windowsInstall(env: AppEnv): Promise<{ hive: string; values: Map<string, string> } | null> {
  for (const hive of ["HKCU", "HKLM"]) {
    const result = await env.run("reg", ["query", `${hive}\\${WINDOWS_UNINSTALL_KEY}`]);
    if (result.code !== 0) continue;
    const values = new Map<string, string>();
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = line.match(/^\s+(\S+)\s+REG_\w+\s+(.*)$/);
      if (match) values.set(match[1], match[2].trim().replace(/^"(.*)"$/, "$1"));
    }
    if (values.has("DisplayIcon")) return { hive, values };
  }
  return null;
}

/** The installed Clipy app, or null. Never another product that is also called Clipy. */
export async function findInstalledApp(env: AppEnv): Promise<InstalledApp | null> {
  if (env.platform === "darwin") {
    for (const folder of macAppFolders(env)) {
      const path = join(folder, "Clipy.app");
      if (!existsSync(path) || (await macPlistValue(env, path, "CFBundleIdentifier")) !== APP_BUNDLE_ID) continue;
      return { path, version: (await macPlistValue(env, path, "CFBundleShortVersionString")) ?? "" };
    }
    return null;
  }
  if (env.platform === "win32") {
    const install = await windowsInstall(env);
    const path = install?.values.get("DisplayIcon");
    return path && existsSync(path) ? { path, version: install?.values.get("DisplayVersion") ?? "" } : null;
  }
  if (env.platform === "linux") {
    const own = linuxAppImage(env);
    if (existsSync(own)) {
      let version = "";
      try {
        version = readFileSync(`${own}.version`, "utf8").trim();
      } catch {
        // The app updates itself in place, so the version is only a hint.
      }
      return { path: own, version };
    }
    // Installed from the .deb or .rpm.
    if (existsSync("/usr/share/applications/clipy.desktop") && existsSync("/usr/bin/clipy")) return { path: "/usr/bin/clipy", version: "" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Installing
// ---------------------------------------------------------------------------

/** Where the app keeps its own data, and `distribution.json` in it. */
export function appDataDir(env: AppEnv): string {
  if (env.platform === "darwin") return join(env.home, "Library", "Application Support", APP_BUNDLE_ID);
  if (env.platform === "win32") return join(env.env.APPDATA?.trim() || join(env.home, "AppData", "Roaming"), APP_BUNDLE_ID);
  return join(linuxDataHome(env), APP_BUNDLE_ID);
}

/**
 * Marks a new install as one from the open-source repository, which offers
 * "Use without an account" (`get_distribution` in the app's edition.rs; the
 * GitHub package carries the same file). An existing file is left alone.
 */
function markOpenSourceInstall(env: AppEnv): void {
  const dir = appDataDir(env);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "distribution.json"), '{"source":"github"}\n', { flag: "wx" });
  } catch {
    // Already marked, or not writable: the app then asks for a sign-in.
  }
}

function writable(folder: string): boolean {
  try {
    accessSync(folder, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function installMac(env: AppEnv, archive: string, work: string): Promise<string> {
  const unpacked = join(work, "app");
  mkdirSync(unpacked);
  const tar = await env.run("/usr/bin/tar", ["-xzf", archive, "-C", unpacked]);
  const app = join(unpacked, "Clipy.app");
  if (tar.code !== 0 || !existsSync(app)) throw new AppInstallError("the app could not be unpacked", `Download it from ${APP_DOWNLOAD_PAGE}`);

  const sound = await env.run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const signer = await env.run("/usr/bin/codesign", ["-dv", "--verbose=4", app]);
  const bundleId = await macPlistValue(env, app, "CFBundleIdentifier");
  if (sound.code !== 0 || !new RegExp(`^TeamIdentifier=${APP_TEAM_ID}$`, "m").test(signer.stderr) || bundleId !== APP_BUNDLE_ID) {
    throw new AppInstallError("macOS does not recognise the app's signature as Clipy's, so it was not installed", `Download it from ${APP_DOWNLOAD_PAGE}`);
  }

  const taken: string[] = [];
  for (const folder of macAppFolders(env)) {
    const target = join(folder, "Clipy.app");
    if (existsSync(target)) {
      taken.push(target);
      continue;
    }
    if (folder.startsWith(env.home)) mkdirSync(folder, { recursive: true });
    if (!writable(folder)) continue;
    // ditto keeps the signature and works across volumes, which a rename does not.
    const copied = await env.run("/usr/bin/ditto", [app, target]);
    if (copied.code === 0) return target;
    rmSync(target, { recursive: true, force: true });
  }
  throw new AppInstallError(
    taken.length > 0 ? `another app is already called ${taken[0]}` : "neither Applications folder is writable",
    taken.length > 0 ? "Rename or remove that app, then run setup again" : `Download Clipy from ${APP_DOWNLOAD_PAGE}`,
  );
}

async function installWindows(env: AppEnv, installer: string): Promise<string> {
  // For this person only, so Windows has no reason to ask for an administrator:
  // the installer asks for the highest rights the account has unless told not to.
  const result = await env.run(installer, ["/S", "/CurrentUser"], { env: { ...env.env, __COMPAT_LAYER: "RunAsInvoker" } });
  if (result.spawnError || result.code !== 0) {
    throw new AppInstallError(
      `Windows did not run the installer (${result.spawnError ?? `exit code ${result.code}`})`,
      `Download it from ${APP_DOWNLOAD_PAGE} and run it yourself`,
    );
  }
  const installed = await findInstalledApp(env);
  if (!installed) throw new AppInstallError("the installer finished but Clipy is not there", `Download it from ${APP_DOWNLOAD_PAGE}`);
  return installed.path;
}

async function hasFuse2(env: AppEnv): Promise<boolean> {
  for (const ldconfig of ["ldconfig", "/sbin/ldconfig"]) {
    const result = await env.run(ldconfig, ["-p"]);
    if (result.code === 0) return result.stdout.includes("libfuse.so.2");
  }
  return false;
}

export function linuxLauncherPath(env: AppEnv): string {
  return join(linuxDataHome(env), "applications", "clipy.desktop");
}

/** An AppImage mounts itself with FUSE 2; without it, it unpacks to a temporary folder. */
async function linuxLaunchEnv(env: AppEnv): Promise<NodeJS.ProcessEnv> {
  return (await hasFuse2(env)) ? {} : { APPIMAGE_EXTRACT_AND_RUN: "1" };
}

/** Quoted for a desktop entry's Exec line. */
const execQuote = (value: string): string => `"${value.replace(/(["`$\\])/g, "\\$1").replace(/\\/g, "\\\\").replace(/%/g, "%%")}"`;

async function installLinux(env: AppEnv, download: string, version: string): Promise<string> {
  const target = linuxAppImage(env);
  mkdirSync(dirname(target), { recursive: true });
  const staged = `${target}.${process.pid}.new`;
  const copied = await env.run("cp", ["--", download, staged]);
  if (copied.code !== 0) throw new AppInstallError(`could not write to ${dirname(target)}`);
  chmodSync(staged, 0o755);
  renameSync(staged, target);
  writeFileSync(`${target}.version`, `${version}\n`);

  const icon = join(dirname(target), "clipy.png");
  const unpacked = mkdtempSync(join(tmpdir(), "clipy-icon-"));
  try {
    // The runtime unpacks into the current folder, hence the shell's cd.
    await env.run("sh", ["-c", 'cd "$1" && "$2" --appimage-extract "usr/share/icons/hicolor/256x256*/apps/clipy.png"', "sh", unpacked, target]);
    const icons = join(unpacked, "squashfs-root", "usr", "share", "icons", "hicolor");
    const size = existsSync(icons) ? readdirSync(icons)[0] : undefined;
    if (size) await env.run("cp", ["--", join(icons, size, "apps", "clipy.png"), icon]);
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
  const launcher = linuxLauncherPath(env);
  const launchEnv = await linuxLaunchEnv(env);
  const prefix = Object.entries(launchEnv).map(([key, value]) => `${key}=${value}`);
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(
    launcher,
    [
      "[Desktop Entry]",
      "Type=Application",
      "Name=Clipy",
      "GenericName=Screen Recorder",
      "Comment=Record your screen, camera and voice, and hand it to your AI agent.",
      `Exec=${prefix.length > 0 ? `env ${prefix.join(" ")} ` : ""}${execQuote(target)} %U`,
      `Icon=${existsSync(icon) ? icon : "video-display"}`,
      "Terminal=false",
      "Categories=AudioVideo;Video;Recorder;",
      "MimeType=x-scheme-handler/clipy;",
      "",
    ].join("\n"),
  );
  // Sign-in comes back from the browser as a clipy:// link. Best-effort.
  await env.run("update-desktop-database", [dirname(launcher)]);
  await env.run("xdg-mime", ["default", "clipy.desktop", "x-scheme-handler/clipy"]);
  return target;
}

/** Downloads, checks and installs the app. Throws AppInstallError; leaves nothing half done. */
export async function installApp(env: AppEnv, release: AppRelease): Promise<InstalledApp> {
  const work = mkdtempSync(join(tmpdir(), "clipy-app-"));
  try {
    const file = join(work, env.platform === "win32" ? "Clipy-setup.exe" : "download");
    await downloadApp(env, release, file);
    let path: string;
    if (env.platform === "darwin") path = await installMac(env, file, work);
    else if (env.platform === "win32") path = await installWindows(env, file);
    else path = await installLinux(env, file, release.version);
    markOpenSourceInstall(env);
    return { path, version: release.version };
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function openApp(env: AppEnv, app: InstalledApp): Promise<void> {
  if (env.platform === "darwin") await env.run("/usr/bin/open", [app.path]);
  else env.launch(app.path, [], { env: { ...env.env, ...(env.platform === "linux" ? await linuxLaunchEnv(env) : {}) } });
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

/** Removes the app that setup installed. Recordings and the app's settings stay. */
export async function removeApp(env: AppEnv, path: string): Promise<void> {
  if (env.platform === "darwin") {
    if (!existsSync(path)) return;
    if ((await macPlistValue(env, path, "CFBundleIdentifier")) !== APP_BUNDLE_ID) throw new AppInstallError(`${path} is not Clipy any more, so it was left alone`);
    await env.run("/usr/bin/osascript", ["-e", `if application id "${APP_BUNDLE_ID}" is running then tell application id "${APP_BUNDLE_ID}" to quit`]);
    const trash = join(env.home, ".Trash");
    mkdirSync(trash, { recursive: true });
    let target = join(trash, "Clipy.app");
    if (existsSync(target)) target = join(trash, `Clipy ${Date.now()}.app`);
    const moved = await env.run("/bin/mv", [path, target]);
    if (moved.code !== 0) throw new AppInstallError(`could not move ${path} to the Trash`, "Drag it to the Trash yourself");
    return;
  }
  if (env.platform === "win32") {
    const install = await windowsInstall(env);
    const uninstaller = install?.values.get("UninstallString");
    if (!uninstaller || !existsSync(uninstaller)) return;
    const result = await env.run(uninstaller, ["/S"], { env: { ...env.env, __COMPAT_LAYER: "RunAsInvoker" } });
    if (result.spawnError || result.code !== 0) throw new AppInstallError("Windows did not run Clipy's uninstaller", "Remove Clipy in Settings, Apps");
    return;
  }
  // Only the copy setup made: its folder holds the AppImage, its version and icon.
  if (path !== linuxAppImage(env)) return;
  for (const file of [path, `${path}.version`, join(dirname(path), "clipy.png"), linuxLauncherPath(env)]) rmSync(file, { force: true });
}
