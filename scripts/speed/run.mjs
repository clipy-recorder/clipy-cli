/**
 * How long `clipy browser` takes to do small tasks on a website, as an agent
 * uses it over MCP, and how many times the agent's model has to think.
 *
 *   node scripts/speed/run.mjs [--cli <dist/index.js>] [--label <l>] [--runs 5]
 *                              [--no-record] [--live] [--ahead | --again] [--out results.json]
 *
 * --ahead: the agent sends all steps it knows after the first look in one call.
 * --again: it has done the task before, and sends the whole of it in one call.
 *
 * Tool time is everything Clipy does, from the first call to the text that has
 * the answer. Model time is not in it: "turns" counts how often a model is
 * asked, the last one being the answer to the person. The agent here never
 * makes a mistake, so both numbers are the least a real one needs.
 */

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CLI, cliEnv, testChrome, tempHome } from "../browser-helpers.mjs";
import { LIVE, startSpeedSite, TASKS } from "./site.mjs";

const { values: opts } = parseArgs({
  options: {
    cli: { type: "string", default: CLI }, label: { type: "string", default: "this build" }, runs: { type: "string", default: "5" },
    "no-record": { type: "boolean" }, live: { type: "boolean" }, ahead: { type: "boolean" }, again: { type: "boolean" }, out: { type: "string" }, probe: { type: "boolean" },
  },
});
if (!testChrome()) {
  console.log("speed: skipped, no Chrome on this machine");
  process.exit(0);
}
/** A quick model. A slower one only gives the page more time. */
const THINK_MS = 1_000;
const here = dirname(fileURLToPath(import.meta.url));
const home = tempHome();
const cli = resolve(opts.cli);

async function connect() {
  const env = cliEnv(home, opts.probe ? { SPEED_CDP: join(dirname(cli), "cdpClient.js") } : {});
  const child = spawn(process.execPath, [...(opts.probe ? ["--import", join(here, "probe.mjs")] : []), cli, "browser", "mcp", "--instance", "speed", ...(opts["no-record"] ? ["--no-record"] : [])], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const waiting = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    waiting.get(m.id)?.(m);
  });
  const request = (method, params = {}) => new Promise((done) => {
    waiting.set(++id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "speed", version: "1" } });
  const { result } = await request("tools/list");
  const exited = new Promise((done) => child.on("exit", done));
  return {
    tools: result.tools,
    call: async (name, args = {}) => {
      const from = performance.now();
      const { result: r, error } = await request("tools/call", { name, arguments: args });
      const text = r?.content?.[0]?.text ?? JSON.stringify(error);
      if (!r || r.isError) throw new Error(`${name}: ${text}`);
      return { text, ms: performance.now() - from };
    },
    end: async () => {
      child.stdin.end();
      await exited;
      return stderr;
    },
  };
}

const refOf = (text, step) => {
  const line = text.split("\n").find((l) => l.trimStart().startsWith(`${step.role} "${step.name}" [@e`)) ?? text.split("\n").find((l) => l.includes(`"${step.name}`) && l.includes("[@e"));
  return line && /\[(@e\d+)\]/.exec(line)[1];
};

