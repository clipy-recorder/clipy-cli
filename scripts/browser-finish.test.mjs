// What a run leaves behind: a video at real timing that follows tab changes,
// an upload through `clipy proof` (to a mock server, never to clipy.online),
// a run that survives a failed upload, a local recording, and the limits.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { chromeAvailable, runCli, tempHome } from "./browser-helpers.mjs";
import { startSite } from "./browser-site.mjs";
import { CdpConnection } from "../dist/cdpClient.js";

if (!chromeAvailable() || spawnSync("ffmpeg", ["-version"]).status !== 0 || spawnSync("ffprobe", ["-version"]).status !== 0) {
  console.log("browser-finish: skipped, needs Chrome, ffmpeg, and ffprobe");
  process.exit(0);
}

let site;
const home = tempHome();
const INSTANCE = "finish-test";
const completes = [];
let refuse = false;
let bytes = 0;
const api = createServer((req, res) => {
  const chunks = [];
  req.on("data", (d) => chunks.push(d));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const send = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (refuse) return send(400, { error: "Not today" });
    if (req.url.endsWith("/initiate")) return send(200, { uploadToken: "token", publicId: "browserrun01" });
    if (req.url.endsWith("/chunk")) bytes += body.length;
    if (req.url.endsWith("/complete")) completes.push(JSON.parse(body.toString()));
    send(200, { ok: true });
  });
});
const b = async (args) => {
  const url = `http://127.0.0.1:${api.address().port}`;
  const { json, stderr, stdout } = await runCli(["browser", "--instance", INSTANCE, "--json", ...args], { home, env: { CLIPY_API_URL: url, CLIPY_API_KEY: "clipy_test" } });
  assert.ok(json, `${args.join(" ")}: ${stdout}${stderr}`);
  return json;
};
const ok = async (...args) => {
  const json = await b(args);
  assert.equal(json.ok, true, `${args.join(" ")}: ${json.error}`);
  return json;
};
/** Share of clearly red pixels in the frame at `t` seconds. */
const redAt = (video, t) => {
  const { stdout } = spawnSync("ffmpeg", ["-v", "error", "-i", video, "-ss", String(t), "-frames:v", "1", "-vf", "scale=64:36", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1e7 });
  let red = 0;
  for (let i = 0; i + 2 < stdout.length; i += 3) if (stdout[i] > 170 && stdout[i + 1] < 90 && stdout[i + 2] < 90) red++;
  return stdout.length ? red / (stdout.length / 3) : -1;
};
const steps = (dir) => readFileSync(join(dir, "steps.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

before(async () => {
  site = await startSite();
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
});
after(async () => {
  await b(["close"]);
  await runCli(["chrome", "stop", "--instance", INSTANCE], { home });
  await site.close();
  api.close();
});

test("the video shows each step when it happened, across tabs, and is uploaded with its notes", async () => {
  await ok("open", `${site.url}/form`, "--task", "Look at two pages", "--agent", "tester");
  await ok("note", "The form is open");
  await ok("wait", "1500");
  await ok("tabs", "new", `${site.url}/red`);
  await ok("note", "The red page is open");
  await ok("wait", "2000");
  await ok("tabs", "switch", "t1");
  await ok("note", "Back on the form");
  await ok("wait", "1200");
  const done = await ok("finish", "--summary", "Looked at both pages");
  const log = steps(done.runDir);
  const at = (words) => log.find((s) => s.note === words).tMs / 1000;
  const video = done.recording.path;
  assert.ok(redAt(video, at("The form is open") + 0.7) < 0.05);
  assert.ok(redAt(video, at("The red page is open") + 1) > 0.9, "the other tab is in the video while it is in use");
  assert.ok(redAt(video, at("Back on the form") + 0.7) < 0.05);
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video], { encoding: "utf8" });
  const wall = log[log.length - 1].tMs / 1000 + 1.2;
  assert.ok(Math.abs(Number(probe.stdout) - wall) < 1.5, `video ${probe.stdout.trim()} s, run ${wall} s`);

  assert.equal(done.published, true);
  assert.match(done.watchUrl, /browserrun01/);
  assert.ok(bytes > done.recording.sizeBytes);
  const sent = JSON.stringify(completes[0]);
  assert.match(sent, /The red page is open/);
  assert.match(sent, /Look at two pages/);
});

