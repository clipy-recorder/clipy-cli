/**
 * Shared by the browser-*.test.mjs files: a throwaway HOME, the CLI run as a
 * child, and a Chrome that needs no display.
 *
 * The Chrome used is the one Chrome for Clipy would find, started through a
 * wrapper that adds --headless=new (no display on a test machine) and, for
 * root, --no-sandbox. Only local pages are ever opened.
 */

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { noScreenEnv } from "./no-screen.mjs";

export const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

const CANDIDATES = [
  process.env.CLIPY_TEST_CHROME,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/opt/pw-browsers/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

let wrapper;

export const realChrome = () => CANDIDATES.find((path) => existsSync(path));

/** Path of a headless wrapper around the installed Chrome, or null. */
export function testChrome() {
  if (wrapper !== undefined) return wrapper;
  const real = realChrome();
  if (!real || process.platform === "win32") return (wrapper = null);
  const dir = mkdtempSync(join(tmpdir(), "clipy-test-chrome-"));
  wrapper = join(dir, "chrome");
  // A throwaway HOME has no keychain, and macOS puts "A keychain cannot be found
  // to store Chrome" on the person's screen for each start. Use Chrome's stand-in.
  const flags = ["--headless=new", "--use-mock-keychain", "--password-store=basic", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : [])].join(" ");
  writeFileSync(wrapper, `#!/bin/sh\nexec '${real}' ${flags} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

export function chromeAvailable() {
  return testChrome() !== null;
}

export function tempHome() {
  return mkdtempSync(join(tmpdir(), "clipy-home-"));
}

/** A clean environment: no key, no display, the test Chrome. */
export function cliEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...(testChrome() ? { CLIPY_CHROME_BINARY: testChrome() } : {}) };
  for (const name of ["CLIPY_API_KEY", "CLIPY_ADMIN_KEY", "CLIPY_API_URL", "CLIPY_DISABLE_CDP", "DISPLAY", "WAYLAND_DISPLAY"]) delete env[name];
  return { ...env, ...noScreenEnv(), ...extra };
}

export function runCli(args, { home, env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: cliEnv(home, env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => {
      let json;
      try {
        json = JSON.parse(stdout);
      } catch {
        // not JSON
      }
      resolve({ status, stdout, stderr, json });
    });
    child.stdin.end(input ?? "");
  });
}

/** An X screen nobody else is on. Xvfb picks the number itself: a fixed one can
 *  belong to another test, and its clicks would then land here and ours there. */
export async function privateScreen(size = "1400x1000x24") {
  const child = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", size, "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const number = await new Promise((resolve, reject) => {
    let out = "";
    child.stdio[3].on("data", (d) => {
      out += d;
      if (out.includes("\n")) resolve(out.trim());
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`Xvfb ended with ${code}`)));
  });
  return { display: `:${number}`, stop: () => child.kill() };
}
