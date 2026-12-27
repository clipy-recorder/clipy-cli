#!/usr/bin/env node
/**
 * `clipy setup` with no agent: one command for the whole computer.
 *
 * What matters here: nothing is installed before the person says so, running it
 * twice changes nothing, one failed step does not stop the others, and undo
 * removes what setup added and nothing that was there before.
 *
 * The app itself has its own test (app-install.test.mjs); here this computer is
 * one the app does not run on, or already has.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const one = await import("../dist/oneSetup.js");
const show = await import("../dist/firstShow.js");

const SKILL = "# the skill\n";
const good = { code: 0, stdout: "", stderr: "" };

/** A computer with these programs on its PATH and these folders in its home. */
function computer({ programs = ["claude", "ffmpeg"], clipy = "9.9.9", folders = [], speech = {}, npm, platform = "freebsd", attended = null, elsewhere = [] } = {}) {
  const home = mkdtempSync(join(tmpdir(), "clipy-one-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const name of programs) writeFileSync(join(bin, name), "");
  for (const folder of folders) mkdirSync(join(home, folder), { recursive: true });
  const calls = [];
  const said = [];
  const plugins = new Set();
  const cache = join(home, "cache", "clipy-local");
  const state = { model: false, engine: false, clipy };
  const run = async (command, args) => {
    calls.push([command, ...args].join(" "));
    if (command === "ffmpeg") return programs.includes("ffmpeg") ? good : { ...good, code: -1, spawnError: "ENOENT" };
    // Under npx a bare "clipy" is npx's own copy, so only the full path tells the installed version.
    if (command === "clipy") return { ...good, stdout: "1.0.0\n" };
    if (command === join(bin, "clipy") || command === `"${join(bin, "clipy")}"`) return { ...good, stdout: `${state.clipy}\n` };
    if (command !== "claude") return { ...good, code: -1, spawnError: "ENOENT" };
    if (args[1] === "list") return { ...good, stdout: JSON.stringify([...[...plugins].map((id) => ({ id, scope: "user" })), ...elsewhere]) };
    if (args[1] === "install") {
      const message = plugins.has(args[2]) ? "already installed" : "installed";
      plugins.add(args[2]);
      return { ...good, stdout: `${JSON.stringify({ outcome: "ok", message })}\n` };
    }
    if (args[1] === "uninstall") plugins.delete(args[2]);
    return { ...good, stdout: `${JSON.stringify({ outcome: "ok" })}\n` };
  };
  const make = (name) => async () => {
    if (speech[name]) throw new Error(speech[name]);
    const path = join(cache, name);
    mkdirSync(path, { recursive: true });
    state[name] = true;
    return path;
  };
  return {
    home,
    calls,
    said,
    plugins,
    version: "1.0.0",
    receiptPath: join(home, ".config", "clipy", "setup.json"),
    skill: SKILL,
    attended,
    say: (line) => said.push(line),
    npm: async (args) => {
      calls.push(["npm", ...args].join(" "));
      return npm ?? good;
    },
    setup: { home, env: { PATH: bin }, run },
    speech: {
      model: "english-fast",
      modelReady: () => state.model,
      engineReady: () => state.engine,
      downloadModel: make("model"),
      installEngine: make("engine"),
    },
    app: { platform, arch: "x64", home, env: {}, run, launch: () => {}, fetch: () => assert.fail("no network here"), apiUrl: "", userAgent: "" },
  };
}

const statuses = (results) => Object.fromEntries(results.map((r) => [r.id, r.status]));

test("the plan says what it will do before anything happens", async () => {
  const env = computer({ folders: [".codex"] });
  const plan = await one.planSetup(env);
  const text = one.renderPlan(plan);
  assert.match(text, /\+ Clipy CLI/);
  assert.match(text, /\+ On-device speech .*139 MB/);
  assert.match(text, /\+ Claude Code .*\/record, \/watch/);
  assert.match(text, /\+ Codex .*skill/);
  assert.match(text, /✓ ffmpeg/);
  assert.match(text, /- Clipy app .*no Clipy app for freebsd/);
  assert.match(text, /setup --undo/);
  assert.equal(existsSync(join(env.home, ".claude")), false);
  assert.equal(existsSync(env.receiptPath), false);
  assert.ok(!env.calls.some((c) => c.startsWith("npm") || c.includes("install")), env.calls.join("\n"));
});

test("a second run finds everything there and has nothing to do", async () => {
  const env = computer();
  const first = await one.runPlan(env, await one.planSetup(env));
  assert.deepEqual(statuses(first), { app: "skipped", cli: "installed", ffmpeg: "present", speech: "installed", claude: "installed" });
  assert.equal(readFileSync(join(env.home, ".claude/skills/clipy/SKILL.md"), "utf8"), SKILL);

  writeFileSync(join(env.home, "bin", "clipy"), "");
  const again = await one.planSetup(env);
  assert.ok(again.steps.every((s) => s.will === null), JSON.stringify(again.steps));
  assert.match(one.renderPlan(again), /Everything is set up already/);
});

test("--no-app looks up no app, says so, and sets up the rest", async () => {
  const env = computer({ platform: "darwin" });
  env.app.osRelease = "24.0.0"; // this Mac has a build, and looking it up would fail the test's fetch
  const plan = await one.planSetup(env, { app: false });
  assert.match(one.renderPlan(plan), /- Clipy app .*--no-app/);
  assert.doesNotMatch(one.renderPlan(plan), /Everything but the app/, "nothing to leave out any more");
  assert.equal(statuses(await one.runPlan(env, plan)).app, "skipped");
  const note = one.nextTimeNote("darwin", plan.agents, false);
  assert.match(note, /clipy record --local --mic/);
  assert.doesNotMatch(note, /press "Record with Clipy"/, "that button records through the app");
});

test("the plan names the app's version and size, and how to leave it out", async () => {
  const env = computer({ platform: "darwin" });
  env.app.osRelease = "24.0.0";
  env.app.apiUrl = "https://clipy.example";
  env.app.fetch = async (url, init) => {
    if (init?.method === "HEAD") return new Response(null, { headers: { "content-length": "123000000" } });
    const build = { url: "https://cdn.clipy.example/app", signature: "s" };
    return Response.json({ version: "1.2.3", platforms: { [new URL(url).searchParams.get("platform")]: build } });
  };
  const text = one.renderPlan(await one.planSetup(env));
  assert.match(text, /\+ Clipy app .*version 1\.2\.3, 123 MB/);
  assert.match(text, /Everything but the app: .* --no-app/);
});

test("an older clipy already installed is updated, though npx's own copy is new", async () => {
  const env = computer({ programs: ["claude", "ffmpeg", "clipy"], clipy: "0.9.0" });
  const plan = await one.planSetup(env);
  assert.match(one.renderPlan(plan), /\+ Clipy CLI .*from version 0\.9\.0 to 1\.0\.0/);
  await one.runPlan(env, plan);
  assert.ok(env.calls.some((c) => c.startsWith("npm install --global @clipy/cli@1.0.0")), env.calls.join("\n"));
  assert.ok(!JSON.parse(readFileSync(env.receiptPath, "utf8")).cli, "undo leaves a clipy that was there before");
});

test("the desktop app's own clipy program on Linux is neither run nor taken for the CLI", async () => {
  const env = computer({ programs: ["claude", "ffmpeg", "clipy"] });
  const program = join(env.home, "bin", "clipy");
  writeFileSync(program, "\x7fELF, the app");
  assert.equal(one.isDesktopProgram(program), true);
  const plan = await one.planSetup(env);
  assert.match(one.renderPlan(plan), /\+ Clipy CLI /);
  assert.ok(!env.calls.some((c) => c.includes("--version") && c.includes(program)), "running it would open the app and wait for it");
  writeFileSync(program, "#!/usr/bin/env node\n");
  assert.equal(one.isDesktopProgram(program), false);
});

test("undo removes what setup added and keeps what was there", async () => {
  const env = computer({ folders: [".cursor/skills/clipy", ".codex"] });
  const mine = join(env.home, ".cursor/skills/clipy/SKILL.md");
  writeFileSync(mine, "older skill");
  env.plugins.add("watch@clipy");
  await one.runPlan(env, await one.planSetup(env));
  const receipt = one.readReceipt(env.receiptPath);
  assert.deepEqual(receipt.plugins, ["record", "clipy-record"], "watch was there before");
  assert.ok(!receipt.skills.includes(mine));

  const removed = await one.undoSetup(env);
  assert.ok(removed.every((r) => !r.error), JSON.stringify(removed));
  assert.deepEqual([...env.plugins], ["watch@clipy"]);
  assert.equal(readFileSync(mine, "utf8"), "older skill");
  assert.equal(existsSync(join(env.home, ".codex/skills/clipy/SKILL.md")), false);
  assert.equal(existsSync(receipt.model), false);
  assert.ok(env.calls.some((c) => c.startsWith("npm uninstall --global @clipy/cli")));
  assert.deepEqual(one.undoList(one.readReceipt(env.receiptPath)), []);
});

test("undo never deletes a folder outside Clipy's cache, whatever the receipt says", async () => {
  const env = computer();
  const precious = join(env.home, "Documents");
  mkdirSync(precious);
  mkdirSync(dirname(env.receiptPath), { recursive: true });
  writeFileSync(env.receiptPath, JSON.stringify({ version: 1, model: precious }));
  const [result] = await one.undoSetup(env);
  assert.match(result.error, /left alone/);
  assert.equal(existsSync(precious), true);
});

test("one step that fails is reported, and the rest still happens", async () => {
  const env = computer({ speech: { model: "network down" }, npm: { code: 243, stdout: "", stderr: "npm error code EACCES\nnpm error syscall mkdir\nnpm error Error: permission denied\n" } });
  const results = await one.runPlan(env, await one.planSetup(env));
  assert.deepEqual(statuses(results), { app: "skipped", cli: "skipped", ffmpeg: "present", speech: "failed", claude: "installed" });
  assert.match(results.find((r) => r.id === "cli").detail, /permission denied.*npx/);
  assert.match(env.said.join("\n"), /✗ On-device speech\s+network down/);
  assert.equal(one.readReceipt(env.receiptPath).cli, undefined);
});

test("ffmpeg: installers that ask the person something only run when a person is there", async () => {
  const linux = { programs: ["sudo", "apt-get"], platform: "linux" };
  const unattended = await one.planSetup(computer(linux));
  assert.match(unattended.steps.find((s) => s.id === "ffmpeg").skipped, /sudo apt-get install -y ffmpeg/);

  const ran = [];
  const env = computer({ ...linux, attended: async (command, args) => (ran.push([command, ...args].join(" ")), 0) });
  const plan = await one.planSetup(env);
  assert.match(one.renderPlan(plan), /asks for your password/);
  await one.runPlan(env, plan);
  assert.deepEqual(ran, ["sudo apt-get install -y ffmpeg"]);
});

test("the clipy that npx itself puts on the PATH does not count as installed", () => {
  const home = mkdtempSync(join(tmpdir(), "clipy-path-"));
  const npx = join(home, "_npx", "abc", "node_modules", ".bin");
  const real = join(home, "bin");
  for (const folder of [npx, real]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "clipy"), "");
  }
  assert.equal(one.findOnPath("clipy", { PATH: npx }, "linux"), null);
  assert.equal(one.findOnPath("clipy", { PATH: [npx, real].join(delimiter) }, "linux"), join(real, "clipy"));
});

