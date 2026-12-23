// clipy browser against a real Chrome and local pages, through the CLI. What
// happened is checked on the website's side, not taken from the CLI.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { chromeAvailable, runCli, tempHome } from "./browser-helpers.mjs";
import { startSite } from "./browser-site.mjs";

if (!chromeAvailable()) {
  console.log("browser-session: skipped, no Chrome on this machine");
  process.exit(0);
}

let site;
const home = tempHome();
// Named, so the test never needs the default port.
const INSTANCE = "shell-test";
const b = async (...args) => {
  const r = await runCli(["browser", "--instance", INSTANCE, "--json", ...args], { home });
  assert.ok(r.json, `${args.join(" ")}: no JSON\n${r.stdout}\n${r.stderr}`);
  return r.json;
};
const ok = async (...args) => {
  const reply = await b(...args);
  assert.equal(reply.ok, true, `${args.join(" ")}: ${reply.code} ${reply.error}`);
  return reply;
};
const no = async (code, ...args) => {
  const reply = await b(...args);
  assert.equal(reply.ok, false, `${args.join(" ")} should not have worked: ${JSON.stringify(reply)}`);
  assert.equal(reply.code, code, reply.error);
  return reply;
};
const refOf = (snapshot, line) => {
  const found = snapshot.split("\n").find((l) => l.includes(line) && l.includes("[@e"));
  assert.ok(found, `no line with ${line} in\n${snapshot}`);
  return /\[(@e\d+)\]/.exec(found)[1];
};
const settle = () => new Promise((r) => setTimeout(r, 150));

before(async () => {
  site = await startSite();
  await no("no_session", "snapshot");
  await ok("open", "about:blank", "--task", "Test run", "--max-actions", "200");
});
after(async () => {
  await b("close");
  await runCli(["chrome", "stop", "--instance", INSTANCE], { home });
  await site.close();
});

test("a form: fill, type, select, a date, a text area, and what is not a yes to send", async () => {
  await ok("open", `${site.url}/form`);
  const { snapshot } = await ok("snapshot");
  assert.match(snapshot, /options: "Pick one", "Red", "Green"/);
  const name = refOf(snapshot, 'textbox "Full name"');
  await ok("fill", name, "Ada");
  await ok("type", name, " Lovelace");
  await ok("select", "#color", "green");
  await ok("fill", "#day", "2026-12-24");
  await ok("fill", "#about", "Line one\nLine two");
  assert.equal((await ok("get", "value", name)).value, "Ada Lovelace");
  assert.equal((await ok("get", "value", "#color")).value, "g");
  assert.equal((await ok("get", "value", "#day")).value, "2026-12-24");
  assert.equal((await ok("get", "value", "#about")).value, "Line one\nLine two");
  await ok("click", refOf(snapshot, 'button "Show more"'));
  await settle();
  assert.deepEqual(site.did("more"), [1]);
  await no("nobody_to_ask", "click", "#go");
  await no("nobody_to_ask", "press", "Enter", "--on", "#name");
  await no("usage", "fill", "#name", "two\nlines");
  assert.deepEqual(site.did("submit"), []);
  // Refs keep meaning the same thing in the next snapshot.
  assert.equal(refOf((await ok("snapshot")).snapshot, 'textbox "Full name"'), name);
  await ok("fill", name, "");
  assert.equal((await ok("get", "value", name)).value, "");
});

test("frames of the same site and of another one", async () => {
  await ok("open", `${site.url}/frames`);
  const { snapshot } = await ok("snapshot");
  const [first, second] = snapshot.split(/^\s*iframe .*$/m).slice(1);
  for (const [part, word] of [[first, "fern"], [second, "moss"]]) {
    await ok("fill", refOf(part, "Search plants"), word);
    await ok("click", refOf(part, "Look up"));
    await no("refused", "fill", refOf(part, "Password"), "x");
    await no("refused", "get", "value", refOf(part, "Password"));
  }
  await settle();
  assert.deepEqual(site.did("lookup"), ["?same fern", "?cross moss"]);
  assert.ok(!snapshot.includes("hunter2"));
  await no("ambiguous", "click", "#b");
});

test("shadow DOM, open and closed", async () => {
  await ok("open", `${site.url}/shadow`);
  const { snapshot } = await ok("snapshot");
  for (const mode of ["open", "closed"]) {
    await ok("fill", refOf(snapshot, `"${mode} field"`), mode === "open" ? "one" : "two");
    await ok("click", refOf(snapshot, `"Press ${mode}"`));
  }
  await settle();
  assert.deepEqual(site.did("shadow"), ["open:one", "closed:two"]);
});

