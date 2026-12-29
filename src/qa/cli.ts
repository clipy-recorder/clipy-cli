/** `clipy qa save | run | list`. */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readRun, runsRoot, type RunFile } from "../act/run.js";
import { instanceError } from "../chromeForClipy.js";
import { readResults, renderQaMarkdown, type QaResults } from "./report.js";
import { runScript, stopRunning, type QaRunOptions, type ScriptResult } from "./runner.js";
import { fromRun, parseScript, readySteps, screenOf, ScriptError, type QaScript, type QaStep } from "./script.js";

export const QA_USAGE = `clipy qa <command> [--json]

Turns something your AI agent did once into a test you can run again. The steps
are done without an AI model, every check says pass or fail, and each run is
recorded.

  save [run] [--name <n>] [--check "<words>"] [--dir <folder>] [--force]
            writes qa/<name>.json from a finished clipy browser, clipy do or
            clipy computer run. Without a run, the last one. --check adds words
            that have to be there at the end
  run [name|file ...] [--dir <folder>]
            does every script in qa/, or the ones you name
      --base-url <url>       the same test on another address, such as staging
      --set <name>=<value>   a value the script asks for (or CLIPY_QA_<NAME>)
      --instance <name>      the Chrome for Clipy to use, with its sign-ins
      --screen <size>        mobile, tablet or 1440x900: browser scripts at another
                             size, also as a phone's browser would ask for it.
                             It is Chrome on this computer, not a real phone
      --report <file.md>     the result as Markdown, for a pull request
      --before <file.json>   what --json printed for the old version. The report
                             then says what this change fixed or broke
      --timeout <seconds>    longest wait for a control or a check (10)
      --mode drive           computer scripts: the real mouse and keyboard
      --unattended           nobody is here to answer questions (always so in CI)
      --local [--out <dir>]  keep the video on this computer. For a computer script
                             the hosted Clipy app still sends Clipy the step text,
                             click labels and a sample of pointer and key events
      --no-upload            keep only the run folder
      --no-record            no video
  list [--dir <folder>]

A step that sends, deletes, pays or submits asks the person each time, like the
first time. With --unattended, or with no screen to ask on, that step is not
done. Passwords are never stored: sign in once in the Chrome a script uses.

Exit codes: 0 passed, 1 failed, 2 wrong command or script, 3 a step needs a person.`;

const OPTIONS = {
  json: { type: "boolean" }, help: { type: "boolean", short: "h" }, dir: { type: "string" }, name: { type: "string" }, check: { type: "string", multiple: true },
  force: { type: "boolean" }, "base-url": { type: "string" }, set: { type: "string", multiple: true }, instance: { type: "string" }, timeout: { type: "string" },
  mode: { type: "string" }, unattended: { type: "boolean" }, local: { type: "boolean" }, out: { type: "string" }, "no-upload": { type: "boolean" },
  "no-record": { type: "boolean" }, screen: { type: "string" }, report: { type: "string" }, before: { type: "string" }, "api-url": { type: "string" },
} as const;

const RUN_ID = /^[0-9A-Za-z][0-9A-Za-z-]{5,80}$/u;

