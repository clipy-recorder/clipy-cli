/**
 * Does the steps of a QA script again, without an AI model, and says which
 * passed. Every step goes through the same session an agent uses, so the same
 * safety gate judges it: a step that needs a person's yes still asks the
 * person, and with nobody there it is not done.
 */

import { join } from "node:path";
import { makeAsker, type Asker } from "../act/confirm.js";
import { publishRun, type PublishResult, type Run } from "../act/run.js";
import { BrowserError, BrowserSession, type Reply } from "../browser/session.js";
import { askOnScreen } from "../browser/confirm.js";
import { publishById } from "../browser/publish.js";
import type { ActOutcome, ActRequest } from "../computer/session.js";
import { startSession } from "../computer/start.js";
import { describeQaStep, screenOf, type QaScript, type QaStep } from "./script.js";

export type Outcome = "passed" | "failed" | "needs_person" | "not_run";

export interface StepResult {
  n: number;
  step: string;
  outcome: Outcome;
  ms: number;
  /** When it was done, on the video's clock. */
  atMs?: number;
  error?: string;
}

export interface ScriptResult {
  name: string;
  title: string;
  outcome: Exclude<Outcome, "not_run">;
  steps: StepResult[];
  /** The page size it ran at, when the script or the command named one. */
  screen?: string;
  durationMs: number;
  /** The first thing that went wrong. */
  error?: string;
  screenshot?: string;
  runDir?: string;
  watchUrl?: string | null;
  arec?: string | null;
  /** Why there is no saved recording. */
  recordingNote?: string;
}

export interface QaRunOptions {
  instance?: string;
  mode: "background" | "drive";
  /** The page size, instead of the one in the script. */
  screen?: string;
  /** How long to wait for a control or a check. */
  timeoutMs: number;
  record: boolean;
  upload: boolean;
  local: boolean;
  out?: string;
  apiUrl?: string;
  /** Nobody is there: every question counts as not answered. This can never say yes. */
  unattended: boolean;
  notify: (text: string) => void;
  onStep?: (step: StepResult, of: number) => void;
}

/** Why a step did not go through. */
class StepFailed extends Error {
  constructor(message: string, readonly outcome: "failed" | "needs_person" = "failed") {
    super(message);
  }
}

const SAID_NO = "the person did not say yes to this step";
const NOBODY = "this step needs a person's yes, and nobody is here to ask. Run it with somebody at this screen";
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Ends the running script early, for Ctrl-C. */
let stopNow: (() => void) | null = null;
export function stopRunning(): boolean {
  stopNow?.();
  return stopNow !== null;
}

export async function runScript(script: QaScript, steps: QaStep[], opts: QaRunOptions): Promise<ScriptResult> {
  const from = Date.now();
  const screen = script.kind === "browser" ? opts.screen ?? script.screen : undefined;
  const result: ScriptResult = {
    name: script.name, title: script.title, outcome: "passed", durationMs: 0, ...(screen ? { screen } : {}),
    steps: steps.map((s, i) => ({ n: i + 1, step: describeQaStep(s), outcome: "not_run", ms: 0 })),
  };
  let stopped = false;
  /** Runs the steps in order up to the first one that fails. Returns the line for the recording. */
  const each: Each = async (run, perform) => {
    for (const [i, step] of steps.entries()) {
      const at = Date.now();
      const line = result.steps[i];
      try {
        if (stopped) throw new StepFailed("stopped");
        await perform(step);
        line.outcome = "passed";
      } catch (error) {
        line.outcome = error instanceof StepFailed ? error.outcome : "failed";
        line.error = stopped ? "stopped" : error instanceof Error ? error.message : String(error);
        result.outcome = line.outcome;
        result.error = `step ${line.n}, ${line.step}: ${line.error}`;
      }
      line.ms = Date.now() - at;
      line.atMs = run.steps.at(-1)?.tMs;
      opts.onStep?.(line, steps.length);
      if (line.outcome !== "passed") break;
    }
    const done = result.steps.filter((s) => s.outcome === "passed").length;
    return result.outcome === "passed"
      ? `QA script passed: ${done} of ${steps.length} steps.`
      : `QA script ${result.outcome === "failed" ? "failed" : "needs a person"} at step ${done + 1} of ${steps.length}: ${result.steps[done].step}.`;
  };
  const saved = (published: PublishResult) => {
    result.watchUrl = published.watchUrl;
    result.arec = published.arec;
    if (!published.ok) result.recordingNote = published.error ?? "the recording was not saved";
  };
  try {
    if (script.kind === "browser") await inBrowser(script, opts, result, each, saved, () => (stopped = true));
    else await onComputer(script, opts, result, each, saved, () => (stopped = true));
  } catch (error) {
    // It never started, or could not be put away.
    result.outcome = "failed";
    result.error ??= error instanceof Error ? error.message : String(error);
  } finally {
    stopNow = null;
  }
  result.durationMs = Date.now() - from;
  return result;
}

