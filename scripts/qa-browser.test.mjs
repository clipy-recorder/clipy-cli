// clipy qa against a real Chrome and local pages: a run is saved, done again,
// and fails when the page is not what it was. What happened is checked on the
// website's side.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { chromeAvailable, runCli, tempHome } from "./browser-helpers.mjs";
import { startSite } from "./browser-site.mjs";

if (!chromeAvailable()) {
  console.log("qa-browser: skipped, no Chrome on this machine");
  process.exit(0);
}

let site;
const home = tempHome();
const INSTANCE = "qa-test";
const dir = join(home, "project-qa");
const b = async (...args) => {
  const r = await runCli(["browser", "--instance", INSTANCE, "--json", ...args], { home });
  assert.ok(r.json?.ok, `${args.join(" ")}: ${r.stdout}\n${r.stderr}`);
  return r.json;
};
const qa = (...args) => runCli(["qa", ...args, "--dir", dir, "--json"], { home });
const run = (...args) => qa("run", "--instance", INSTANCE, "--unattended", "--no-record", "--timeout", "3", ...args);
const write = (name, steps, more = {}) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ clipyQa: 1, name, kind: "browser", baseUrl: site.url, steps, ...more }));
};
const refOf = (snapshot, line) => {
  const found = snapshot.split("\n").filter((l) => l.includes(line) && l.includes("[@e"));
  assert.ok(found.length, `no line with ${line} in\n${snapshot}`);
  return /\[(@e\d+)\]/.exec(found[found.length - 1])[1];
};

before(async () => {
  site = await startSite();
});
after(async () => {
  await runCli(["chrome", "stop", "--instance", INSTANCE], { home });
  await site.close();
});

test("a run by refs and selectors is saved and done again, with its checks", async () => {
  await b("open", `${site.url}/form`, "--task", "Fill in the club form", "--no-record");
  const { snapshot } = await b("snapshot");
  await b("fill", refOf(snapshot, 'textbox "Full name"'), "Ada");
  await b("select", "#color", "Green");
  await b("click", refOf(snapshot, 'textbox "About you"'));
  await b("fill", "#day", "2027-03-04");
  await b("click", "#more");
  await b("check", "--text", "more   DETAILS 1");
  await b("check", "#out");
  await b("check", "#name", "--value", "Ada");
  await b("check", "--text", "Application sent", "--gone");
  await b("check", "--url", `${site.url}/form`);
  const bad = await runCli(["browser", "--instance", INSTANCE, "--json", "check", "--text", "Welcome, Ada", "--timeout", "1"], { home });
  assert.equal(bad.json.code, "check_failed");
  await b("open", `${site.url}/shadow`);
  const shadow = (await b("snapshot")).snapshot;
  await b("click", refOf(shadow, 'button "Press closed"'));
  await b("open", `${site.url}/frames`);
  const frames = (await b("snapshot")).snapshot;
  await b("fill", refOf(frames, 'textbox "Search plants"'), "fern");
  await b("click", refOf(frames, 'button "Look up"'));
  await b("finish", "--no-upload");

  const saved = await qa("save", "--name", "Club form");
  assert.equal(saved.status, 0, saved.stdout);
  const path = join(dir, "club-form.json");
  assert.equal(saved.json.path, path);
  const script = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(script.baseUrl, site.url);
  assert.deepEqual(script.steps.map((s) => s.do), ["open", "fill", "select", "click", "fill", "click", "check", "check", "check", "check", "check", "open", "click", "open", "fill", "click"]);
  assert.deepEqual(script.steps[1], { do: "fill", on: { role: "textbox", name: "Full name" }, text: "${full_name}" });
  // Two frames hold the same field: the script says which.
  assert.equal(script.steps[14].on.nth, 2);
  assert.equal((await qa("save", "--name", "Club form")).json.code, "usage", "a script is not replaced without --force");

  const missing = await run("club-form");
  assert.equal(missing.status, 2);
  assert.match(missing.json.error, /no value for full_name, start_day, full_name_2, search_plants/);

  const did = (what) => site.did(what).length;
  const was = [did("more"), did("shadow"), did("lookup")];
  const again = await run("--set", "full_name=Grace", "--set", "start_day=2027-05-06", "--set", "full_name_2=Grace", "--set", "search_plants=moss");
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(again.json.results[0].steps.every((s) => s.outcome === "passed"), true);
  assert.deepEqual([did("more"), did("shadow"), did("lookup")], was.map((n) => n + 1));
  assert.equal(site.did("lookup").at(-1), "?cross moss");
  assert.doesNotMatch(again.stdout, /Grace|moss/);
  // Nothing it opened is left behind: the one tab is the agent's, with text typed in it.
  const tabs = await fetch(`http://127.0.0.1:${JSON.parse(readFileSync(join(home, ".config/clipy/chrome-for-clipy", INSTANCE, "state.json"), "utf8")).port}/json/list`).then((r) => r.json());
  assert.equal(tabs.filter((t) => t.url.startsWith(site.url)).length, 1, JSON.stringify(tabs.map((t) => t.url)));

  // Run again, the newest run is the script's own. Saving still means the agent's.
  const later = await qa("save", "--name", "later");
  assert.equal(later.json.steps, 16, later.stdout);
});

