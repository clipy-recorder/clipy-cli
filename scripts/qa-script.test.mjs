// QA scripts as files: what a run turns into, what a script may say, and how
// its values are filled in. No browser needed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Run } from "../dist/act/run.js";
import { changeWords, readResults, renderQaMarkdown } from "../dist/qa/report.js";
import { byName, describeQaStep, fromRun, nameMatches, parseScript, readySteps, screenOf, ScriptError, slug } from "../dist/qa/script.js";

const root = mkdtempSync(join(tmpdir(), "clipy-qa-script-"));
test.after(() => rmSync(root, { recursive: true, force: true }));

const makeRun = (keepText = false, kind = "browser") => {
  const run = Run.create({ kind, task: "Join the club", mode: "background", title: "Join the club", keepText, root });
  run.note("I will fill in the form");
  const act = (action, replay, more = {}) => run.step({ action, target: null, ok: true, verdict: "confirmed", replay, ...more });
  act({ type: "navigate", url: "http://site.test/form?token=abc" }, { do: "open", url: "http://site.test/form?token=abc" });
  act({ type: "type", text: "Ada" }, { do: "fill", on: { role: "textbox", name: "Full name" }, text: "Ada" });
  act({ type: "type", text: "Costs ${price} $5" }, { do: "fill", on: { role: "textbox", name: "Full name" }, text: "Costs ${price} $5" });
  act({ type: "click" }, { do: "click", on: { role: "button", name: "Wrong" } }, { ok: false, verdict: "failed" });
  act({ type: "key", keys: "x" }, { do: "press", key: "x" });
  act({ type: "check" }, { do: "check", on: { role: "textbox", name: "Full name" }, value: "Ada" });
  return run;
};

