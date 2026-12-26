/**
 * `clipy do "<task>"`: one task on this computer, done by the person's own
 * agent CLI or by a model endpoint they name.
 *
 * This process holds the screen, the questions to the person, the limits and
 * the recording. The agent CLI gets a pipe to the tools and nothing else.
 */

import { createInterface } from "node:readline";
import { makeAsker } from "../act/confirm.js";
import { describeStep, oneLine, type PublishResult } from "../act/run.js";
import type { ComputerSession } from "./session.js";
import { publishSession, startSession, type RunChoices } from "./start.js";
import { workerName, workOn, type Worker } from "./worker.js";

export interface DoOptions extends RunChoices {
  task: string;
  title?: string;
  worker: Worker;
  version: string;
  json: boolean;
}

export interface DoResult {
  ok: boolean;
  status: string;
  summary: string;
  session: ComputerSession;
  published: PublishResult;
}

export async function runDo(o: DoOptions): Promise<DoResult> {
  const say = (text: string) => process.stderr.write(`${text}\n`);
  const { session, close } = await startSession({
    ...o,
    kind: "do",
    title: o.title || oneLine(o.task, 80),
    agent: workerName(o.worker),
    // Always a window on this screen: the agent must not be the one that answers.
    ask: makeAsker(null),
    notify: say,
    onStep: (s) => say(`  ${s.ok ? "✓" : "✗"} ${describeStep(s)}`),
  });
  const onSignal = (signal: NodeJS.Signals) => session.stop(signal === "SIGINT" ? "you pressed Ctrl-C." : "Clipy was told to quit.", true);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);
  let end: { ok: boolean; summary: string };
  let title: string | null = null;
  try {
    const done = await workOn({
      session,
      worker: o.worker,
      task: o.task,
      version: o.version,
      signal: session.signal,
      askPerson: !o.json && process.stdin.isTTY ? askInTerminal : null,
      say: (t) => say(`  ${t}`),
    });
    title = done.title;
    end = done;
  } catch (e) {
    end = { ok: false, summary: e instanceof Error ? e.message : String(e) };
  }
  // What the agent said last is not how a stopped run ended.
  if (session.stoppedByPerson) end = { ok: false, summary: `Stopped: ${session.stopped}` };
  if (title && !o.title) session.run.setTitle(title);
  const ok = end.ok && !session.stopped;
  const { published: app } = await session.finish(session.stopped ? "stopped" : ok ? "done" : "failed", end.summary);
  await close();
  const published = await publishSession(session, app, o);
  for (const signal of signals) process.off(signal, onSignal);
  return { ok, status: session.run.file.status, summary: end.summary, session, published };
}

function askInTerminal(question: string): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((done) => {
    rl.on("close", () => done(null));
    rl.question(`${question}\n> `, (answer) => {
      done(answer.trim() || null);
      rl.close();
    });
  });
}