export async function qaCommand(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  let code: number;
  try {
    code = await run(argv, json);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const known = error instanceof ScriptError;
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, code: known ? "usage" : "failed", error: message }, null, 2)}\n`);
    else process.stderr.write(`error: ${message}\n`);
    code = known ? 2 : 1;
  }
  // The caller exits next, and a pipe may still hold the end of the report.
  await new Promise<void>((done) => process.stdout.write("", () => done()));
  return code;
}

async function run(argv: string[], json: boolean): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new ScriptError(error instanceof Error ? error.message : String(error));
  }
  const { values: v, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (!command || v.help || command === "help") {
    process.stdout.write(`${QA_USAGE}\n`);
    return command || v.help ? 0 : 2;
  }
  const dir = v.dir ?? "qa";
  const print = (data: unknown, lines: string[]) => process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : `${lines.join("\n")}\n`);

  switch (command) {
    case "save": {
      if (rest.length > 1) throw new ScriptError("usage: clipy qa save [run] [--name <n>]");
      const { file, steps } = pickRun(rest[0]);
      const { script, warnings } = fromRun(file, steps, { name: v.name, checks: v.check });
      const path = join(dir, `${script.name}.json`);
      if (existsSync(path) && !v.force) throw new ScriptError(`${path} is there already. Choose another --name, or replace it with --force`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, `${JSON.stringify(script, null, 2)}\n`);
      print({ ok: true, path, name: script.name, kind: script.kind, steps: script.steps.length, runId: file.id, warnings }, [
        `Saved ${path}, ${script.steps.length} step${script.steps.length === 1 ? "" : "s"} from "${file.title}".`,
        ...warnings.map((w) => `- ${w}`),
        `Run it: clipy qa run ${script.name}`,
      ]);
      return 0;
    }
    case "list": {
      const found = scriptFiles(dir).map((path) => {
        try {
          const s = load(path);
          return { path, name: s.name, title: s.title, kind: s.kind, steps: s.steps.length, checks: s.steps.filter((one) => one.do === "check").length };
        } catch (error) {
          return { path, error: error instanceof Error ? error.message : String(error) };
        }
      });
      print({ ok: true, scripts: found }, found.length
        ? found.map((s) => ("error" in s ? `${s.path}: ${s.error}` : `${s.name}  ${s.title}  (${s.kind}, ${s.steps} steps, ${s.checks} checks)`))
        : [`There are no scripts in ${dir}. Make one from a finished run: clipy qa save`]);
      return 0;
    }
    case "run": {
      const paths = rest.length ? rest.map((one) => pathOf(one, dir)) : scriptFiles(dir);
      if (!paths.length) throw new ScriptError(`there are no scripts in ${dir}. Make one from a finished run: clipy qa save`);
      if (v.mode !== undefined && v.mode !== "background" && v.mode !== "drive") throw new ScriptError("--mode is background (the default) or drive");
      if (v["no-record"] && v.local) throw new ScriptError("--no-record cannot be combined with --local: there would be nothing to save");
      if (v.local && v["no-upload"]) throw new ScriptError("--local does not upload the video; leave out --no-upload");
      if (v.out && !v.local) throw new ScriptError("--out goes with --local");
      const bad = v.instance === undefined ? null : instanceError(v.instance);
      if (bad) throw new ScriptError(bad);
      if (v.screen !== undefined && !screenOf(v.screen)) throw new ScriptError("--screen is mobile, tablet or a size such as 1440x900");
      if (v.before !== undefined && !v.report) throw new ScriptError("--before goes with --report");
      const before = v.before === undefined ? undefined : readResults(readFileSync(v.before, "utf8"));
      if (before === null) throw new ScriptError(`${v.before} does not hold what \`clipy qa run --json\` prints`);
      const seconds = v.timeout === undefined ? 10 : Number(v.timeout);
      if (!(seconds > 0 && seconds <= 60)) throw new ScriptError("--timeout is a number of seconds, up to 60");
      const set = given(v.set ?? []);
      // Every script is read and filled in before the first one starts.
      const scripts = paths.map((path) => ({ path, script: load(path) }));
      const uses = (script: QaScript, name: string) => name in (script.vars ?? {}) || JSON.stringify(script.steps).includes(`\${${name}}`);
      for (const name of Object.keys(set)) if (!scripts.some(({ script }) => uses(script, name))) throw new ScriptError(`no script here has a variable called ${name}`);
      const ready: Array<{ path: string; script: QaScript; steps: QaStep[] }> = scripts.map(({ path, script }) => ({
        path, script, steps: readySteps(script, { baseUrl: v["base-url"], set, env: process.env }),
      }));
      return runAll(ready, json, { path: v.report, before }, {
        instance: v.instance, screen: v.screen, mode: v.mode === "drive" ? "drive" : "background", timeoutMs: seconds * 1000,
        record: v["no-record"] !== true, upload: !v["no-upload"] && !v.local && !v["no-record"], local: v.local === true, out: v.out, apiUrl: v["api-url"],
        unattended: v.unattended === true || !["", "0", "false"].includes(process.env.CI ?? ""), notify: (text) => process.stderr.write(`${text}\n`),
      });
    }
    default:
      throw new ScriptError(`unknown command: ${command.slice(0, 40)}. See \`clipy qa --help\``);
  }
}