test("a run becomes a script: no failed step, no note, and typed text only when it was kept", () => {
  const run = makeRun();
  run.finish("done");
  const log = readFileSync(join(run.dir, "steps.jsonl"), "utf8");
  assert.doesNotMatch(log, /Ada|token=abc|Costs/);
  const { script, warnings } = fromRun(run.file, run.steps);
  assert.equal(script.name, "join-the-club");
  assert.equal(script.baseUrl, "http://site.test");
  assert.deepEqual(script.steps, [
    { do: "open", url: "/form" },
    { do: "fill", on: { role: "textbox", name: "Full name" }, text: "${full_name}" },
    { do: "fill", on: { role: "textbox", name: "Full name" }, text: "${full_name_2}" },
    { do: "press", key: "${key}" },
    { do: "check", on: { role: "textbox", name: "Full name" }, value: "${full_name_3}" },
  ]);
  assert.deepEqual(script.vars, { full_name: null, full_name_2: null, key: null, full_name_3: null });
  assert.match(warnings.join("\n"), /after the \? or #/);
  assert.match(warnings.join("\n"), /--set full_name=/);
  assert.doesNotMatch(warnings.join("\n"), /Nothing in it is checked/);

  const kept = makeRun(true);
  kept.finish("done");
  const full = fromRun(kept.file, kept.steps).script;
  assert.equal(full.vars, undefined);
  assert.equal(full.steps[0].url, "/form?token=abc");
  // Text that looks like a variable is still the text.
  const steps = readySteps(parseScript(JSON.stringify(full), "x"));
  assert.equal(steps[1].text, "Ada");
  assert.equal(steps[2].text, "Costs ${price} $5");
});

test("a run that is not over, did nothing or cannot be repeated says so", () => {
  const run = makeRun();
  assert.throws(() => fromRun(run.file, run.steps), /not ended/);
  const empty = Run.create({ kind: "browser", task: "Look", mode: "background", root });
  empty.note("only looked");
  empty.finish("done");
  assert.throws(() => fromRun(empty.file, empty.steps), /nothing was done/);
  const drag = Run.create({ kind: "do", task: "Move it", mode: "drive", root });
  drag.step({ action: { type: "drag" }, target: { app: "Paint" }, ok: true, verdict: "unverifiable" });
  drag.finish("stopped");
  const { script, warnings } = fromRun(drag.file, drag.steps);
  assert.equal(script.steps[0].do, "todo");
  assert.match(warnings.join("\n"), /cannot be repeated.*\n.*ended early.*\n.*--mode drive.*\n.*Nothing in it is checked/s);
  assert.throws(() => readySteps(script), /step 1 still has to be written/);
});

test("a script says what is wrong with it, by step", () => {
  const make = (steps, more = {}) => JSON.stringify({ clipyQa: 1, name: "a", kind: "browser", steps, ...more });
  const wrong = (steps, why, more) => assert.throws(() => parseScript(make(steps, more), "qa/a.json"), (e) => e instanceof ScriptError && why.test(e.message) && e.message.startsWith("qa/a.json: "));
  assert.equal(parseScript(make([{ do: "reload" }]), "x").title, "a");
  assert.throws(() => parseScript("{", "x"), /not valid JSON/);
  assert.throws(() => parseScript("{}", "x"), /not a Clipy QA script/);
  wrong([], /"steps" is empty/);
  wrong([{ do: "reload" }, { do: "approve" }], /step 2: there is no step called "approve"/);
  wrong([{ do: "click", on: { name: "A" }, confirmed: true }], /no field called "confirmed"/);
  wrong([{ do: "click", on: { nth: 1 } }], /"on" is not right/);
  wrong([{ do: "click" }], /step 1 \(click\): needs "on"/);
  wrong([{ do: "check" }], /needs one of/);
  wrong([{ do: "check", text: "a", url: "*b" }], /needs one of/);
  wrong([{ do: "dialog" }], /"accept"/);
  wrong([{ do: "fill", on: { name: "A" }, text: "a" }], /browser scripts only/, { kind: "computer" });
  wrong([{ do: "scroll", at: { x: 30, y: 0.5 } }], /"at" is not right/, { kind: "computer" });
  wrong([{ do: "scroll", at: { x: 0.1, y: 0.5 } }], /scrolling in a computer script/);
  wrong([{ do: "reload" }], /"baseUrl"/, { baseUrl: "ftp://x" });
  wrong([{ do: "reload" }], /"vars"/, { vars: { a: 1 } });
});

test("values come from --set, then the environment, then the script, and all missing ones are named", () => {
  const script = parseScript(JSON.stringify({
    clipyQa: 1, name: "a", kind: "browser", baseUrl: "https://site.test/app/", vars: { who: "Ada", code: null, "first-name": null },
    steps: [{ do: "open", url: "/x" }, { do: "check", text: "Hi ${who} ${code}" }, { do: "check", url: "/done*" }, { do: "check", text: "${first-name}" }],
  }), "x");
  assert.throws(() => readySteps(script), /no value for code, first-name/);
  const env = { CLIPY_QA_WHO: "Grace", CLIPY_QA_CODE: "7", CLIPY_QA_FIRST_NAME: "G" };
  assert.deepEqual(readySteps(script, { env, set: { who: "Edith" } }), [
    { do: "open", url: "https://site.test/app/x" }, { do: "check", text: "Hi Edith 7" }, { do: "check", url: "https://site.test/app/done*" }, { do: "check", text: "G" },
  ]);
  assert.equal(readySteps(script, { env, baseUrl: "http://localhost:3000" })[0].url, "http://localhost:3000/x");
  assert.throws(() => readySteps(script, { env, baseUrl: "nope" }), /--base-url/);
});

test("a name, window or option that looks like a variable is still that name", () => {
  const run = Run.create({ kind: "do", task: "Prices", mode: "background", root });
  const replay = { do: "click", on: { role: "button", name: "Show ${price}" }, window: { app: "Shop", title: "${price}" } };
  run.step({ action: { type: "click" }, target: null, ok: true, verdict: "confirmed", replay });
  run.finish("done");
  const { script } = fromRun(run.file, run.steps, { checks: ["Paid ${price}"] });
  const again = parseScript(JSON.stringify(script), "x");
  assert.deepEqual(readySteps(again, { set: { price: "9" } }), [replay, { do: "check", text: "Paid ${price}", window: replay.window }]);
});

test("no name means any name, and an empty one means none", () => {
  const all = [{ name: "Save" }, { name: "" }, { name: "Save all" }];
  assert.equal(byName(all, undefined).length, 3);
  assert.deepEqual(byName(all, ""), [{ name: "" }]);
  assert.deepEqual(byName(all, "Save"), [{ name: "Save" }]);
  assert.equal(byName(all, "Save*").length, 2);
  assert.equal(describeQaStep({ do: "click", on: { role: "button" } }), "Click button");
});

test("names, and a report without typed text", () => {
  assert.equal(nameMatches("Cart (*)", "Cart (3)"), true);
  assert.equal(nameMatches("Cart (*)", "My Cart (3)"), false);
  assert.equal(nameMatches("a.c", "abc"), false);
  assert.equal(slug("Größe ändern!"), "gro-e-andern");
  const told = [
    { do: "fill", on: { role: "textbox", name: "Card" }, text: "secret-1" }, { do: "check", on: { role: "textbox", name: "Card" }, value: "secret-2" },
    { do: "press", key: "s" }, { do: "open", url: "https://a.test/x?key=secret-3" },
  ].map(describeQaStep).join("\n");
  assert.doesNotMatch(told, /secret|Press s/);
});

test("the page size is a name or a size, for browser scripts", () => {
  assert.deepEqual(screenOf("mobile"), { width: 390, height: 844, mobile: true });
  assert.deepEqual(screenOf("1440x900"), { width: 1440, height: 900 });
  for (const wrong of ["", "phone", "constructor", "10x10", "390x"]) assert.equal(screenOf(wrong), null, wrong);
  const script = (kind, screen) => JSON.stringify({ clipyQa: 1, name: "a", kind, screen, steps: [kind === "browser" ? { do: "open", url: "https://a.test" } : { do: "open", what: "Notes" }] });
  assert.equal(parseScript(script("browser", "mobile"), "a").screen, "mobile");
  assert.throws(() => parseScript(script("browser", 390), "a"), /"screen" is/);
  assert.throws(() => parseScript(script("computer", "mobile"), "a"), /"screen" is/);
});

test("the report for a pull request says what the change did, and cannot be talked into anything", () => {
  const result = (outcome, more = {}) => ({
    name: "save", title: "Save | a <b>note</b>", outcome, durationMs: 1,
    steps: [{ n: 1, step: "Open https://a.test", outcome: "passed", ms: 1, atMs: 0 }, { n: 2, step: 'Check "Saved" is shown', outcome, ms: 1, atMs: 4200 }], ...more,
  });
  const words = (now, before) => changeWords(result(now), before && result(before));
  assert.equal(words("passed", "failed"), "**fixed: failed before**");
  assert.equal(words("failed", "passed"), "**broken: worked before**");
  assert.equal(words("passed", "passed"), "worked before too");
  assert.equal(words("failed", "failed"), "failed before too");
  assert.equal(words("passed", "needs_person"), "cannot be compared");
  assert.equal(words("passed"), "not run before");

  const failed = result("failed", { error: "step 2: no\n| x", watchUrl: "https://clipy.test/video/a" });
  const text = renderQaMarkdown({ results: [failed] }, { results: [result("passed")] });
  assert.match(text, /\[Watch it fail\]\(https:\/\/clipy\.test\/video\/a\?t=4\.2\)/);
  assert.match(text, /Save \\\| a &lt;b&gt;note/);
  assert.match(renderQaMarkdown({ results: [result("passed", { steps: [{ n: 1, step: "Open https://a.test", outcome: "passed", ms: 1 }] })] }), /checks nothing/);
  // The same test at another size is another test.
  assert.match(renderQaMarkdown({ results: [result("passed", { screen: "mobile" })] }, { results: [result("failed")] }), /not run before/);
  for (const wrong of ["", "null", "{}", '{"results":[{}]}', '{"results":[{"name":"a","outcome":"constructor","steps":[]}]}']) assert.equal(readResults(wrong), null, wrong);
});