test("it fails, with the step and a picture, when the page is not what it was", async () => {
  write("wrong", [{ do: "open", url: "/form" }, { do: "check", text: "Join the club" }, { do: "click", on: { role: "button", name: "Show less" } }, { do: "check", text: "never" }]);
  const gone = await run("wrong");
  assert.equal(gone.status, 1);
  const [r] = gone.json.results;
  assert.deepEqual(r.steps.map((s) => s.outcome), ["passed", "passed", "failed", "not_run"]);
  assert.match(r.error, /step 3, Click button "Show less": there is no button "Show less" on the page/);
  assert.ok(existsSync(r.screenshot));

  write("check", [{ do: "open", url: "/form" }, { do: "check", text: "Application sent" }]);
  assert.match((await run("check")).json.results[0].error, /check failed: expected that "Application sent" is shown/);
  write("alike", [{ do: "open", url: "/frames" }, { do: "click", on: { role: "button", name: "Look up" } }]);
  assert.match((await run("alike")).json.results[0].error, /2 controls match/);
  write("any", [{ do: "open", url: "/form" }, { do: "check", on: { role: "button" }, gone: true }]);
  assert.equal((await run("any")).status, 1, "buttons with names are still buttons");
  // Hidden ones first, more than can be looked at, and text a web component shows.
  write("hidden", [{ do: "open", url: "/many" }, { do: "check", on: { css: ".error" }, gone: true }]);
  write("too-many", [{ do: "open", url: "/many" }, { do: "check", on: { css: ".more" }, gone: true }]);
  write("shadow-gone", [{ do: "open", url: "/shadow" }, { do: "check", text: "Press closed", gone: true }]);
  write("shadow-there", [{ do: "open", url: "/shadow" }, { do: "check", text: "Press closed" }, { do: "check", text: "Press open" }]);
  write("typed", [{ do: "open", url: "/form" }, { do: "fill", on: { role: "textbox", name: "Full name" }, text: "Ada" }, { do: "check", text: "Ada" }]);
  const seen = await run("hidden", "too-many", "shadow-gone", "shadow-there", "typed", "--timeout", "1");
  assert.deepEqual(seen.json.results.map((one) => one.outcome), ["failed", "failed", "failed", "passed", "failed"], seen.stdout);
  assert.match(seen.json.results[1].error, /too many to check/);
  // The same script elsewhere, and a page that takes its time.
  write("slow", [{ do: "open", url: "/slow" }, { do: "check", text: "Finally" }, { do: "check", url: "/slow" }]);
  assert.equal((await run("slow")).status, 0);
  assert.equal((await run("slow", "--base-url", site.other)).status, 0);
});

test("a step that needs a yes is not done when nobody is there, and nothing in a script can say yes", async () => {
  write("delete", [{ do: "open", url: "/projects" }, { do: "click", on: { role: "button", name: "Open" } }, { do: "click", on: { role: "button", name: "Delete project" } }]);
  write("clickable", [{ do: "open", url: "/projects" }, { do: "click", on: { role: "clickable", name: "Delete everything" } }]);
  write("submit", [{ do: "open", url: "/form" }, { do: "click", on: { css: "#go" } }]);
  const r = await run("delete", "clickable", "submit");
  assert.equal(r.status, 3, r.stdout);
  assert.equal(r.json.needsPerson, 3);
  assert.match(r.json.results[0].error, /step 3, .*nobody is here to ask/);
  // Without the flag there is no screen here either.
  assert.equal((await qa("run", "delete", "--instance", INSTANCE, "--no-record")).status, 3);
  assert.deepEqual([...site.did("deleted"), ...site.did("deleted-all"), ...site.did("submit")], []);
  assert.equal(site.did("open").length, 2);
});

