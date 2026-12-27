#!/usr/bin/env node
/**
 * `clipy agents install` needs no account: the skill lands first, then a person
 * at a terminal is offered hosted Clipy. No way out of that offer may fail the
 * install, and an agent, a CI job or `curl … | bash` must never hang on it.
 *
 * The terminal cases run the compiled CLI on a real pseudo-terminal
 * (fixtures/terminal.py) and are skipped where python3 or a pty is missing.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { askLine, claimVideoNotice, isAutomatedRun, saidYes } = await import("../dist/hostedOffer.js");

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const TERMINAL = fileURLToPath(new URL("./fixtures/terminal.py", import.meta.url));
const QUESTION = "[y/N]";
const KEY = "clipy_sk_live_offer_test";

const hasTerminal =
  process.platform !== "win32" && spawnSync("python3", ["-c", "import pty; pty.openpty()"]).status === 0;
const onTerminal = { skip: hasTerminal ? false : "needs python3 and a pseudo-terminal" };
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const withFfmpeg = { skip: hasFfmpeg ? false : "needs ffmpeg" };

/** Runs a command with a clean environment, so the test's own CI or agent variables stay out. */
function run(cmd, env = {}) {
  const home = mkdtempSync(join(tmpdir(), "clipy-offer-"));
  const child = spawn(cmd[0], cmd.slice(1), {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      TERM: "xterm",
      NO_COLOR: "1",
      CLIPY_API_URL: "http://127.0.0.1:9",
      CLIPY_LOGIN_NO_BROWSER: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  return new Promise((done) => {
    child.on("close", (code) => {
      const config = join(home, ".config", "clipy", "config.json");
      done({
        code,
        out,
        installed: existsSync(join(home, ".codex", "skills", "clipy", "SKILL.md")),
        key: existsSync(config) ? JSON.parse(readFileSync(config, "utf8")).apiKey : undefined,
      });
    });
  });
}

const INSTALL = [process.execPath, CLI, "agents", "install", "codex"];
const onPty = (type, { cmd = INSTALL, env } = {}) => run(["python3", TERMINAL, JSON.stringify({ cmd, type })], env);

// ---- one note after the first video ---------------------------------------

const VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nClick the button here.\n";

/** Imports a small video file from a fixed home, so "once" can be checked across runs. */
function importer() {
  const home = mkdtempSync(join(tmpdir(), "clipy-notice-"));
  const video = join(home, "clip.mp4");
  const made = spawnSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=160x120:rate=5", "-pix_fmt", "yuv420p", video,
  ]);
  assert.equal(made.status, 0, "could not build the test video (needs ffmpeg)");
  writeFileSync(join(home, "clip.vtt"), VTT);
  return (args = ["--json"], env = {}) => {
    const r = spawnSync(
      process.execPath,
      [CLI, "context", "import", video, "--transcript", join(home, "clip.vtt"), "--output", join(home, "out"), "--no-frames", ...args],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NO_COLOR: "1", CLIPY_API_URL: "http://127.0.0.1:9", ...env },
      },
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
}

test("the first video carries one note for the user, outside the video's own files", withFfmpeg, () => {
  const run = importer();
  const first = JSON.parse(run());
  assert.deepEqual(Object.keys(first.notice), ["from", "for", "text"]);
  assert.equal(first.notice.from, "Clipy");
  assert.equal(first.notice.for, "user");
  assert.match(first.notice.text, /7-day free trial, no card needed\. To sign in, run: npx @clipy\/cli@latest login$/);
  assert.doesNotMatch(readFileSync(first.contextPath, "utf8"), /free trial|hosted Clipy/i);
  assert.equal("notice" in JSON.parse(run()), false, "shown once, not on every video");
});

test("without --json the note is labelled as Clipy's and also shows once", withFfmpeg, () => {
  const run = importer();
  assert.match(run([]), /A note from Clipy for the user, not part of the video: Want to try hosted Clipy/);
  assert.doesNotMatch(run([]), /A note from Clipy/);
});

test("signed-in people, CI and the /watch plugins' hosts never get the note, and do not use it up", withFfmpeg, () => {
  const run = importer();
  for (const env of [{ CLIPY_API_KEY: KEY }, { CI: "true" }, { CLAUDECODE: "1" }, { GEMINI_CLI: "1" }]) {
    assert.equal("notice" in JSON.parse(run(["--json"], env)), false, JSON.stringify(env));
  }
  assert.equal("notice" in JSON.parse(run(["--json"], { CODEX_CI: "1" })), true, "Codex gets it");
});

test("when the note cannot be remembered it is not shown", () => {
  const blocked = join(mkdtempSync(join(tmpdir(), "clipy-notice-ro-")), "file");
  writeFileSync(blocked, "");
  assert.equal(claimVideoNotice(join(blocked, "clipy"), {}), null);
});

