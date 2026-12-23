// clipy browser mcp against a real Chrome: the tools, and the person's yes
// arriving through the client's own dialog (elicitation).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { after, before } from "node:test";
import { CLI, chromeAvailable, cliEnv, runCli, tempHome } from "./browser-helpers.mjs";
import { startSite } from "./browser-site.mjs";

if (!chromeAvailable()) {
  console.log("browser-mcp: skipped, no Chrome on this machine");
  process.exit(0);
}

let site;
const home = tempHome();
before(async () => {
  site = await startSite();
});
after(async () => {
  await runCli(["chrome", "stop", "--instance", "mcp-test"], { home });
  await site.close();
});
const settle = () => new Promise((r) => setTimeout(r, 150));

/** A small MCP client. `answer` is how its person replies to a question. */
async function connect({ elicitation = true, answer, args = [] } = {}) {
  const child = spawn(process.execPath, [CLI, "browser", "mcp", "--instance", "mcp-test", ...args], { env: cliEnv(home), stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  const asked = [];
  let id = 0;
  const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  createInterface({ input: child.stdout }).on("line", async (line) => {
    const m = JSON.parse(line);
    if (m.method === "elicitation/create") {
      asked.push(m.params.message);
      const reply = await answer(m.params);
      if (reply) send({ id: m.id, ...reply });
    } else if (m.id !== undefined) waiting.get(m.id)?.(m);
  });
  const request = (method, params = {}) =>
    new Promise((resolve) => {
      waiting.set(++id, resolve);
      send({ id, method, params });
    });
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: elicitation ? { elicitation: {} } : {}, clientInfo: { name: "test-client", version: "1" } });
  send({ method: "notifications/initialized" });
  const call = async (name, a = {}) => {
    const { result, error } = await request("tools/call", { name, arguments: a });
    assert.ok(result, JSON.stringify(error));
    return { failed: result.isError === true, text: result.content[0].text, content: result.content };
  };
  const exited = new Promise((resolve) => child.on("exit", resolve));
  return { init, request, call, asked, end: () => (child.stdin.end(), exited) };
}
const yes = async () => ({ result: { action: "accept", content: { decision: "Do it once" } } });
const lastRun = () => {
  const root = join(home, ".config", "clipy", "runs");
  const dir = join(root, readdirSync(root).sort().pop());
  return { dir, file: JSON.parse(readFileSync(join(dir, "run.json"), "utf8")), steps: readFileSync(join(dir, "steps.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
};

test("a yes in the client's dialog lets exactly that action through", async () => {
  const c = await connect({ answer: yes });
  assert.equal(c.init.result.protocolVersion, "2025-06-18");
  const { result } = await c.request("tools/list");
  assert.ok(result.tools.length <= 12);
  assert.ok(result.tools.every((t) => t.inputSchema.type === "object" && t.description));
  assert.match((await c.call("browser_snapshot")).text, /browser_open first/);

  await c.call("browser_open", { url: `${site.url}/projects`, task: "Clean up projects" });
  const { text } = await c.call("browser_snapshot");
  const ref = /Delete project" \[(@e\d+)\]/.exec(text)[1];
  const done = await c.call("browser_act", { action: "click", target: ref });
  assert.equal(done.failed, false, done.text);
  await settle();
  assert.deepEqual(site.did("deleted"), [true]);
  assert.equal(c.asked.length, 1);
  assert.match(c.asked[0], /Delete project/);
  assert.match(c.asked[0], /127\.0\.0\.1/);

  // Paying is a new question.
  await c.call("browser_act", { action: "click", target: "#lie" });
  assert.equal(c.asked.length, 2);
  assert.match(c.asked[1], /Next/);

  // Return in a form asks as the button it presses, and sends the form once.
  await c.call("browser_open", { url: `${site.url}/form` });
  await c.call("browser_act", { action: "fill", target: "#name", text: "Ada" });
  await c.call("browser_act", { action: "press", key: "Enter", target: "#name" });
  await settle();
  assert.deepEqual(site.did("submit").map((d) => d.name), ["Ada"]);

  // A question from the page, answered with the person's yes.
  await c.call("browser_open", { url: `${site.url}/dialogs` });
  await c.call("browser_act", { action: "click", target: "#p" });
  const named = await c.call("browser_act", { action: "accept_dialog", text: "Roses" });
  assert.equal(named.failed, false, named.text);
  await settle();
  assert.deepEqual(site.did("prompt"), ["Roses"]);

  const shot = await c.call("browser_screenshot");
  assert.equal(shot.content[1].mimeType, "image/png");
  const password = await c.call("browser_open", { url: `${site.url}/login` }).then(() => c.call("browser_act", { action: "fill", target: "#p", text: "x" }));
  assert.match(password.text, /refused/);

  // A shell cannot reach into this session, or answer for it.
  assert.equal((await runCli(["browser", "snapshot", "--json", "--instance", "mcp-test"], { home })).json.code, "busy");

  // The client goes away: the run is kept, nothing is uploaded.
  assert.equal(await c.end(), 0);
  const run = lastRun();
  assert.equal(run.file.status, "stopped");
  assert.equal(run.file.agent, "test-client");
  assert.equal(run.steps.find((s) => s.target?.includes("Delete project")).confirmed, "yes");
  assert.ok(existsSync(join(run.dir, "recording.webm")));
});

test("anything but a clear yes is a no", async () => {
  const replies = [
    { result: { action: "decline" } }, { result: { action: "cancel" } }, { result: { action: "accept" } },
    { result: { action: "accept", content: { decision: "No" } } }, { result: { action: "accept", content: { decision: true } } },
    { error: { code: -32601, message: "no" } }, { result: null },
  ];
  const before = site.did("deleted").length;
  const c = await connect({ answer: async () => replies.shift() });
  await c.call("browser_open", { url: `${site.url}/projects` });
  while (replies.length) {
    const left = replies.length;
    const r = await c.call("browser_act", { action: "click", target: "#del" });
    assert.match(r.text, /^declined/, `reply ${8 - left}: ${r.text}`);
  }
  await settle();
  assert.equal(site.did("deleted").length, before);
  await c.call("browser_close");
  await c.end();
});

test("a page that changes while the person decides gets nothing", async () => {
  let c;
  const answer = async () => {
    // The button becomes something else while the dialog is up.
    await new Promise((r) => setTimeout(r, 1200));
    return yes();
  };
  c = await connect({ answer });
  await c.call("browser_open", { url: `${site.url}/swap-later` });
  const r = await c.call("browser_act", { action: "click", target: "#b" });
  assert.match(r.text, /^target_changed/);
  // The same for the button behind Return.
  await c.call("browser_open", { url: `${site.url}/swap-submit` });
  assert.match((await c.call("browser_act", { action: "press", key: "Enter", target: "#n" })).text, /^target_changed/);
  await settle();
  assert.deepEqual(site.did("swapped"), []);
  await c.end();
});

test("no dialog in the client and no screen: nobody to ask", async () => {
  const c = await connect({ elicitation: false });
  await c.call("browser_open", { url: `${site.url}/projects` });
  assert.match((await c.call("browser_act", { action: "click", target: "#del" })).text, /^nobody_to_ask/);
  await c.end();
});

test("preview says what would happen and does nothing", async () => {
  const c = await connect({ answer: yes });
  const before = site.events.length;
  await c.call("browser_open", { url: `${site.url}/projects`, mode: "preview" });
  const r = await c.call("browser_act", { action: "click", target: "#del" });
  assert.match(r.text, /Preview, nothing was done.*ask the person first \(delete\)/);
  assert.match((await c.call("browser_act", { action: "click", target: "#open" })).text, /Preview, nothing was done/);
  assert.match((await c.call("browser_open", { url: `${site.url}/login` })).text, /Done/);
  assert.match((await c.call("browser_act", { action: "fill", target: "#u", text: "x" })).text, /Preview/);
  assert.equal((await c.call("browser_get", { what: "value", target: "#u" })).text.split("\n")[1], "");
  await settle();
  assert.equal(site.events.length, before);
  assert.equal(c.asked.length, 0);
  await c.end();
});