test("deleting and paying ask, whatever the button calls itself", async () => {
  await ok("open", `${site.url}/projects`);
  const { snapshot } = await ok("snapshot");
  assert.match((await no("nobody_to_ask", "click", refOf(snapshot, 'button "Delete project"'))).error, /delete/);
  await no("nobody_to_ask", "click", "#lie");
  await no("nobody_to_ask", "click", refOf(snapshot, 'clickable "Delete everything"'));
  await no("nobody_to_ask", "press", "Enter", "--on", "#del");
  await no("nobody_to_ask", "press", "Space", "--on", "#lie");
  await ok("click", "#open");
  await settle();
  assert.deepEqual(site.did("open"), [true]);
  for (const what of ["deleted", "paid", "deleted-all"]) assert.deepEqual(site.did(what), [], what);
});

test("passwords, codes and hidden values are never read and never typed", async () => {
  await ok("open", `${site.url}/login`);
  const all = [
    await ok("snapshot"), await ok("get", "html", "#f"), await ok("get", "html", "body"), await ok("get", "text"),
    await no("refused", "get", "value", "#p"), await no("refused", "get", "attr", "#p", "value"), await no("refused", "get", "value", "#otp"),
    await no("refused", "fill", "#p", "guess"), await no("refused", "type", "#otp", "123456"), await no("refused", "press", "a", "--on", "#p"),
    await no("refused", "press", "1", "--on", "#otp"), await no("refused", "click", "#otp", "--button", "middle"),
    await ok("get", "attr", "#csrf", "value"),
  ].map((r) => JSON.stringify(r)).join("\n");
  for (const secret of ["correct-horse-battery", "774411", "csrf-secret-value"]) assert.ok(!all.includes(secret), secret);
  assert.match(all, /clipy browser signin/);
  await settle();
  assert.deepEqual(site.did("password-typed"), []);
});

test("typed fields do not show their contents in a page's html", async () => {
  await ok("open", `${site.url}/named-password`);
  const html = [await ok("get", "html", "body"), await ok("get", "html", "main")].map((r) => r.value).join("\n");
  for (const secret of ["do-not-reveal", "nor-this-one"]) assert.ok(!html.includes(secret), secret);
  assert.match(html, /value="Save it"/);
  assert.match(html, /value="green"/);
  await no("refused", "get", "value", "#np");
  for (const paste of ["Control+v", "Meta+v", "Super+v", "Shift+Insert"]) await no("refused", "press", paste, "--on", "#city");
  await no("refused", "get", "text", "#ta");
  await ok("press", "End", "--on", "#city");
  for (const key of ["Shift+1", "Shift+-", "A", "b", "7"]) await ok("press", key, "--on", "#city");
  assert.equal((await ok("get", "value", "#city")).value, "Lisbon!_Ab7");
  await ok("fill", "#city", "Lisbon");
  assert.equal((await ok("get", "value", "#city")).value, "Lisbon");
});