test("no agent on the computer is said plainly", async () => {
  const text = one.renderPlan(await one.planSetup(computer({ programs: ["ffmpeg"] })));
  assert.match(text, /No coding agent found/);
});

test("a skill that was there is kept, named in the plan, and back after undo, however often setup runs", async () => {
  const env = computer({ programs: ["ffmpeg"], folders: [".codex/skills/clipy"] });
  const path = join(env.home, ".codex/skills/clipy/SKILL.md");
  writeFileSync(path, "my own notes");
  const plan = await one.planSetup(env);
  assert.match(one.renderPlan(plan), /\+ Codex .*yours is kept/);
  await one.runPlan(env, plan);
  assert.equal(readFileSync(path, "utf8"), SKILL);
  // The next release brings a new skill: that replaces setup's own file, not the person's copy.
  env.skill = "# the next skill\n";
  await one.runPlan(env, await one.planSetup(env));
  assert.equal(readFileSync(path, "utf8"), env.skill);
  assert.match(one.undoList(one.readReceipt(env.receiptPath)).join("\n"), /the one you had comes back/);
  const undone = await one.undoSetup(env);
  assert.ok(undone.every((r) => !r.error), JSON.stringify(undone));
  assert.equal(readFileSync(path, "utf8"), "my own notes");
  assert.deepEqual(one.undoList(one.readReceipt(env.receiptPath)), []);
});

