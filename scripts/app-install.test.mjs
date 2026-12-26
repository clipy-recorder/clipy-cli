#!/usr/bin/env node
/**
 * Installing the Clipy desktop app from `clipy setup` (src/appInstall.ts): only
 * a download signed with the app's own updater key is ever unpacked or run, and
 * another app called Clipy is never mistaken for it or replaced.
 *
 * Mac and Windows programs are faked here. scripts/app-install-live.mjs installs
 * the real release on a real runner (.github/workflows/cli-setup-app.yml).
 */

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const {
  APP_BUNDLE_ID,
  APP_TEAM_ID,
  APP_UPDATE_KEY,
  appDataDir,
  appPlatform,
  fetchAppRelease,
  findInstalledApp,
  installApp,
  linuxLauncherPath,
  openApp,
  removeApp,
  verifyUpdateSignature,
} = await import("../dist/appInstall.js");

// --- a throwaway updater key, in minisign's format ---------------------------

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const KEY_ID = Buffer.from("0123456789abcdef", "hex");
const rawPublic = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const b64 = (text) => Buffer.from(text).toString("base64");
const KEY = b64(`untrusted comment: test key\n${Buffer.concat([Buffer.from("Ed"), KEY_ID, rawPublic]).toString("base64")}\n`);
const digestOf = (data) => createHash("blake2b512").update(data).digest();

function signed(data, { keyId = KEY_ID, comment = "timestamp:1\tfile:Clipy" } = {}) {
  const raw = sign(null, digestOf(data), privateKey);
  const global = sign(null, Buffer.concat([raw, Buffer.from(comment)]), privateKey);
  const line = Buffer.concat([Buffer.from("ED"), keyId, raw]).toString("base64");
  return b64(`untrusted comment: signature\n${line}\ntrusted comment: ${comment}\n${global.toString("base64")}\n`);
}

// --- a fake computer ---------------------------------------------------------

const ok = (stdout = "", stderr = "") => ({ code: 0, stdout, stderr });
const no = (stderr = "") => ({ code: 1, stdout: "", stderr });

function computer(platform, { arch = "x64", env = {}, programs = {}, body = Buffer.from("the app"), signature, version = "1.2.3" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "clipy-app-test-"));
  const calls = [];
  const launched = [];
  const requests = [];
  const self = {
    platform,
    arch,
    home,
    env,
    osRelease: "24.0.0",
    systemApplications: join(home, "System", "Applications"),
    apiUrl: "https://clipy.test",
    userAgent: "test",
    updateKey: KEY,
    calls,
    launched,
    requests,
    run: async (command, args, options) => {
      calls.push([command, ...args]);
      const program = programs[command.split("/").pop()];
      return program ? program(args, self, options) : { code: -1, stdout: "", stderr: "", spawnError: `spawn ${command} ENOENT` };
    },
    launch: (command, args, options) => launched.push({ command, args, env: options?.env }),
    fetch: async (url) => {
      requests.push(String(url));
      if (String(url).includes("/api/releases/latest")) {
        const key = new URL(url).searchParams.get("platform");
        return new Response(JSON.stringify({ version, platforms: { [key]: { url: "https://cdn.test/app", signature: signature ?? signed(body) } } }));
      }
      return new Response(body, { headers: { "content-length": String(body.length) } });
    },
  };
  mkdirSync(self.systemApplications, { recursive: true });
  return self;
}

/** Enough of macOS: bundles are folders whose Info.plist is JSON. */
function mac({ team = APP_TEAM_ID, sound = true, bundleId = APP_BUNDLE_ID, ...rest } = {}) {
  return computer("darwin", {
    arch: "arm64",
    ...rest,
    programs: {
      plutil: (args) => {
        try {
          return ok(`${JSON.parse(readFileSync(args.at(-1), "utf8"))[args[1]]}\n`);
        } catch {
          return no();
        }
      },
      tar: (args) => {
        const app = join(args[3], "Clipy.app", "Contents");
        mkdirSync(app, { recursive: true });
        writeFileSync(join(app, "Info.plist"), JSON.stringify({ CFBundleIdentifier: bundleId, CFBundleShortVersionString: "1.2.3" }));
        return ok();
      },
      codesign: (args) => (args[0] === "--verify" ? (sound ? ok() : no("invalid")) : ok("", `Authority=x\nTeamIdentifier=${team}\n`)),
      ditto: ([from, to]) => (cpSync(from, to, { recursive: true }), ok()),
      open: () => ok(),
      osascript: () => ok(),
      mv: ([from, to]) => (renameSync(from, to), ok()),
    },
  });
}

