#!/usr/bin/env node
/** The run folder: shape, permissions, what is kept of typed text, and publishing. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeStep, publishRun, readRun, Run, stepsToNotes } from "../dist/act/run.js";

const root = mkdtempSync(join(tmpdir(), "clipy-run-test-"));
try {
  const run = Run.create({ kind: "computer", task: "Write a note\nand save it", mode: "background", agent: "claude", root: join(root, "runs") });
  if (process.platform !== "win32") {
    assert.equal(statSync(run.dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(run.dir, "steps.jsonl")).mode & 0o777, 0o600);
    assert.equal(statSync(join(run.dir, "run.json")).mode & 0o777, 0o600);
  }
  const start = Date.now();
  run.markVideoStart(start);
  const field = { app: "Mousepad", role: "text", name: "Document" };
  run.step({ action: { type: "type", text: "top secret plans" }, target: field, ok: true, verdict: "confirmed", at: start + 1500 });
  run.step({ action: { type: "type", text: "hunter2" }, target: { ...field, name: "Password", password: true }, ok: false, verdict: "refused", risk: "password", at: start + 2000 });
  run.step({ action: { type: "key", keys: "x" }, target: field, ok: true, verdict: "unverifiable", at: start + 2100 });
  run.step({ action: { type: "key", keys: "ctrl+s" }, target: field, ok: true, verdict: "confirmed", at: start + 2500 });
  run.step({ action: { type: "click" }, target: { app: "Mail", role: "AXButton", name: "Send" }, ok: true, verdict: "confirmed", confirmed: "yes", risk: "send", at: start + 3000 });
  run.note("Saved the\nnote", start + 4000);
  run.finish("done", "Saved it.");

  const onDisk = readFileSync(join(run.dir, "steps.jsonl"), "utf8") + readFileSync(join(run.dir, "run.json"), "utf8");
  assert.ok(!/top secret|hunter2/u.test(onDisk), "typed text must not be kept");
  const back = readRun(run.dir);
  assert.deepEqual(back.steps, run.steps);
  assert.deepEqual(
    Object.keys(back.file).filter((k) => ["schema", "id", "kind", "title", "task", "mode", "startedAt", "endedAt", "status", "agent", "targets"].includes(k)).length,
    11,
  );
  assert.equal(back.file.status, "done");
  assert.deepEqual(back.file.targets, ["Mousepad", "Mail"]);
  assert.equal(back.steps[0].tMs, 1500);
  assert.equal(back.steps[0].textLength, 16);
  assert.equal(back.steps[1].textLength, undefined, "not even the length of a password");
  assert.equal(back.steps[2].note, null, "a single key is typed text");
  assert.deepEqual(run.steps.map(describeStep), [
    'Typed 16 characters into text "Document" in Mousepad',
    "Not done: Typed into password field in Mousepad",
    'Pressed a key on text "Document" in Mousepad',
    'Pressed a key on text "Document" in Mousepad: ctrl+s',
    'Clicked button "Send" in Mail, after the person said yes',
    "Saved the note",
  ]);

  const kept = Run.create({ kind: "do", task: "x", mode: "background", keepText: true, root: join(root, "runs") });
  assert.equal(kept.step({ action: { type: "type", text: "hello" }, target: field, ok: true, verdict: "confirmed" }).text, "hello");
  assert.equal(kept.step({ action: { type: "type", text: "123456" }, target: field, ok: true, verdict: "confirmed", risk: "credentials" }).text, null);
  for (let i = 0; i < 400; i++) kept.step({ action: { type: "scroll" }, ok: true, verdict: "confirmed", at: Date.now() + i });
  kept.note("the end", Date.now() + 1000);
  const notes = stepsToNotes(kept.steps);
  assert.ok(notes.length <= 200, `${notes.length} notes`);
  assert.ok(notes.some((n) => n.text === "the end"), "what the agent said is never dropped");
  assert.deepEqual([...notes].sort((a, b) => a.tMs - b.tMs), notes);

  // publishRun: arguments go as a list, the key stays off the command line.
  const noVideo = await publishRun(kept);
  assert.equal(noVideo.ok, false);
  const fakeCli = join(root, "cli.mjs");
  writeFileSync(
    fakeCli,
    `console.log(JSON.stringify({ id: "abc", shareUrl: "https://x/video/abc", contextUrl: "https://x/video/abc.arec", argv: process.argv.slice(2), key: process.env.CLIPY_API_KEY }));`,
  );
  writeFileSync(run.videoPath("webm"), "x");
  run.setVideo(run.videoPath("webm"));
  const sent = await publishRun(run, { cliPath: fakeCli, apiKey: "clipy_test", apiUrl: "http://127.0.0.1:1" });
  assert.equal(sent.ok, true);
  assert.equal(sent.watchUrl, "https://x/video/abc");
  assert.equal(sent.arec, "https://x/video/abc.arec");
  assert.equal(sent.raw.key, "clipy_test");
  assert.ok(!sent.raw.argv.join(" ").includes("clipy_test"));
  assert.ok(sent.raw.argv.includes("--note=4.0: Saved the note"));
  writeFileSync(fakeCli, `console.error("error: no ingest scope"); process.exit(1);`);
  const failed = await publishRun(run, { cliPath: fakeCli });
  assert.deepEqual([failed.ok, failed.error], [false, "no ingest scope"]);
  console.log("act-run: run folder, redaction, notes and publishing pass");
} finally {
  rmSync(root, { recursive: true, force: true });
}