test("a skill edited after setup is the person's: updating keeps it, undo leaves it", async () => {
  const env = computer({ programs: ["ffmpeg"], folders: [".codex"] });
  const path = join(env.home, ".codex/skills/clipy/SKILL.md");
  await one.runPlan(env, await one.planSetup(env));
  writeFileSync(path, "edited");
  const undone = await one.undoSetup(env);
  assert.match(undone.find((r) => r.what.includes(path)).note, /changed since setup/);
  assert.equal(readFileSync(path, "utf8"), "edited");

  const again = computer({ programs: ["ffmpeg"], folders: [".codex"] });
  const other = join(again.home, ".codex/skills/clipy/SKILL.md");
  await one.runPlan(again, await one.planSetup(again));
  writeFileSync(other, "edited");
  await one.runPlan(again, await one.planSetup(again));
  assert.equal(readFileSync(other, "utf8"), SKILL);
  await one.undoSetup(again);
  assert.equal(readFileSync(other, "utf8"), "edited");
});

test("a receipt from 0.28.0 still removes the skill files it created", async () => {
  const env = computer({ programs: ["ffmpeg"], folders: [".codex/skills/clipy"] });
  const path = join(env.home, ".codex/skills/clipy/SKILL.md");
  writeFileSync(path, "the 0.28.0 skill");
  mkdirSync(join(env.home, ".config/clipy"), { recursive: true });
  writeFileSync(env.receiptPath, JSON.stringify({ version: 1, skills: [path] }));
  await one.undoSetup(env);
  assert.equal(existsSync(path), false);
});