/** Does one task the way an agent has to with the tools this build has. */
async function doTask(agent, task) {
  const calls = [];
  /** Everything the agent has read so far on this page. */
  let seen = "";
  const call = async (name, args) => {
    // The model thinks before each call but the first. Pages go on meanwhile;
    // the time is not Clipy's and is not counted.
    if (calls.length) await new Promise((done) => setTimeout(done, THINK_MS));
    const reply = await agent.call(name, args);
    seen += `\n${reply.text}`;
    calls.push([name === "browser_act" ? `${name} ${args.action ?? "steps"}` : name, Math.round(reply.ms)]);
    return reply.text;
  };
  // A page that comes with the answer saves the agent asking for it.
  const shows = (text) => /\[@e\d+\]|^new on the page:|^Nothing on the page changed/mu.test(text);
  const steps = task.steps.map((s) => ({ action: s.do, target: `${s.role} "${s.name}"`, ...(s.text ? { text: s.text } : {}), ...(s.key ? { key: s.key } : {}) }));
  let text = await call("browser_open", { url: task.url, task: task.name, ...(opts.again && steps.length ? { steps } : {}) });
  if (!shows(text)) text = await call("browser_snapshot", {});
  const look = async (has) => {
    // What it needs may still be on its way: the agent looks again.
    for (let n = 0; !has(text) && n < 8; n++) text = await call("browser_snapshot", {});
  };
  const plan = agent.tools.find((t) => t.name === "browser_act").inputSchema.properties.steps && opts.ahead;
  if (opts.again) {
    // The whole task was in the first call.
  } else if (plan && steps.length) {
    // Everything it can know from the first look, in one call.
    text = await call("browser_act", { steps });
  } else for (const step of task.steps) {
    await look(() => refOf(seen, step));
    const target = refOf(seen, step);
    if (!target) throw new Error(`${task.name}: no ${step.role} "${step.name}"\n${text.slice(0, 1500)}`);
    text = await call("browser_act", { action: step.do, target, ...(step.text ? { text: step.text } : {}), ...(step.key ? { key: step.key } : {}) });
    if (!shows(text)) text = await call("browser_snapshot", {});
  }
  await look((t) => t.includes(task.answer));
  if (!text.includes(task.answer)) throw new Error(`${task.name}: the answer is not there\n${text.slice(0, 1500)}`);
  return { ms: calls.reduce((sum, [, ms]) => sum + ms, 0), turns: calls.length + 1, calls };
}

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) / 2)];
const site = await startSpeedSite();
const results = [];
try {
  // The first start of Chrome is timed apart: it happens once.
  const first = await connect();
  const start = (await first.call("browser_open", { url: `${site.url}/news`, task: "start" })).ms;
  await first.end();
  const tasks = opts.live ? LIVE : TASKS.map((t) => ({ ...t, url: site.url + t.path }));
  let last = "";
  for (const task of tasks) {
    const runs = [];
    for (let n = 0; n < Number(opts.runs); n++) {
      const agent = await connect();
      try {
        runs.push(await doTask(agent, task));
      } catch (error) {
        runs.push({ failed: error.message.slice(0, 600) });
      }
      last = await agent.end();
    }
    const good = runs.filter((r) => !r.failed);
    const row = {
      task: task.name, runs: runs.length, failed: runs.length - good.length,
      medianMs: good.length ? Math.round(median(good.map((r) => r.ms))) : null, slowestMs: good.length ? Math.round(Math.max(...good.map((r) => r.ms))) : null,
      turns: good.length ? median(good.map((r) => r.turns)) : null, calls: good[0]?.calls, error: runs.find((r) => r.failed)?.failed,
      ...(opts.probe ? { cdp: last.split("\n").find((l) => l.startsWith("CDP "))?.slice(4) } : {}),
    };
    results.push(row);
    console.log(`${opts.label} | ${task.name} | median ${row.medianMs} ms | slowest ${row.slowestMs} ms | turns ${row.turns} | failed ${row.failed}/${row.runs}${row.error ? ` | ${row.error}` : ""}`);
    if (row.calls) console.log(`    ${row.calls.map(([n, ms]) => `${n.replace("browser_", "")} ${ms}`).join(", ")}`);
    if (row.cdp) console.log(`    ${row.cdp.slice(0, 700)}`);
  }
  console.log(`${opts.label} | first start of Chrome with one page: ${Math.round(start)} ms`);
  if (opts.out) writeFileSync(opts.out, `${JSON.stringify({ label: opts.label, recorded: !opts["no-record"], startMs: Math.round(start), results }, null, 2)}\n`);
} finally {
  const { runCli } = await import("../browser-helpers.mjs");
  await runCli(["chrome", "stop", "--instance", "speed"], { home });
  await site.close();
}
