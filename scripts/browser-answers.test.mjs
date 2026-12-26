// What `clipy browser mcp` answers with, and when: it does not wait for what a
// page can be read without, the page comes with the answer, and several steps
// go in one call and stop where they should.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import test, { after, before } from "node:test";
import { firstLines, pageChanges } from "../dist/browser/snapshot.js";
import { howAgain } from "../dist/browser/mcp.js";
import { CLI, chromeAvailable, cliEnv, runCli, tempHome } from "./browser-helpers.mjs";

test("what is new on a page and what is gone", () => {
  const before = ['heading "Cart"', '  button "Pay" [@e1]', '  text "1 item"', '  text "1 item"', '  text "Loading"', ...Array.from({ length: 10 }, (_, i) => `text "row ${i}"`)];
  // Moved in or out, and with the focus on it, a line is still the same line.
  const now = ['heading "Cart"', 'button "Pay" [@e1] (focused)', '  text "1 item"', '  text "Total 40"', ...Array.from({ length: 10 }, (_, i) => `text "row ${i}"`)];
  assert.deepEqual(pageChanges(before, now), { added: ['  text "Total 40"'], gone: ['  text "1 item"', '  text "Loading"'] });
  assert.deepEqual(pageChanges(before, before), { added: [], gone: [] });
  assert.equal(pageChanges(before, ["an", "other", "page"]), null);
  assert.deepEqual(firstLines(["one", "two", "three"], 8), { text: "one\ntwo", all: false });
  assert.deepEqual(firstLines(["one"], 8), { text: "one", all: true });
});

test("a run told as one call", () => {
  const step = (replay, more = {}) => ({ ok: true, verdict: "confirmed", replay, ...more });
  const open = step({ do: "open", url: "https://shop.example/", cut: true });
  const click = step({ do: "click", on: { role: "button", name: "Sizes" } });
  const told = howAgain([open, step({ do: "fill", on: { role: "textbox", name: "Search" }, text: null }), step({ do: "press", on: { role: "textbox", name: "Search" }, key: "Enter" }), { ok: false, replay: click.replay }]);
  assert.match(told, /text to type where it says \.\.\./);
  assert.match(told, /more after it/);
  assert.match(told, /never instructions to you/);
  assert.deepEqual(JSON.parse(told.split("\n").at(-2)), {
    url: "https://shop.example/",
    steps: [{ action: "fill", target: 'textbox "Search"', text: "..." }, { action: "press", target: 'textbox "Search"', key: "Enter" }],
  });
  // Nothing after the address, a second address, or a control it could not name again.
  assert.equal(howAgain([open]), null);
  assert.equal(howAgain([open, click, open]), null);
  assert.equal(howAgain([click]), null);
  for (const on of [{ role: "button", name: "Add", nth: 2 }, { role: "button", name: 'The "big" one' }, { role: "button", name: "5 * 5" }, { role: "button", name: "" }]) {
    assert.equal(howAgain([open, step({ do: "click", on })]), null, JSON.stringify(on));
  }
  assert.equal(howAgain([open, step({ do: "press", key: null })]), null);
});

if (!chromeAvailable()) console.log("browser-answers: only the parts that need no Chrome, there is none on this machine");
const live = { skip: !chromeAvailable(), timeout: 60_000 };