test("plugins an organization manages are not installed again; a project's own do not count", async () => {
  const at = (scope, names) => names.map((name) => ({ id: `${name}@clipy`, scope }));
  const managed = computer({ elsewhere: at("managed", ["record", "watch", "clipy-record"]) });
  const plan = await one.planSetup(managed);
  assert.match(one.renderPlan(plan), /\+ Claude Code +the Clipy skill\n/);
  await one.runPlan(managed, plan);
  assert.ok(!managed.calls.some((c) => /plugin (install|marketplace)/.test(c)), managed.calls.join("\n"));
  assert.equal(one.readReceipt(managed.receiptPath).plugins, undefined);

  const some = computer({ elsewhere: [...at("managed", ["watch"]), ...at("project", ["record"])] });
  await one.runPlan(some, await one.planSetup(some));
  assert.deepEqual([...some.plugins].sort(), ["clipy-record@clipy", "record@clipy"]);
});

test("the plan says the audio goes to Clipy, or that nothing does", async () => {
  const plan = await one.planSetup(computer());
  plan.steps = [{ id: "app", name: "Clipy app", will: null, already: "version 1.2.0" }, ...plan.steps.slice(1)];
  assert.match(one.renderPlan(plan), /If you sign in to the Clipy app, the audio of your recordings goes to Clipy[^]*setup --on-device/);
  assert.match(one.renderPlan(plan, { onDevice: true }), /Your recordings stay on this computer: nothing is sent to Clipy/);
  const cliOnly = await one.planSetup(computer({ platform: "darwin" }), { app: false });
  assert.doesNotMatch(one.renderPlan(cliOnly), /sign in to the Clipy app/, "the CLI's own recorder sends nothing to Clipy");
});

