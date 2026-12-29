// `clipy edit`: what it asks the desktop app, against a stand-in for the app.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePart } from "../dist/editCmd.js";

const CLI = new URL("../dist/index.js", import.meta.url).pathname;

describe("the parts of a recording", () => {
  it("reads lines, words of a line and times", () => {
    assert.deepEqual(parsePart("4"), { lines: 4 });
    assert.deepEqual(parsePart("lines 4 - 9"), { lines: [4, 9] });
    assert.deepEqual(parsePart("7: sorry, one second"), { lines: 7, words: "sorry, one second" });
    assert.deepEqual(parsePart("12.5s-20s"), { seconds: [12.5, 20] });
    assert.deepEqual(parsePart("1:05-1:20.5"), { seconds: [65, 80.5] });
    assert.deepEqual(parsePart("1:00:05-1:00:20"), { seconds: [3605, 3620] });
    for (const wrong of ["", "the intro", "20s-12s", "4-", "1:05"]) assert.throws(() => parsePart(wrong), /is not a part/u, wrong);
  });
});

describe("clipy edit", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "clipy-edit-"));
  const asked = [];
  const servers = [];
  const files = {};
  /** An app that answers with `answer(request)`. */
  const app = (name, answer) =>
    new Promise((done) => {
      const socketPath = join(dir, `${name}.sock`);
      const server = createServer((socket) => {
        socket.once("data", (chunk) => {
          const request = JSON.parse(chunk.toString("utf8"));
          asked.push({ app: name, ...request });
          socket.end(`${JSON.stringify(answer(request))}\n`);
        });
      }).listen(socketPath, () => {
        servers.push(server);
        files[name] = join(dir, `${name}.json`);
        writeFileSync(files[name], JSON.stringify({ socketPath, token: "t", pid: process.pid, appVersion: "9.9.9", protocolVersion: 5 }));
        done();
      });
    });
  const clipy = (args, env = {}) =>
    new Promise((done) => {
      asked.length = 0;
      const all = { ...process.env, CLIPY_BRIDGE_FILE: join(dir, "none"), CLIPY_LOCAL_BRIDGE_FILE: join(dir, "none"), ...env };
      execFile(process.execPath, [CLI, "edit", ...args], { env: all }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }));
    });
  const arec = join(dir, "take", "recording.arec");

  before(async () => {
    mkdirSync(join(dir, "take"));
    writeFileSync(arec, "# Demo\n");
    await app("official", (request) =>
      request.cmd === "edit_read"
        ? { ok: true, data: { title: "Demo", durationSeconds: 32.4, lines: [{ line: 1, seconds: [1.6, 3.4], text: "So, this is it." }], silences: [[7, 9]], findsUms: true } }
        : { ok: true, data: { sourceSeconds: 32.4, durationSeconds: 20, cuts: [[0, 12.4]], captions: request.edit.captions, zoom: request.edit.zoom, saved: !request.dryRun, arecPath: "/new/recording.arec", openUrl: "clipy://local/x" } });
    await app("stranger", () => ({ ok: false, error: { code: "not_found", message: "Not here." } }));
    await app("old", () => ({ ok: false, error: { code: "unknown_cmd", message: "unknown cmd: edit" } }));
    await app("before-music", () => ({ ok: false, error: { code: "edit_failed", message: "The edit is not in the form that `clipy edit --help` shows: unknown field `music`, expected one of `silences`" } }));
    await app("failing", () => ({ ok: false, error: { code: "edit_failed", message: "Keep at least one second of the recording." } }));
  });
  after(() => {
    for (const server of servers) server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("prints the lines an agent chooses from, and changes nothing", async () => {
    const { code, stdout } = await clipy([arec, "--read"], { CLIPY_BRIDGE_FILE: files.official });
    assert.equal(code, 0);
    assert.match(stdout, /1 {2}0:01\.6-0:03\.4 {2}So, this is it\./u);
    assert.deepEqual(asked.map((a) => a.cmd), ["edit_read"]);
  });

  it("asks the app that keeps the recording for exactly the cuts it was given", async () => {
    const env = { CLIPY_BRIDGE_FILE: files.stranger, CLIPY_LOCAL_BRIDGE_FILE: files.official };
    const { code, stdout } = await clipy([arec, "--ums", "--cut", "1-3", "--cut", "7: um, sorry", "--keep", "5s-6s", "--title", "Short", "--json"], env);
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout).arecPath, "/new/recording.arec");
    assert.deepEqual(asked.map((a) => a.app), ["stranger", "official"]);
    assert.deepEqual(asked[1].edit, { cut: [{ lines: [1, 3] }, { lines: 7, words: "um, sorry" }], only: [], keep: [{ seconds: [5, 6] }], ums: true });
    assert.deepEqual([asked[1].path, asked[1].title, asked[1].dryRun], [arec, "Short", false]);
  });

  it("adds captions and the zoom, also with nothing to cut", async () => {
    await clipy([arec, "--music", arec], { CLIPY_BRIDGE_FILE: files.official });
    assert.deepEqual(asked[0].edit, { cut: [], only: [], keep: [], music: arec });
    assert.equal((await clipy([arec, "--music", join(dir, "gone.mp3")], { CLIPY_BRIDGE_FILE: files.official })).code, 2);
    const { code, stdout } = await clipy([arec, "--captions", "--zoom"], { CLIPY_BRIDGE_FILE: files.official });
    assert.equal(code, 0);
    assert.deepEqual(asked[0].edit, { cut: [], only: [], keep: [], captions: true, zoom: true });
    assert.match(stdout, /add captions and a zoom on clicks/u);
  });

  it("says when nothing was saved", async () => {
    const { stdout } = await clipy([arec, "--only", "4", "--dry-run"], { CLIPY_BRIDGE_FILE: files.official });
    assert.match(stdout, /would become[\s\S]*Nothing was saved/u);
    assert.equal(asked[0].dryRun, true);
  });

  it("says what is wrong, without asking the app about a wrong command", async () => {
    for (const args of [[], [arec], [arec, "--cut", "the intro"], [arec, "--read", "--ums"], [arec, "--upload"], [join(dir, "gone"), "--ums"]]) {
      assert.equal((await clipy(args, { CLIPY_BRIDGE_FILE: files.official })).code, 2, args.join(" "));
      assert.equal(asked.length, 0);
    }
    const said = async (env) => (await clipy([arec, "--ums", "--json"], env)).stdout;
    assert.match(JSON.parse(await said({})).error, /not open/u);
    const music = await clipy([arec, "--music", arec, "--json"], { CLIPY_BRIDGE_FILE: files["before-music"] });
    assert.match(JSON.parse(music.stdout).error, /v9\.9\.9\) cannot add music yet\. Update it/u);
    assert.match(JSON.parse(await said({ CLIPY_BRIDGE_FILE: files.old })).error, /Update it/u);
    assert.match(JSON.parse(await said({ CLIPY_BRIDGE_FILE: files.stranger })).error, /does not keep this recording/u);
    assert.match(JSON.parse(await said({ CLIPY_BRIDGE_FILE: files.failing })).error, /at least one second/u);
  });
});