test("passwords are not typed or read, and a sign-in waits for a person", async () => {
  write("password", [{ do: "open", url: "/login" }, { do: "fill", on: { role: "textbox", name: "Password" }, text: "guess" }]);
  write("read", [{ do: "open", url: "/login" }, { do: "check", on: { role: "textbox", name: "Password" }, value: "correct-horse-battery" }]);
  write("signin", [{ do: "open", url: "/login" }, { do: "signin" }]);
  write("signed-in", [{ do: "open", url: "/" }, { do: "signin" }, { do: "check", text: "Garden club" }]);
  const r = await run("password", "read", "signin", "signed-in");
  assert.deepEqual(r.json.results.map((one) => one.outcome), ["failed", "failed", "needs_person", "passed"], r.stdout);
  assert.match(r.json.results[1].error, /never reads a password/);
  assert.match(r.json.results[2].error, /Run it once with the person/);
  assert.equal(site.did("password-typed").length, 0);
});

test("tabs, history, keys and questions from the page", async () => {
  await b("open", site.url, "--task", "Look around", "--no-record", "--keep-text");
  await b("click", 'a[target="_blank"]:not([rel])');
  await b("fill", "#name", "Ada");
  await b("press", "Tab");
  await b("tabs", "switch", "t1");
  await b("check", "--text", "Garden club");
  await b("open", `${site.url}/dialogs`);
  await b("click", "#p");
  await b("check", "--text", "New name");
  await b("dialog", "dismiss");
  await b("check", "--text", "name null");
  await b("back");
  await b("check", "--url", "*/");
  await b("finish", "--no-upload");
  const saved = await qa("save", "--name", "around", "--check", "Welcome to the garden club");
  assert.equal(saved.status, 0, saved.stdout);
  assert.deepEqual(saved.json.warnings, []);
  const r = await run("around");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(site.did("prompt").length, 2);
});

test("two options with one name, and a page that cannot be read yet is not a page without the words", async () => {
  await b("open", `${site.url}/twins`, "--task", "Pick a size", "--no-record");
  await b("select", "#s", "b");
  await b("select", "#s", "Other");
  await b("finish", "--no-upload");
  assert.equal((await qa("save", "--name", "twins")).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "twins.json"), "utf8")).steps.slice(1).map((s) => s.options), [["b"], ["Other"]]);
  assert.equal((await run("twins")).status, 0);
  assert.deepEqual(site.did("size"), ["b", "c", "b", "c"]);

  await b("open", `${site.url}/twins`, "--task", "Wait", "--no-record");
  await b("click", "#add");
  await new Promise((done) => setTimeout(done, 300));
  const early = await runCli(["browser", "--instance", INSTANCE, "--json", "check", "--text", "Still here", "--gone", "--timeout", "1"], { home });
  assert.equal(early.json.code, "check_failed", early.stdout);
  assert.match(early.json.error, /could not be read/);
  await b("finish", "--no-upload");
});

test("the recording: made here with --local, with the result in it", async () => {
  write("video", [{ do: "open", url: "/form" }, { do: "click", on: { role: "button", name: "Show more" } }, { do: "check", text: "More details 1" }]);
  const r = await qa("run", "video", "--instance", INSTANCE, "--unattended", "--no-upload");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [one] = r.json.results;
  const file = JSON.parse(readFileSync(join(one.runDir, "run.json"), "utf8"));
  assert.ok(existsSync(join(one.runDir, file.video)));
  assert.match(readFileSync(join(one.runDir, "steps.jsonl"), "utf8"), /QA script passed: 3 of 3 steps/);
  // Not signed in: the test still passed, and the report says what was not saved.
  const up = await qa("run", "video", "--instance", INSTANCE, "--unattended");
  assert.equal(up.status, 0, up.stdout);
  assert.ok(up.json.results[0].recordingNote);
});

test("the list, and wrong commands", async () => {
  writeFileSync(join(dir, "zz-broken.json"), "{");
  const { json } = await qa("list");
  assert.ok(json.scripts.some((s) => s.name === "around" && s.checks === 5));
  assert.match(json.scripts.at(-1).error, /not valid JSON/);
  assert.equal((await run()).status, 2, "a broken script stops the run before it starts");
  assert.equal((await run("nothing")).status, 2);
  assert.equal((await run("video", "--set", "x=1")).status, 2);
  assert.equal((await run("video", "--yes")).status, 2);
  assert.equal((await runCli(["qa", "--help"], { home })).status, 0);
});