function putMacApp(folder, id) {
  mkdirSync(join(folder, "Clipy.app", "Contents"), { recursive: true });
  writeFileSync(join(folder, "Clipy.app", "Contents", "Info.plist"), JSON.stringify({ CFBundleIdentifier: id, CFBundleShortVersionString: "9" }));
}

const install = async (env) => installApp(env, await fetchAppRelease(env, appPlatform(env).platform));

// --- the signature -----------------------------------------------------------

test("the pinned key is the one the desktop app updates with", () => {
  const conf = fileURLToPath(new URL("../../desktop/src-tauri/tauri.conf.json", import.meta.url));
  if (!existsSync(conf)) return; // the CLI's public mirror has no desktop folder
  assert.equal(JSON.parse(readFileSync(conf, "utf8")).plugins.updater.pubkey, APP_UPDATE_KEY);
});

test("a signature is accepted only for these bytes, this key and an untouched comment", () => {
  const data = Buffer.from("installer");
  assert.equal(verifyUpdateSignature(digestOf(data), signed(data), KEY), true);
  assert.equal(verifyUpdateSignature(digestOf(Buffer.from("installeR")), signed(data), KEY), false);
  assert.equal(verifyUpdateSignature(digestOf(data), signed(data)), false, "signed with another key");
  assert.equal(verifyUpdateSignature(digestOf(data), signed(data, { keyId: Buffer.alloc(8) }), KEY), false);
  const text = Buffer.from(signed(data), "base64").toString();
  assert.equal(verifyUpdateSignature(digestOf(data), b64(text.replace("timestamp:1", "timestamp:2")), KEY), false);
  for (const junk of ["", "x", b64("one line"), b64("a\nb\nc\nd")]) assert.equal(verifyUpdateSignature(digestOf(data), junk, KEY), false);
});

// --- which build -------------------------------------------------------------

test("each computer gets its own build, or a plain reason why not", () => {
  const at = (platform, arch, extra = {}) => appPlatform({ ...computer(platform, { arch }), ...extra });
  assert.deepEqual(at("darwin", "arm64"), { platform: "darwin-aarch64" });
  assert.deepEqual(at("darwin", "x64"), { platform: "darwin-x86_64" });
  assert.match(at("darwin", "arm64", { osRelease: "21.6.0" }).reason, /macOS 13/);
  assert.deepEqual(at("win32", "arm64"), { platform: "windows-x86_64" });
  assert.match(at("linux", "x64").reason, /no desktop session/);
  assert.deepEqual(at("linux", "x64", { env: { WAYLAND_DISPLAY: "wayland-0" } }), { platform: "linux-x86_64-appimage" });
  assert.match(at("linux", "arm64", { env: { DISPLAY: ":0" } }).reason, /x86_64/);
  assert.match(at("freebsd", "x64").reason, /freebsd/);
});

test("a release list with nothing signed for this computer is refused", async () => {
  const env = mac();
  env.fetch = async () => new Response(null, { status: 204 });
  await assert.rejects(fetchAppRelease(env, "darwin-aarch64"), /HTTP 204/);
  env.fetch = async () => new Response(JSON.stringify({ version: "1", platforms: { "darwin-aarch64": { url: "https://x", signature: "" } } }));
  await assert.rejects(fetchAppRelease(env, "darwin-aarch64"), /no signed app/);
});

// --- macOS -------------------------------------------------------------------

test("mac: a signed release lands in Applications and offers use without an account", async () => {
  const env = mac();
  const app = await install(env);
  assert.equal(app.path, join(env.systemApplications, "Clipy.app"));
  assert.deepEqual(await findInstalledApp(env), { path: app.path, version: "1.2.3" });
  assert.equal(readFileSync(join(appDataDir(env), "distribution.json"), "utf8"), '{"source":"github"}\n');
  await openApp(env, app);
  assert.deepEqual(env.calls.at(-1), ["/usr/bin/open", app.path]);
});

test("mac: an unsigned download is never unpacked", async () => {
  const env = mac({ signature: signed(Buffer.from("something else")) });
  await assert.rejects(install(env), /not signed by Clipy/);
  assert.equal(env.calls.length, 0);
  assert.equal(existsSync(appDataDir(env)), false);
});

test("mac: another developer's signature, a broken one or another bundle id is refused", async () => {
  for (const wrong of [{ team: "OTHER12345" }, { sound: false }, { bundleId: "com.example.other" }]) {
    const env = mac(wrong);
    await assert.rejects(install(env), /does not recognise/);
    assert.equal(existsSync(join(env.systemApplications, "Clipy.app")), false);
  }
});