const MARKS = { passed: "pass", failed: "FAIL", needs_person: "NEEDS A PERSON", not_run: "not run" } as const;

async function runAll(ready: Array<{ path: string; script: QaScript; steps: QaStep[] }>, json: boolean, report: { path?: string; before?: QaResults }, opts: QaRunOptions): Promise<number> {
  let stopped = false;
  const onSignal = () => {
    stopped = true;
    if (!stopRunning()) process.exit(130);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
  const say = (line: string) => {
    if (!json) process.stdout.write(`${line}\n`);
  };
  const results: Array<ScriptResult & { path: string }> = [];
  for (const [i, { path, script, steps }] of ready.entries()) {
    if (stopped) break;
    say(`${i ? "\n" : ""}${script.title} (${path})`);
    const result = await runScript(script, steps, {
      ...opts,
      // One folder each, so a second script does not land on the first.
      out: opts.out && ready.length > 1 ? join(opts.out, script.name) : opts.out,
      onStep: (s, of) => say(`  ${MARKS[s.outcome]}  ${s.n}/${of} ${s.step}${s.error ? `\n        ${s.error}` : ""}`),
    });
    results.push({ path, ...result });
    if (result.error && result.steps.every((s) => s.outcome === "not_run")) say(`  FAIL  ${result.error}`);
    if (result.watchUrl) say(`  Watch: ${result.watchUrl}`);
    if (result.arec) say(`  For agents: ${result.arec}`);
    if (result.recordingNote) say(`  No saved recording: ${result.recordingNote}`);
    if (result.outcome !== "passed" && result.screenshot) say(`  Screenshot: ${result.screenshot}`);
    if (result.outcome !== "passed" && result.runDir) say(`  Steps: ${result.runDir}`);
  }
  const count = (outcome: string) => results.filter((r) => r.outcome === outcome).length;
  const [passed, failed, waiting] = [count("passed"), count("failed"), count("needs_person")];
  const ok = !stopped && passed === ready.length;
  if (json) process.stdout.write(`${JSON.stringify({ ok, passed, failed, needsPerson: waiting, notRun: ready.length - results.length, results }, null, 2)}\n`);
  else say(`\n${passed} of ${ready.length} passed${failed ? `, ${failed} failed` : ""}${waiting ? `, ${waiting} need${waiting === 1 ? "s" : ""} a person` : ""}.`);
  if (report.path) writeFileSync(report.path, renderQaMarkdown({ results }, report.before));
  if (stopped) return 130;
  return ok ? 0 : failed ? 1 : 3;
}

function scriptFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".json")).sort().map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** A path, or the name of a script in the folder. */
function pathOf(given: string, dir: string): string {
  const named = join(dir, given.endsWith(".json") ? given : `${given}.json`);
  for (const path of [given, named]) if (existsSync(path) && statSync(path).isFile()) return path;
  throw new ScriptError(`there is no script ${given} in ${dir}`);
}

const load = (path: string): QaScript => parseScript(readFileSync(path, "utf8"), path);

function given(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) throw new ScriptError(`--set takes name=value (got "${pair.split("=")[0].slice(0, 40)}")`);
    out[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return out;
}

/** The run with this id, or the last one that did something by itself. */
function pickRun(id: string | undefined): ReturnType<typeof readRun> {
  const root = runsRoot();
  if (id !== undefined) {
    if (!RUN_ID.test(id) || !existsSync(join(root, id, "run.json"))) throw new ScriptError(`there is no run ${id.slice(0, 80)} on this computer`);
    return readRun(join(root, id));
  }
  let names: string[] = [];
  try {
    names = readdirSync(root).filter((name) => RUN_ID.test(name)).sort().reverse();
  } catch {
    // nothing has run yet
  }
  for (const name of names) {
    let found: { file: RunFile; steps: ReturnType<typeof readRun>["steps"] };
    try {
      found = readRun(join(root, name));
    } catch {
      continue;
    }
    // A repeated script is a run too, and not the one to make a script from.
    if (found.file.kind !== "guide" && found.file.status !== "running" && found.steps.some((s) => s.replay) && !found.file.task.startsWith("QA script: ")) return found;
  }
  throw new ScriptError("there is no finished run on this computer yet. Do the task once with clipy browser or clipy do, then save it");
}
