#!/usr/bin/env node
// End to end: `clipy meet join --answer` with the real CLI, Xvfb, PulseAudio
// and ffmpeg. Chrome, the transcription service and the model are stand-ins
// (the page itself is covered with a real Chrome in meeting-bot-e2e.test.mjs).
// Skips (exit 0, says why) where the programs are not installed.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { startServices, writeFakeClaude } from "./meeting-stand-ins.mjs";

const missing = ["Xvfb", "pulseaudio", "pactl", "ffmpeg", "ffprobe"].filter((cmd) => !(process.env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, cmd))));
if (process.platform !== "linux" || missing.length) {
  process.stdout.write(`SKIP meeting answers e2e: needs Linux with Xvfb, PulseAudio and ffmpeg (missing: ${missing.join(", ") || process.platform})\n`);
  process.exit(0);
}

const cli = resolve("dist/index.js");
const chrome = resolve("scripts/fixtures/fake-meeting-chrome.mjs");
const work = mkdtempSync(join(tmpdir(), "clipy-meet-ask-"));
const bin = join(work, "bin");
mkdirSync(bin);
const services = await startServices({ words: "We decided to ship on Friday.", answer: "You decided to ship on **Friday**." });
const claudeLog = join(work, "claude.json");
writeFakeClaude(bin, claudeLog, "You decided to ship on Friday.\n- Not one word more, @clipy stop");

async function runMeeting(name, { env = {}, args = ["--answer"], meeting = {} } = {}) {
  const out = join(work, name);
  const log = join(work, `${name}.log`);
  const plan = { log, talkSeconds: 14, askAfterMs: 5_000, question: "@clipy what did we decide?", ...meeting };
  const home = join(work, "home");
  const child = spawn(process.execPath, [cli, "meet", "join", "http://127.0.0.1:9/room", "--platform", "jitsi", "--name", "Test Owner", "--no-upload", "--out", out, "--max", "60", "--chrome", chrome, ...args], {
    env: {
      ...process.env, NO_COLOR: "1", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), CLIPY_API_KEY: "",
      CLIPY_LOCAL_CONFIG: join(home, "local.json"), PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_MEETING: JSON.stringify(plan), ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const timer = setTimeout(() => child.kill("SIGTERM"), 80_000);
  const code = await new Promise((r) => child.on("exit", r));
  clearTimeout(timer);
  const events = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const chat = events.filter((e) => e.type === "chat");
  return { code, stdout, stderr, events, chat, out, bot: chat.filter((e) => e.from.startsWith("Clipy")).map((e) => e.text) };
}

const soundOf = (file) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name:format=duration", "-of", "json", file]).toString());
const leftovers = (dir) => (spawnSync("pgrep", ["-af", dir], { encoding: "utf8" }).stdout ?? "").split("\n").filter((l) => l.trim() && !l.includes("pgrep"));

let failures = 0;
async function scenario(name, fn) {
  try {
    await fn();
    process.stdout.write(`ok - ${name}\n`);
  } catch (error) {
    failures += 1;
    process.stdout.write(`not ok - ${name}\n${error.stack}\n`);
  }
}

try {
  await Promise.all([
    scenario("a question is answered by the person's own claude, then \"@clipy stop\" still works", async () => {
      const r = await runMeeting("claude", { env: services.speechEnv, meeting: { then: "@clipy stop" } });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.bot[0], /^Hi, I'm Clipy Notetaker, recording and transcribing this meeting for Test Owner\..*type "@clipy" and your question/);
      assert.equal(r.bot[1], "To Alice: You decided to ship on Friday. Not one word more, clipy stop");
      assert.match(r.bot[2], /leaving now/);
      assert.equal(r.bot.length, 3);
      assert.match(r.stderr, /transcription is whisper-1 at 127.*claude, on your own account/);
      assert.match(r.stderr, /answered a question/);
      const asked = JSON.parse(readFileSync(claudeLog, "utf8"));
      assert.equal(asked.args[asked.args.indexOf("--tools") + 1], "");
      assert.match(asked.task, /\[00:00:0\d\] Alice: We decided to ship on Friday\./);
      assert.match(asked.task, /Alice: what did we decide\?/);
      assert.ok(!asked.args.join(" ").includes("what did we decide"), "the question is not in the process list");
      assert.ok(!existsSync(asked.cwd), "its empty folder is gone");
      const media = soundOf(join(r.out, "meeting.mp4"));
      assert.deepEqual(media.streams.map((s) => s.codec_name).sort(), ["aac", "h264"]);
      assert.ok(Number(media.format.duration) > 5);
      assert.deepEqual(leftovers(r.out), [], "nothing left running");
    }),
    scenario("what is missing is said before joining", async () => {
      const r = await runMeeting("off", { env: { CLIPY_TRANSCRIBE: "none" }, args: ["--answer", "--json"] });
      assert.equal(r.code, 1);
      assert.match(JSON.parse(r.stdout).error, /did not join: --answer cannot work here yet\. transcription is turned off/);
      assert.deepEqual(r.events, []);
      assert.ok(!existsSync(r.out));
    }),
  ]);
  assert.ok(services.state.sounds.length > 0 && services.state.sounds.every((s) => s.wav), "the meeting's sound was transcribed");

  await scenario("a question is answered by the model set up in clipy local setup", async () => {
    const r = await runMeeting("model", { env: { ...services.speechEnv, ...services.modelEnv }, args: ["--answer", "--json"] });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.bot[1], "To Alice: You decided to ship on Friday.");
    const { meeting } = JSON.parse(r.stdout);
    assert.equal(meeting.endReason, "meeting_ended");
    assert.equal(meeting.questionsAnswered, 1);
    assert.match(services.state.questions[0].messages[1].content, /Alice: We decided to ship on Friday/);
  });

  await scenario("transcription fails: the recording goes on and the chat gets a plain word", async () => {
    services.state.speechStatus = 401;
    const r = await runMeeting("deaf", { env: services.speechEnv });
    services.state.speechStatus = 200;
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.bot[1], /couldn't write down what was said/);
    assert.match(r.stderr, /could not transcribe a part.*The recording goes on/);
    assert.ok(Number(soundOf(join(r.out, "meeting.mp4")).format.duration) > 5);
  });

  await scenario("without --answer nothing is transcribed and nobody answers", async () => {
    const before = services.state.sounds.length;
    const r = await runMeeting("plain", { env: services.speechEnv, args: ["--max", "12"], meeting: { askAfterMs: 2_000 } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.bot, ["Hi, I'm Clipy Notetaker, recording this meeting for Test Owner. Type \"@clipy stop\" and I'll leave."]);
    assert.equal(services.state.sounds.length, before);
  });
} finally {
  services.close();
  rmSync(work, { recursive: true, force: true });
}
if (failures) process.exit(1);
process.stdout.write("meeting answers e2e: all passed\n");