test("mac: the clipboard manager called Clipy is not ours and is not replaced", async () => {
  const env = mac();
  putMacApp(env.systemApplications, "com.clipy-app.Clipy");
  assert.equal(await findInstalledApp(env), null);
  const app = await install(env);
  assert.equal(app.path, join(env.home, "Applications", "Clipy.app"));
  assert.match(readFileSync(join(env.systemApplications, "Clipy.app", "Contents", "Info.plist"), "utf8"), /clipy-app/);
});

test("mac: undo moves the app to the Trash, and only if it is still Clipy", async () => {
  const env = mac();
  const app = await install(env);
  await removeApp(env, app.path);
  assert.equal(existsSync(app.path), false);
  assert.equal(existsSync(join(env.home, ".Trash", "Clipy.app")), true);
  putMacApp(env.systemApplications, "com.clipy-app.Clipy");
  await assert.rejects(removeApp(env, app.path), /not Clipy any more/);
  assert.equal(existsSync(app.path), true);
});

// --- Windows -----------------------------------------------------------------

function windows(overrides = {}) {
  let installed = false;
  let exe;
  const env = computer("win32", {
    programs: {
      reg: ([, key]) =>
        installed && key.startsWith("HKCU")
          ? ok(`\r\nHKEY_CURRENT_USER\\x\r\n    DisplayIcon    REG_SZ    "${exe}"\r\n    DisplayVersion    REG_SZ    1.2.3\r\n    UninstallString    REG_SZ    "${exe}"\r\n`)
          : no(),
      "Clipy-setup.exe": (_args, _self, options) => {
        env.installerEnv = options.env;
        installed = overrides.lands !== false;
        writeFileSync(exe, "");
        return overrides.exit ? { code: overrides.exit, stdout: "", stderr: "" } : ok();
      },
      "clipy.exe": () => ((installed = false), ok()),
    },
    ...overrides,
  });
  env.env = { APPDATA: join(env.home, "Roaming") };
  exe = join(env.home, "clipy.exe");
  return env;
}

test("windows: installs silently for this person, without asking for an administrator", async () => {
  const env = windows();
  const app = await install(env);
  const run = env.calls.find((c) => c[0].endsWith("Clipy-setup.exe"));
  assert.deepEqual(run.slice(1), ["/S", "/CurrentUser"]);
  assert.equal(env.installerEnv.__COMPAT_LAYER, "RunAsInvoker");
  assert.deepEqual(app.version, "1.2.3");
  assert.equal(existsSync(join(env.home, "Roaming", APP_BUNDLE_ID, "distribution.json")), true);
  await openApp(env, app);
  assert.equal(env.launched[0].command, app.path);
  await removeApp(env, app.path);
  assert.equal(await findInstalledApp(env), null);
});

test("windows: an installer that is blocked, or leaves nothing behind, is a failure", async () => {
  await assert.rejects(install(windows({ exit: 5 })), /exit code 5/);
  await assert.rejects(install(windows({ lands: false })), /Clipy is not there/);
});

// --- Linux: real files, a stand-in AppImage -----------------------------------

const APPIMAGE = Buffer.from(
  '#!/bin/sh\n[ "$1" = --appimage-extract ] || exit 0\nmkdir -p squashfs-root/usr/share/icons/hicolor/256x256@2/apps\necho png > squashfs-root/usr/share/icons/hicolor/256x256@2/apps/clipy.png\n',
);

test("linux: the AppImage gets a launcher, an icon and the sign-in link, and undo removes all of it", { skip: process.platform !== "linux" }, async () => {
  const real = (name) => (args, self) => {
    const r = spawnSync(name, args, { encoding: "utf8", env: { PATH: process.env.PATH, HOME: self.home } });
    return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const env = computer("linux", {
    env: { DISPLAY: ":0" },
    body: APPIMAGE,
    programs: { cp: real("cp"), sh: real("sh"), ldconfig: () => ok("nothing here"), "xdg-mime": () => ok() },
  });
  const app = await install(env);
  assert.equal(app.path, join(env.home, ".local/share/clipy/Clipy.AppImage"));
  assert.equal(statSync(app.path).mode & 0o777, 0o755);
  assert.deepEqual(await findInstalledApp(env), { path: app.path, version: "1.2.3" });
  const launcher = readFileSync(linuxLauncherPath(env), "utf8");
  assert.match(launcher, new RegExp(`^Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "${app.path}" %U$`, "m"));
  assert.match(launcher, /^Icon=.*clipy\.png$/m);
  assert.match(launcher, /x-scheme-handler\/clipy/);
  await openApp(env, app);
  assert.equal(env.launched[0].env.APPIMAGE_EXTRACT_AND_RUN, "1");
  await removeApp(env, app.path);
  assert.equal(await findInstalledApp(env), null);
  assert.equal(existsSync(linuxLauncherPath(env)), false);
});
