// clipy qa for apps, against a stand-in driver: an agent's run over MCP is
// saved and done again, and no script gets past the safety gate.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { noScreenEnv } from "./no-screen.mjs";

if (process.platform === "win32") {
  console.log("qa-computer: SKIPPED on Windows: the stand-in driver is a script with a #! line");
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../dist/index.js");
const home = mkdtempSync(join(tmpdir(), "clipy-qa-computer-"));
test.after(() => rmSync(home, { recursive: true, force: true }));
const [statePath, logPath, dir] = ["state.json", "log.jsonl", "qa"].map((n) => join(home, n));
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, "config"), CLIPY_CUA_DRIVER: join(here, "fixtures/fake-computer-driver.mjs"), FAKE_STATE: statePath, FAKE_LOG: logPath, NO_COLOR: "1", ...noScreenEnv() };
for (const k of ["DISPLAY", "WAYLAND_DISPLAY", "CLIPY_API_KEY"]) delete env[k];

const mail = (title = "New message") => ({ window_id: 7, pid: 70, app_name: "Mail", title, x: 0, y: 0, width: 400, height: 300 });
const START = [
  { role: "text", placeholder: "Message" }, { role: "push button", label: "Bold" }, { role: "push button", label: "Send" },
  { role: "password text", label: "Password", value: "hunter2" }, { role: "push button", label: "Insert" }, { role: "push button", label: "Insert" },
];
const world = (elements = START, windows = [mail()]) => {
  writeFileSync(statePath, JSON.stringify({ windows, elements }));
  writeFileSync(logPath, "");
};
const acted = () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => !["list_windows", "list_apps", "get_window_state"].includes(c.name));
const exec = (...args) => new Promise((done) => {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.on("close", (code) => done({ code, out, json: JSON.parse(out) }));
});
const run = (...args) => exec("qa", "run", ...args, "--dir", dir, "--no-record", "--unattended", "--timeout", "1", "--json");
const write = (name, steps) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ clipyQa: 1, name, kind: "computer", steps }));
};

test("an agent's run over MCP is saved and done again", async () => {
  world();
  const child = spawn(process.execPath, [cli, "computer", "mcp", "--no-record"], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m.result);
  });
  const rpc = (method, params) => new Promise((done) => {
    waiting.set(++id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  const call = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { error: r.isError === true, text: r.content.map((c) => c.text).join("\n") };
  };
  await call("look", { window: 7 });
  await call("type", { mark: 0, text: "see you at noon" });
  await call("click", { mark: 1 });
  await call("click", { mark: 5 });
  // Send needs a yes nobody gives, so it is not part of what was done.
  assert.equal((await call("click", { mark: 2 })).error, true);
  assert.equal((await call("check", { mark: 0, value: "see you at noon" })).text, 'Check passed: text "Message" holds the expected value.');
  assert.equal((await call("check", { text: "message sent", gone: true })).error, false);
  assert.match((await call("check", { text: "Message sent", seconds: 0.3 })).text, /^Check failed: expected that "Message sent" is shown/);
  assert.match((await call("check", { mark: 3, value: "hunter2" })).text, /never reads a password/);
  assert.equal((await call("check", {})).error, true);
  assert.equal((await call("scroll", { window: 7, x: 30, y: 270, direction: "down", amount: 3 })).error, false);
  await call("open", { what: "Notes" });
  await call("finish", { summary: "Wrote it", title: "Write a note" });
  child.stdin.end();
  await new Promise((done) => child.on("exit", done));

  const saved = await exec("qa", "save", "--dir", dir, "--json");
  assert.equal(saved.code, 0, saved.out);
  const path = join(dir, "write-a-note.json");
  const script = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(script.kind, "computer");
  const window = { app: "Mail", title: "New message" };
  assert.deepEqual(script.steps, [
    { do: "type", on: { role: "text", name: "Message" }, window, text: "${message}" },
    { do: "click", on: { role: "push button", name: "Bold" }, window },
    { do: "click", on: { role: "push button", name: "Insert", nth: 2 }, window },
    { do: "check", on: { role: "text", name: "Message" }, window, value: "${message_2}" },
    { do: "check", gone: true, window, text: "message sent" },
    { do: "scroll", window, at: { x: 0.075, y: 0.9 }, direction: "down", amount: 3 },
    { do: "open", what: "Notes" },
  ].map((s) => JSON.parse(JSON.stringify(s))));
  assert.doesNotMatch(readFileSync(path, "utf8"), /noon|hunter2/);

  // The document in the title changed: Mail still has one window.
  world(START, [{ ...mail("Draft 2"), width: 800, height: 600 }]);
  const again = await run("--set", "message=on my way", "--set", "message_2=on my way");
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(acted().map((c) => c.name), ["type_text", "click", "click", "scroll", "launch_app"]);
  assert.equal(acted()[0].args.text, "on my way");
  assert.match(acted()[2].args.element_token, /:5$/);
  // The same pane, in a window twice the size.
  assert.deepEqual([acted()[3].args.x, acted()[3].args.y], [60, 540]);
  assert.ok(acted().slice(0, 4).every((c) => c.args.delivery_mode === "background"));

  world(START);
  const wrong = await run("--set", "message=a", "--set", "message_2=b");
  assert.equal(wrong.code, 1);
  assert.match(wrong.json.results[0].error, /step 4, .*it holds something else/);
});

test("a step that needs a yes is not done, and a missing control or window fails", async () => {
  world();
  const window = { app: "Mail" };
  write("a-send", [{ do: "click", window, on: { name: "Bold" } }, { do: "click", window, on: { role: "push button", name: "Send" } }]);
  write("b-gone", [{ do: "click", window, on: { name: "Italic" } }]);
  write("c-alike", [{ do: "click", window, on: { name: "Insert" } }]);
  write("d-app", [{ do: "check", window: { app: "Calendar" }, text: "Today", gone: true }]);
  write("e-password", [{ do: "type", window, on: { name: "Password" }, text: "x" }]);
  const r = await run("a-send", "b-gone", "c-alike", "d-app", "e-password");
  assert.equal(r.code, 1);
  const of = (i) => r.json.results[i];
  assert.deepEqual([of(0).outcome, of(0).steps[1].outcome], ["needs_person", "needs_person"], r.out);
  assert.match(of(1).error, /There is no control "Italic"/);
  assert.match(of(2).error, /2 controls match/);
  assert.match(of(3).error, /Calendar has no open window/, "a window that is not there proves nothing");
  assert.equal(of(4).outcome, "failed");
  assert.deepEqual(acted().map((c) => c.args.element_token.split(":")[1]), ["1"]);
  assert.equal((await run("a-send")).code, 3);
  write("f-any", [{ do: "check", window, on: { role: "push button" }, gone: true }]);
  assert.equal((await run("f-any")).code, 1);
});