// --- the first show and tell --------------------------------------------------

function showIo({ enters = [true, true], replies }) {
  const said = [];
  const ran = [];
  return {
    said,
    ran,
    platform: "darwin",
    newApp: true,
    onDevice: false,
    say: (t) => said.push(t),
    enter: async (prompt) => (said.push(prompt), enters.shift() ?? false),
    clipy: async (args) => {
      ran.push(args.slice(0, 2).join(" "));
      return replies.shift();
    },
  };
}
const reply = (json, code = 0) => ({ code, stdout: `${JSON.stringify(json, null, 2)}\n`, stderr: "" });

test("first show: a start Clipy refuses says why, then can be tried again", async () => {
  const io = showIo({
    enters: [true, true, true],
    replies: [reply({ ok: false, error: "Sign in to Clipy to start a local recording." }, 1), reply({ state: "recording" }), reply({ arec: "/r/recording.arec", status: "ready" })],
  });
  assert.deepEqual(await show.recordFirstShow(io), { arec: "/r/recording.arec", partial: false });
  assert.deepEqual(io.ran, ["session start", "session start", "session stop"]);
  assert.match(io.said.join("\n"), /Not recording yet: Sign in to Clipy/);
});

test("first show says where the audio goes before it records", async () => {
  const online = showIo({ enters: [false], replies: [] });
  await show.recordFirstShow(online);
  assert.match(online.said.join("\n"), /audio goes to Clipy.*clipy speech on-device/);
  const here = { ...showIo({ enters: [false], replies: [] }), onDevice: true };
  await show.recordFirstShow(here);
  assert.match(here.said.join("\n"), /Nothing from it is sent to Clipy/);
});

test("first show: Ctrl-C before it starts records nothing, and during it throws the take away", async () => {
  const before = showIo({ enters: [false], replies: [] });
  assert.equal(await show.recordFirstShow(before), null);
  assert.deepEqual(before.ran, []);
  const during = showIo({ enters: [true, false], replies: [reply({ state: "recording" }), reply({})] });
  assert.equal(await show.recordFirstShow(during), null);
  assert.deepEqual(during.ran, ["session start", "session abort"]);
});

test("first show on Linux: Enter stops the recording, and is no signal once the take is being written", async () => {
  const run = async (byItself) => {
    const signals = [];
    let finish;
    const done = new Promise((resolve) => (finish = () => resolve(reply({ arec: "/r/recording.arec", status: "ready" }))));
    const io = {
      ...showIo({}),
      platform: "linux",
      start: () => ({
        child: { kill: (signal) => (signals.push(signal), finish()) },
        over: byItself ? Promise.resolve() : done.then(() => {}),
        done,
      }),
      // As askEnter does: an end while it waits closes the question.
      enter: async (_prompt, signal) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (signal?.aborted) setTimeout(finish, 10);
        return !signal?.aborted;
      },
    };
    assert.deepEqual(await show.recordFirstShow(io), { arec: "/r/recording.arec", partial: false });
    return signals;
  };
  assert.deepEqual(await run(false), ["SIGINT"]);
  assert.deepEqual(await run(true), [], "a signal now would end the CLI and lose the take");
});