test("a failed upload loses nothing and can be tried again", async () => {
  await ok("open", `${site.url}/form`, "--task", "Second run");
  refuse = true;
  const failed = await b(["finish"]);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Not today/);
  assert.ok(existsSync(failed.recording.path));
  refuse = false;
  const again = await ok("finish", "--run", failed.runId);
  assert.match(again.watchUrl, /browserrun01/);
  assert.equal((await b(["finish", "--run", "../../etc"])).ok, false);
});

test("limits: actions run out, and a session can be finished without a video", async () => {
  await ok("open", `${site.url}/form`, "--no-record", "--max-actions", "2");
  await ok("fill", "#name", "Ada");
  const stopped = await b(["fill", "#name", "Bob"]);
  assert.equal(stopped.code, "limit_reached");
  await ok("snapshot");
  const done = await ok("finish");
  assert.equal(done.recording, null);
  assert.equal(completes.length, 2);
});

test("time runs out: the recording ends, the run can still be saved here", async () => {
  await ok("open", `${site.url}/form`, "--max-minutes", "0.05");
  await new Promise((r) => setTimeout(r, 5500));
  assert.equal((await b(["snapshot"])).code, "limit_reached");
  const done = await ok("finish", "--local", "--out", join(home, "out"));
  assert.ok(done.recording.durationSeconds < 6);
  assert.ok(done.contextUrl && existsSync(done.contextUrl), JSON.stringify(done));
  assert.match(readFileSync(done.contextUrl, "utf8"), /time limit/);
  assert.equal(completes.length, 2);
  assert.ok(readdirSync(join(home, "out")).length > 0);
});

test("ending a session closes only tabs that hold nothing to lose", async () => {
  const { json } = await runCli(["chrome", "status", "--instance", INSTANCE, "--json"], { home });
  const conn = await CdpConnection.connect(json.port);
  const pages = async () => (await conn.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page" && t.url.startsWith(site.url));
  const clear = async () => {
    for (const t of await pages()) await conn.send("Target.closeTarget", { targetId: t.targetId });
    await new Promise((r) => setTimeout(r, 300));
  };
  const inPage = async (url, method, params) => {
    const { sessionId } = await conn.send("Target.attachToTarget", { targetId: (await pages()).find((t) => t.url === url).targetId, flatten: true });
    return conn.send(method, params, sessionId);
  };
  try {
    await clear();
    // Reading, scrolling and moving on after typing leave nothing behind.
    await ok("open", `${site.url}/form`, "--no-record");
    await ok("fill", "#about", "gone with the page");
    await ok("open", `${site.url}/`);
    await ok("snapshot");
    await ok("scroll", "down");
    await ok("tabs", "new", `${site.url}/shadow`);
    assert.equal((await ok("close")).tabsLeftOpen, 0);
    assert.deepEqual(await pages(), []);

    // A draft stays, and so does its text.
    await ok("open", `${site.url}/form`, "--no-record");
    await ok("fill", "#about", "a draft");
    await ok("tabs", "new", `${site.url}/shadow`);
    assert.equal((await ok("finish", "--no-upload")).tabsLeftOpen, 1);
    assert.deepEqual((await pages()).map((t) => t.url), [`${site.url}/form`]);
    const { result } = await inPage(`${site.url}/form`, "Runtime.evaluate", { expression: "about.value" });
    assert.equal(result.value, "a draft");
    await clear();

    // What the person typed in the tab themselves counts too.
    await ok("open", `${site.url}/form`, "--mode", "preview", "--no-record");
    for (const type of ["keyDown", "keyUp"]) await inPage(`${site.url}/form`, "Input.dispatchKeyEvent", { type, key: "a", text: type === "keyDown" ? "a" : undefined, windowsVirtualKeyCode: 65 });
    const words = await runCli(["browser", "--instance", INSTANCE, "close"], { home });
    assert.match(words.stdout, /1 tab is still open in Chrome for Clipy/);
    assert.equal((await pages()).length, 1);
    await clear();
  } finally {
    conn.close();
  }
});

test("Chrome going away ends the run with what there is", async () => {
  await ok("open", `${site.url}/form`);
  await ok("wait", "700");
  const { json } = await runCli(["chrome", "status", "--instance", INSTANCE, "--json"], { home });
  process.kill(json.pid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 700));
  assert.equal((await b(["snapshot"])).code, "browser_gone");
  const done = await ok("finish", "--no-upload");
  assert.ok(done.recording.durationSeconds > 0.5);
  assert.equal(JSON.parse(readFileSync(join(done.runDir, "run.json"), "utf8")).status, "failed");
});