type Each = (run: Run, perform: (step: QaStep) => Promise<void>) => Promise<string>;

async function inBrowser(script: QaScript, opts: QaRunOptions, result: ScriptResult, each: Each, saved: (p: PublishResult) => void, onStop: () => void): Promise<void> {
  const session = await BrowserSession.open({
    instance: opts.instance, task: `QA script: ${script.title}`, title: `QA: ${script.title}`, agent: `The QA script "${script.name}"`,
    record: opts.record, maxActions: 200, maxMs: 30 * 60_000, closeTabs: true, notify: opts.notify,
    screen: (result.screen && screenOf(result.screen)) || undefined,
    ask: opts.unattended ? async () => "no_one_to_ask" : askOnScreen,
  });
  result.runDir = session.run.dir;
  stopNow = () => {
    onStop();
    void session.shutdown();
  };
  const summary = await each(session.run, (step) => browserStep(session, step, opts));
  if (session.isEnded) {
    result.recordingNote = "the run was stopped, so nothing was uploaded";
    return;
  }
  if (result.outcome !== "passed") {
    const picture: Reply | null = await session.execute("screenshot", { path: join(session.run.framesDir, "failed.png") }).catch(() => null);
    if (picture) result.screenshot = String(picture.path);
  }
  await session.execute("note", { text: summary }).catch(() => {});
  const ended = await session.execute("finish", { summary });
  if (!ended.recording) result.recordingNote = String(ended.noRecording);
  else if (opts.upload || opts.local) saved(await publishById(session.run.id, { local: opts.local, out: opts.out, apiUrl: opts.apiUrl, description: summary }));
}

/** A page moves while it loads: a menu fades in, a card changes under the pointer. A person waits a moment, and so does this. */
async function browserStep(session: BrowserSession, step: QaStep, opts: QaRunOptions): Promise<void> {
  const until = Date.now() + opts.timeoutMs;
  for (;;) {
    const trying = Date.now() < until;
    try {
      return await tryStep(session, step, opts, trying);
    } catch (error) {
      if (!trying || !(error instanceof BrowserError && error.notYet)) throw error;
    }
    await sleep(300);
  }
}

async function tryStep(session: BrowserSession, step: QaStep, opts: QaRunOptions, trying: boolean): Promise<void> {
  const run = async (command: string, args: Reply = {}): Promise<Reply> => {
    try {
      return await session.execute(command, { ...args, trying });
    } catch (error) {
      const code = error instanceof BrowserError ? error.code : "";
      if (code === "declined") throw new StepFailed(SAID_NO, "needs_person");
      if (code === "nobody_to_ask") throw new StepFailed(command === "signin" ? (error as Error).message : NOBODY, "needs_person");
      if (code === "signin_unfinished") throw new StepFailed("the person did not finish signing in", "needs_person");
      throw error;
    }
  };
  const target = step.on && step.do !== "check" ? String((await run("locate", { on: step.on, timeoutMs: opts.timeoutMs })).ref) : undefined;
  switch (step.do) {
    case "open": await run("open", { url: step.url, newTab: step.newTab === true }); return;
    case "back": case "forward": case "reload": await run(step.do); return;
    case "tab": await run("tabs", { action: "switch", tab: step.tab }); return;
    case "closetab": await run("tabs", { action: "close", tab: step.tab }); return;
    case "click": await run("click", { target, button: step.button, double: step.double === true }); return;
    case "hover": await run("hover", { target }); return;
    case "fill": case "type": await run(step.do, { target, text: step.text }); return;
    case "press": await run("press", { target, key: step.key }); return;
    case "select": await run("select", { target, values: step.options }); return;
    case "scroll": await run("scroll", { target, direction: step.direction, amount: step.amount }); return;
    case "signin": await run("signin", { ifNeeded: true, unattended: opts.unattended }); return;
    case "check":
      await run("check", { text: step.text, url: step.url, on: step.on, value: step.value, gone: step.gone, usable: step.usable, fits: step.fits, timeoutMs: opts.timeoutMs });
      return;
    case "dialog": {
      // The page may need a moment to ask.
      const until = Date.now() + opts.timeoutMs;
      for (;;) {
        try {
          await run("dialog", { accept: step.accept, text: step.text });
          return;
        } catch (error) {
          if (!(error instanceof BrowserError && error.code === "no_dialog") || Date.now() >= until) throw error;
        }
        await sleep(200);
      }
    }
    case "todo": throw new StepFailed("this step still has to be written");
  }
}