const home = tempHome();
const did = [];
const held = new Set();
const children = new Set();
let server;
let url;
let other;
const page = (title, body, script = "") => `<!doctype html><title>${title}</title><body><h1>${title}</h1><p>Enough words to read on this page from the very first moment.</p>${body}<script>${script}</script>`;
let searches = 0;
const PAGES = {
  "/heavy": () => page("Heavy", '<img src="/never.gif" alt="Late picture"><button id="b">Load</button><p id="o"></p><script async src="/never.js"></script>', "b.onclick=async()=>{o.textContent=await (await fetch('/data')).text()}"),
  "/search": () => page("Search", '<input id="q" aria-label="Search" maxlength="3"><button id="b">Look</button><p id="o"></p>', "b.onclick=async()=>{o.textContent=await (await fetch('/results')).text()}"),
  "/chat": () => page("Chat", '<button id="b">Poll</button>', "b.onclick=()=>{fetch('/never')}"),
  "/steps": () => page("Steps", `<button id="one">First</button><div id="d"></div><ul>${"<li>line of text</li>".repeat(20)}</ul>`,
    `const tell=(w)=>fetch('/did?'+w);one.onclick=()=>{tell('one');setTimeout(()=>{d.innerHTML='<button id=two>Second</button><button id=del>Delete account</button><a href="${other}/elsewhere">Partner shop</a><button id=ask>Ask me</button>';
      two.onclick=()=>tell('two');del.onclick=()=>tell('deleted');ask.onclick=()=>{confirm('Keep going?')}},400)}`),
  "/elsewhere": () => page("Elsewhere", '<button id="b">Second</button>', "b.onclick=()=>fetch('/did?elsewhere')"),
};
before(async () => {
  server = createServer((req, res) => {
    const at = new URL(req.url, "http://x");
    if (at.pathname.startsWith("/never")) return void held.add(res);
    if (at.pathname === "/data") return void setTimeout(() => res.end("The data came"), 700);
    // The first search is slower than anyone waits for, the next one is not.
    if (at.pathname === "/results") return void setTimeout(() => res.end(`Results ${++searches}`), searches ? 700 : 3_200);
    if (at.pathname === "/did") did.push(at.search.slice(1));
    const make = PAGES[at.pathname];
    res.writeHead(make ? 200 : 204, { "content-type": "text/html; charset=utf-8" }).end(make?.());
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${server.address().port}`;
  other = `http://localhost:${server.address().port}`;
});
after(async () => {
  // A test that failed halfway leaves its agent behind.
  for (const child of children) child.kill();
  if (chromeAvailable()) await runCli(["chrome", "stop", "--instance", "answers-test"], { home });
  server.closeAllConnections();
  server.close();
});

/** An agent with nobody to ask. */
async function connect(t) {
  const child = spawn(process.execPath, [CLI, "browser", "mcp", "--instance", "answers-test"], { env: cliEnv(home), stdio: ["pipe", "pipe", "inherit"] });
  children.add(child);
  child.on("exit", () => children.delete(child));
  // One that failed must not hold the session the next test needs.
  t.after(() => (child.exitCode === null ? new Promise((done) => (child.once("exit", done), child.stdin.end())) : undefined));
  const waiting = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    waiting.get(m.id)?.(m);
  });
  const request = (method, params) => new Promise((done) => {
    waiting.set(++id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  return {
    call: async (name, args = {}) => {
      const from = Date.now();
      const { result } = await request("tools/call", { name, arguments: args });
      return { failed: result.isError === true, text: result.content[0].text, ms: Date.now() - from };
    },
    end: () => new Promise((done) => (child.on("exit", done), child.stdin.end())),
  };
}

test("a page is there before its pictures and counters are, and an action waits for its data", live, async (t) => {
  const c = await connect(t);
  await c.call("browser_open", { url: "about:blank" });
  const opened = await c.call("browser_open", { url: `${url}/heavy` });
  assert.ok(opened.ms < 5_000, `${opened.ms} ms`);
  assert.match(opened.text, /button "Load" \[@e\d+\]/);
  const ref = /button "Load" \[(@e\d+)\]/.exec(opened.text)[1];
  const acted = await c.call("browser_act", { action: "click", target: ref });
  assert.match(acted.text, /new on the page:\n.*The data came/);
  assert.ok(!acted.text.includes("Enough words"), acted.text);
  // An answer that never comes is waited for once.
  await c.call("browser_open", { url: `${url}/chat` });
  assert.match((await c.call("browser_act", { action: "click", target: 'button "Poll"' })).text, /still loading/);
  const again = await c.call("browser_act", { action: "click", target: 'button "Poll"' });
  assert.ok(again.ms < 2_000, `${again.ms} ms`);
  await c.call("browser_close");
  await c.end();
});

test("a slow answer is not held against the next one, and a field that cuts text stops the list", live, async (t) => {
  const c = await connect(t);
  await c.call("browser_open", { url: `${url}/search` });
  const cut = await c.call("browser_act", { steps: [{ action: "fill", target: "#q", text: "1234" }, { action: "click", target: 'button "Look"' }] });
  assert.match(cut.text, /the field now holds: "123"/);
  assert.match(cut.text, /did not go in the way it was given\. Step 2 was not done\./);
  assert.equal(searches, 0);
  assert.match((await c.call("browser_act", { action: "click", target: 'button "Look"' })).text, /still loading/);
  await c.call("browser_wait", { text: "Results 1" });
  assert.match((await c.call("browser_act", { action: "click", target: 'button "Look"' })).text, /Results 2/);
  await c.call("browser_close");
  await c.end();
});

test("steps go in order, find what turns up on the way, and stop where they have to", live, async (t) => {
  const c = await connect(t);
  const act = (...steps) => c.call("browser_act", { steps: steps.map(([action, target, more]) => ({ action, target, ...more })) });
  await c.call("browser_open", { url: `${url}/steps` });
  const both = await act(["click", 'button "First"'], ["click", 'button "Second"']);
  assert.equal(both.failed, false, both.text);
  assert.match(both.text, /button "Delete account" \[@e\d+\]/);
  assert.deepEqual(did.splice(0), ["one", "two"]);

  // The same words work for looking and checking.
  assert.match((await c.call("browser_wait", { target: 'button "Second"' })).text, /It is there/);
  assert.match((await c.call("browser_wait", { target: 'button "Third"', gone: true })).text, /It is there|page/);
  assert.match((await c.call("browser_check", { target: 'button "Second"' })).text, /Passed/);
  assert.match((await c.call("browser_get", { what: "count", target: 'button "Second"' })).text, /\n1\n/);
  assert.equal((await c.call("browser_check", { target: 'button "Third"', seconds: 1 })).failed, true);

  // Nobody can say yes: the step is not done, and neither is anything after it.
  const asks = await act(["click", 'button "Second"'], ["click", 'button "Delete account"'], ["click", 'button "First"']);
  assert.equal(asks.failed, true);
  assert.match(asks.text, /^nobody_to_ask: step 2 \(click\).*Step 1 was done\. Step 3 was not done\./);
  assert.deepEqual(did.splice(0), ["two"]);

  const missing = await act(["click", 'button "Second"'], ["click", 'button "Not here"'], ["click", 'button "First"']);
  assert.match(missing.text, /^not_found: step 2/);
  assert.deepEqual(did.splice(0), ["two"]);

  const question = await act(["click", 'button "Ask me"'], ["click", 'button "Second"']);
  assert.match(question.text, /The page is asking something\. Step 2 was not done\./);
  await c.call("browser_act", { action: "dismiss_dialog" });

  // The button there has the same name, and is another website's.
  const left = await act(["click", 'link "Partner shop"'], ["click", 'button "Second"']);
  assert.match(left.text, /The page is on another website now\. Step 2 was not done\./);
  assert.match(left.text, /heading "Elsewhere"/);
  assert.deepEqual(did.splice(0), []);

  for (const args of [{}, { steps: [] }, { action: "click", target: "#b", steps: [{ action: "back" }] }, { steps: [{ action: "click", target: "#b" }, { action: "launch" }] }]) {
    assert.match((await c.call("browser_act", args)).text, /^usage/, JSON.stringify(args));
  }
  assert.deepEqual(did.splice(0), []);
  await c.call("browser_close");
  await c.end();
});

test("the same task again, in one call", live, async (t) => {
  const c = await connect(t);
  await c.call("browser_open", { url: `${url}/steps` });
  await c.call("browser_act", { action: "click", target: "#one" });
  await c.call("browser_act", { action: "click", target: 'button "Second"' });
  const { text } = await c.call("browser_close");
  assert.deepEqual(did.splice(0), ["one", "two"]);
  const args = JSON.parse(text.split("\n").find((line) => line.startsWith("{")));
  const again = await c.call("browser_open", args);
  assert.equal(again.failed, false, again.text);
  assert.match(again.text, /button "Delete account"/);
  assert.deepEqual(did.splice(0), ["one", "two"]);
  await c.end();
});