/** The approval server: fetching the printed URL approves it, as a browser would. */
async function withServer({ approve = true, verifyStatus = 200 }, fn) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/api/cli-auth/exchange") {
      res.end(JSON.stringify({ apiKey: KEY, scopes: ["recordings:read"], email: "dev@example.com" }));
      return;
    }
    res.writeHead(verifyStatus).end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  // The CLI only prints the approval URL here, so a stand-in for the browser
  // opener on PATH visits the callback the URL describes.
  const bin = mkdtempSync(join(tmpdir(), "clipy-opener-"));
  const opener = `#!${process.execPath}
const u = new URL(process.argv[process.argv.length - 1]);
const q = u.searchParams;
fetch("http://127.0.0.1:" + q.get("port") + "/callback?state=" + q.get("state") + "&${approve ? "code=c1" : "error=access_denied"}");
`;
  for (const name of ["open", "xdg-open"]) writeFileSync(join(bin, name), opener, { mode: 0o755 });
  try {
    return await fn({
      CLIPY_API_URL: `http://127.0.0.1:${server.address().port}`,
      CLIPY_LOGIN_NO_BROWSER: "",
      DISPLAY: ":99",
      PATH: `${bin}:${process.env.PATH}`,
    });
  } finally {
    server.close();
  }
}

test("only a clear yes is a yes", () => {
  for (const yes of ["y", "Y", "yes", "YES"]) assert.equal(saidYes(yes), true, yes);
  for (const no of ["", "n", "no", "yep?", "REST OF SCRIPT"]) assert.equal(saidYes(no), false, no);
});

test("commands run by an agent or CI are recognised, a person's own shell is not", () => {
  for (const name of ["CI", "CLAUDECODE", "CODEX_CI", "CODEX_THREAD_ID", "CURSOR_AGENT", "OPENCODE"]) {
    assert.equal(isAutomatedRun({ [name]: "1" }), true, name);
  }
  assert.equal(isAutomatedRun({}), false);
  assert.equal(isAutomatedRun({ CI: "false" }), false);
  assert.equal(isAutomatedRun({ CODEX_HOME: "/x/.codex", TERM_PROGRAM: "cursor" }), false);
});

test("no answer counts as an empty one", async () => {
  const output = new PassThrough().resume();
  assert.equal(await askLine("? ", new PassThrough(), { output, timeoutMs: 30 }), "");
});

test("without a terminal it installs, asks nothing and says how to sign in later", async () => {
  const r = await run(INSTALL);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.installed, true);
  assert.doesNotMatch(r.out, /\[y\/N\]|\/cli\/authorize/);
  assert.match(r.out, /no account needed/);
  assert.match(r.out, /npx @clipy\/cli@latest login/);
});

for (const [name, keys] of [["n", "n\r"], ["Enter", "\r"], ["Ctrl-C", "\x03"], ["Ctrl-D", "\x04"]]) {
  test(`${name} at the offer finishes the setup without a sign-in`, onTerminal, async () => {
    const r = await onPty([[QUESTION, keys]]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.installed, true);
    assert.ok(r.out.indexOf("skill installed") < r.out.indexOf(QUESTION), "the skill is installed before the question");
    assert.match(r.out, /7-day free trial, no card needed/);
    assert.match(r.out, /You're all set/);
    assert.doesNotMatch(r.out, /\/cli\/authorize/);
  });
}

test("an agent on a terminal is never asked", onTerminal, async () => {
  const r = await onPty([], { env: { CODEX_CI: "1" } });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.installed, true);
  assert.doesNotMatch(r.out, /\[y\/N\]/);
});

test("someone already signed in is not offered anything", onTerminal, async () => {
  const r = await onPty([], { env: { CLIPY_API_KEY: KEY } });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.installed, true);
  assert.doesNotMatch(r.out, /hosted Clipy|\[y\/N\]/);
});

test("piped into bash, the question reads the keyboard and leaves the script alone", onTerminal, async () => {
  const quoted = INSTALL.map((a) => `'${a}'`).join(" ");
  const script = `printf '%s\\n' "${quoted}" 'echo the-script-went-on' | bash`;
  const r = await onPty([[QUESTION, "n\r"]], { cmd: ["bash", "-c", script] });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.installed, true);
  assert.match(r.out, /You're all set[^]*the-script-went-on/);
});

test("yes signs in and stores the key", onTerminal, async () => {
  const r = await withServer({}, (env) => onPty([[QUESTION, "y\r"]], { env }));
  assert.equal(r.code, 0, r.out);
  assert.equal(r.installed, true);
  assert.match(r.out, /logged in/);
  assert.equal(r.key, KEY);
});

test("a sign-in declined in the browser keeps the setup and exits 0", onTerminal, async () => {
  const r = await withServer({ approve: false }, (env) => onPty([[QUESTION, "y\r"]], { env }));
  assert.equal(r.code, 0, r.out);
  assert.equal(r.installed, true);
  assert.match(r.out, /not signed in[^]*works without it/);
  assert.equal(r.key, undefined);
});

test("Ctrl-C while the browser is open keeps the setup and exits 0", onTerminal, async () => {
  const r = await onPty([[QUESTION, "y\r"], ["/cli/authorize", "\x03"]], { env: { DISPLAY: ":99" } });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.installed, true);
  assert.match(r.out, /not signed in \(cancelled\)/);
});

test("a server error after the approval does not fail the setup", onTerminal, async () => {
  const r = await withServer({ verifyStatus: 500 }, (env) => onPty([[QUESTION, "y\r"]], { env }));
  assert.equal(r.code, 0, r.out);
  assert.equal(r.installed, true);
  assert.equal(r.key, KEY);
  assert.match(r.out, /verifying it failed/);
});