test("the hand-off opens Claude Code or Codex, and is safe inside a Windows command line", () => {
  const prompt = show.handOffPrompt("/home/ada/clipy/recordings/1/recording.arec");
  assert.match(prompt, /recording\.arec/);
  assert.equal(show.cmdSafe(prompt), true);
  assert.equal(show.cmdSafe(show.handOffPrompt("C:\\Users\\100%\\x")), false);
  assert.deepEqual(show.agentOpenCommand("claude", "p"), { cmd: "claude", args: ["p"] });
  assert.equal(show.agentOpenCommand("cursor", "p"), null);
});

// --- the command itself ---------------------------------------------------------

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const TERMINAL = fileURLToPath(new URL("./fixtures/terminal.py", import.meta.url));
const hasTerminal = process.platform === "linux" && spawnSync("python3", ["-c", "import pty; pty.openpty()"]).status === 0;

function runCli(args, { type, env = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), "clipy-one-cli-"));
  // Nothing real is reachable: an npm that fails, no agents, no network.
  const npm = join(home, "npm");
  writeFileSync(npm, "#!/bin/sh\nexit 1\n");
  chmodSync(npm, 0o755);
  const cmd = [process.execPath, CLI, "setup", ...args];
  const [program, ...rest] = type ? ["python3", TERMINAL, JSON.stringify({ cmd, type })] : cmd;
  const child = spawn(program, rest, {
    env: { PATH: "/usr/bin:/bin", HOME: home, TERM: "xterm", NO_COLOR: "1", CLIPY_API_URL: "http://127.0.0.1:9", CLIPY_NPM: npm, HTTPS_PROXY: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  return new Promise((done) => child.on("close", (code) => done({ code, out, home })));
}

test("a person sees the plan and one question; Ctrl-C installs nothing", { skip: !hasTerminal }, async () => {
  const { code, out, home } = await runCli([], { type: [["Press Enter to start", "\u0003"]] });
  assert.equal(code, 0, out);
  assert.match(out, /This installs:/);
  assert.match(out, /Nothing was installed/);
  assert.equal(existsSync(join(home, ".config", "clipy", "setup.json")), false);
});

test("a script without --yes installs nothing and is told both forms", { skip: process.platform === "win32" }, async () => {
  const { code, out } = await runCli([]);
  assert.equal(code, 2);
  assert.match(out, /clipy setup --yes/);
  assert.match(out, /clipy setup <claude\|codex/);
});

test("undo with nothing on the receipt is a quiet success", { skip: process.platform === "win32" }, async () => {
  const { code, out } = await runCli(["--undo", "--yes", "--json"]);
  assert.equal(code, 0, out);
  assert.deepEqual(JSON.parse(out), { ok: true, mode: "undo", removed: [] });
});

test("--dry-run lists the plan for a person or an agent, and installs nothing", { skip: process.platform === "win32" }, async () => {
  const text = await runCli(["--dry-run", "--no-app"]);
  assert.equal(text.code, 0, text.out);
  assert.match(text.out, /This installs:/);
  assert.match(text.out, /Nothing is installed yet/);
  assert.equal(existsSync(join(text.home, ".config", "clipy", "setup.json")), false);
  const json = await runCli(["--dry-run", "--json", "--yes"]);
  assert.equal(json.code, 0, json.out);
  const plan = JSON.parse(json.out.slice(json.out.search(/^\{$/m)));
  assert.equal(plan.mode, "plan");
  assert.ok(plan.steps.some((s) => s.id === "cli"), json.out);
  assert.equal(existsSync(join(json.home, ".config", "clipy", "setup.json")), false);
});

test("--on-device is remembered, and clipy speech online turns it off", { skip: process.platform === "win32" }, async () => {
  const plan = await runCli(["--dry-run", "--on-device", "--json"]);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /"recordings": "on-device"/);
  assert.equal(existsSync(join(plan.home, ".config", "clipy", "recordings.json")), false, "a dry run changes nothing");
  assert.equal((await runCli(["claude", "--on-device"])).code, 2);
});