async function onComputer(script: QaScript, opts: QaRunOptions, result: ScriptResult, each: Each, saved: (p: PublishResult) => void, onStop: () => void): Promise<void> {
  let answer: "yes" | "no" | "no_one_to_ask" | null = null;
  const onScreen = makeAsker(null);
  const ask: Asker = async (req, signal) => (answer = opts.unattended ? "no_one_to_ask" : await onScreen(req, signal));
  const { session, close } = await startSession({
    kind: "computer", mode: opts.mode, local: opts.local || !opts.upload, record: opts.record ? "window" : false, keepText: false,
    apiUrl: opts.apiUrl ?? "", apiKey: null, task: `QA script: ${script.title}`, title: `QA: ${script.title}`, agent: `The QA script "${script.name}"`, ask, notify: opts.notify,
  });
  result.runDir = session.run.dir;
  stopNow = () => {
    onStop();
    session.stop("the person stopped it.", true);
  };
  try {
    const act = async (req: ActRequest) => {
      answer = null;
      const outcome: ActOutcome = await session.act(req);
      if (outcome.ok) return;
      if (answer === "no" && !session.stoppedByPerson) throw new StepFailed(SAID_NO, "needs_person");
      if (answer === "no_one_to_ask") throw new StepFailed(NOBODY, "needs_person");
      throw new StepFailed(outcome.text);
    };
    const summary = await each(session.run, async (step) => {
      if (step.do === "open") return act({ do: "open", what: step.what! });
      if (step.do === "check") {
        const { ok, text } = await session.check({ window: step.window, text: step.text, on: step.on, value: step.value, gone: step.gone, timeoutMs: opts.timeoutMs });
        if (!ok) throw new StepFailed(text);
        return;
      }
      const spot = await session.locate({ window: step.window, on: step.on }, opts.timeoutMs);
      switch (step.do) {
        case "click": return act({ do: "click", ...spot, button: step.button, count: step.double ? 2 : 1 });
        case "type": return act({ do: "type", ...spot, text: step.text! });
        case "press": return act({ do: "key", ...spot, keys: step.key! });
        case "scroll": return act({ do: "scroll", ...spot, direction: (step.direction ?? "down") as "down", amount: step.amount, at: step.at });
        default: throw new StepFailed(`"${step.do}" does not work in a computer script`);
      }
    });
    if (!session.stopped) await session.note(summary);
    const { published } = await session.finish(session.stopped ? "stopped" : "done", summary);
    if (published) {
      result.watchUrl = published.watchUrl;
      result.arec = published.arec;
    } else if (session.whyNoRecording) result.recordingNote = session.whyNoRecording;
    else if (!session.mayPublish && !opts.local) result.recordingNote = "the run was stopped, so nothing was uploaded";
    else if (opts.upload || opts.local) saved(await publishRun(session.run, { local: opts.local, out: opts.out, apiUrl: opts.apiUrl, description: summary }));
  } finally {
    await session.finish("failed").catch(() => {});
    await close();
  }
}