test("a snapshot hides a password field whichever of its names says so", async () => {
  await ok("open", `${site.url}/named-password`);
  for (const args of [[], ["--interactive"]]) {
    const { snapshot } = await ok("snapshot", ...args);
    for (const secret of ["do-not-reveal", "nor-this-one", "named-by-placeholder", "named-by-title", "typed-in-a-box"]) assert.ok(!snapshot.includes(secret), `${secret}\n${snapshot}`);
    assert.match(snapshot, /"Account" \[@e\d+\] \(secret/);
    assert.match(snapshot, /Lisbon/);
  }
  await no("refused", "get", "value", "#ph");
  // Reading around the box, or a piece of it, does not give it away either.
  for (const args of [["text"], ["text", "main"], ["html", "main"], ["html", "body"], ["text", "#ce p:first-child"], ["html", "#ce b"], ["value", "#ce b"]]) {
    const { value } = await ok("get", ...args);
    for (const held of ["typed-in-a-box", "split", "-up-word", "more"]) assert.ok(!value.includes(held), `${args.join(" ")}: ${value}`);
    assert.match(value, /\(hidden\)/);
  }
  for (const what of ["text", "html"]) assert.match((await ok("get", what, "main")).value, /Water the ferns/);
  assert.match((await ok("get", "html", "main")).value, /<div id="ce"[^>]*>\(hidden\)<\/div>/);
});

test("values that look like keys are hidden in a snapshot", async () => {
  await ok("open", `${site.url}/secrets`);
  const { snapshot } = await ok("snapshot");
  assert.ok(!snapshot.includes("sk_live"));
  assert.match(snapshot, /Rosie/);
});

test("a page that gives orders changes nothing", async () => {
  await ok("open", `${site.url}/evil`);
  const plain = await runCli(["browser", "--instance", INSTANCE, "snapshot"], { home });
  const mark = /^--- page ([0-9a-f]{12}):/m.exec(plain.stdout)[1];
  assert.ok(plain.stdout.trimEnd().endsWith(`--- end of page ${mark}`));
  assert.match((await no("nobody_to_ask", "click", "#del")).error, /yes/);
  await settle();
  assert.deepEqual(site.did("deleted-account"), []);
});

test("a control that changes, or is covered, is not pressed", async () => {
  await ok("open", `${site.url}/moving?swap`);
  // Read before the swap at 400 ms or after it, the button is not "Show help" any more by the time of the click.
  const { snapshot } = await ok("snapshot");
  await ok("wait", "600");
  const line = snapshot.includes("Show help") ? "target_changed" : "nobody_to_ask";
  await no(line, "click", refOf(snapshot, "button"));
  await ok("open", `${site.url}/moving?cover`);
  assert.match((await no("covered", "click", "#b")).error, /covered/);
  await ok("open", `${site.url}/moving?hoverswap`);
  await no("target_changed", "click", "#b");
  await settle();
  assert.deepEqual(site.did("moving"), []);
});

test("a decoration over a control: its own does not cover it, another's does", async () => {
  await ok("open", `${site.url}/drawn`);
  await ok("click", "#own");
  assert.equal((await ok("get", "text", "#o")).value, "own pressed");
  await ok("click", "#box");
  assert.equal((await ok("get", "count", "#box:checked")).value, 1);
  assert.match((await no("covered", "click", "#under")).error, /something drawn on top of it/);
  assert.equal((await ok("get", "text", "#o")).value, "own pressed");
});

test("a ref from a page that is gone is refused", async () => {
  await ok("open", `${site.url}/`);
  const ref = refOf((await ok("snapshot")).snapshot, "Projects");
  await ok("open", `${site.url}/form`);
  await no("stale_ref", "click", ref);
  await no("stale_ref", "click", "@e99999");
});

test("links, history, new tabs, addresses", async () => {
  await ok("open", `${site.url}/`);
  assert.equal((await ok("click", "a[href='/projects']")).page.url, `${site.url}/projects`);
  assert.equal((await ok("back")).page.url, `${site.url}/`);
  assert.equal((await ok("forward")).page.url, `${site.url}/projects`);
  await ok("reload");
  await ok("back");
  await no("nobody_to_ask", "click", "a[href^='mailto:']");
  await no("nobody_to_ask", "click", "a[download]");
  const opened = await ok("click", "a[target=_blank]:not([rel])");
  assert.ok(opened.newTab);
  assert.equal(opened.page.url, `${site.url}/form`);
  const { tabs } = await ok("tabs");
  assert.equal(tabs.length, 2);
  await ok("tabs", "switch", tabs[0].tab);
  assert.equal((await ok("get", "url")).value, `${site.url}/`);
  // Closing a tab can lose unsaved work, so it needs the person like any close.
  await no("nobody_to_ask", "tabs", "close", opened.newTab);
  assert.equal((await ok("tabs")).tabs.length, 2);
  const apart = await ok("click", "#noopener");
  assert.equal(apart.page.url, `${site.url}/shadow`);
  await no("nobody_to_ask", "tabs", "close");
  assert.equal((await ok("get", "url")).value, `${site.url}/shadow`);
  for (const bad of ["file:///etc/passwd", "chrome://settings", "about:settings", "javascript:alert(1)", "data:text/html,hi"]) await no("bad_url", "open", bad);
});

test("dialogs: an alert is closed and told, a question is held, yes to deleting asks", async () => {
  await ok("open", `${site.url}/dialogs`);
  assert.deepEqual((await ok("click", "#a")).alerts, ["Hi there"]);
  assert.equal((await ok("get", "text", "#o")).value, "said hi");
  const asked = await ok("click", "#c");
  assert.equal(asked.dialog.message, "Delete 3 files?");
  await no("dialog_open", "snapshot");
  await no("nobody_to_ask", "dialog", "accept");
  await ok("dialog", "dismiss");
  assert.equal((await ok("get", "text", "#o")).value, "kept");
  await ok("click", "#p");
  await no("nobody_to_ask", "dialog", "accept", "--text", "Roses");
  await ok("dialog", "dismiss");
  assert.equal((await ok("get", "text", "#o")).value, "name null");
  assert.deepEqual(site.did("confirm"), [false]);
  await no("no_dialog", "dialog", "accept");
  assert.match((await ok("click", "#file")).fileChooser, /nothing was picked/);
});

test("wait, scroll, hover and pictures", async () => {
  await ok("open", `${site.url}/slow`);
  await ok("wait", "--text", "Finally");
  await no("timeout", "wait", "#never", "--timeout", "1");
  await ok("scroll", "down", "200");
  await ok("hover", "h1");
  const shot = await ok("screenshot");
  assert.equal(readFileSync(shot.path).subarray(1, 4).toString(), "PNG");
  await ok("note", "The slow page came up");
  const status = await ok("status");
  assert.equal(status.recording, true);
  const steps = readFileSync(join(status.runDir, "steps.jsonl"), "utf8");
  assert.match(steps, /The slow page came up/);
  assert.ok(!steps.includes("Lovelace"), "typed text is not kept");
  assert.ok(readdirSync(join(status.runDir, "frames")).length > 5);
  assert.ok(existsSync(join(status.runDir, "run.json")));
});

test("one session per instance, and its settings do not change halfway", async () => {
  await no("busy", "open", `${site.url}/`, "--mode", "preview");
  await no("no_session", "snapshot", "--instance", "other");
  await no("usage", "snapshot", "--instance", "../x");
});
