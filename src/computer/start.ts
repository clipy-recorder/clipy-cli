/** Puts a session together: driver, run folder, recorder, and the watch for the person. */

import type { Asker } from "../act/confirm.js";
import { publishRun, Run, type PublishResult, type RunStep } from "../act/run.js";
import { DEFAULT_LIMITS, type ActMode } from "../act/safety.js";
import { locateDriver } from "./driver.js";
import { DriverClient } from "./driverClient.js";
import { makeRecorder, type RecordScope } from "./recorder.js";
import { ComputerSession } from "./session.js";
import { startWatch } from "./watch.js";

export interface RunChoices {
  mode: ActMode;
  local: boolean;
  /** False with --no-record. */
  record: RecordScope | false;
  keepText: boolean;
  apiUrl: string;
  apiKey: string | null;
}

export interface StartOptions extends RunChoices {
  kind: "computer" | "do";
  task: string | null;
  title: string;
  agent: string | null;
  ask: Asker;
  notify: (text: string) => void;
  onStep?: (step: RunStep) => void;
}

export const NO_DRIVER = "Computer use is not set up on this machine yet. Run: clipy computer setup";

/** The session, and the driver to close when it is over. */
export async function startSession(o: StartOptions): Promise<{ session: ComputerSession; close: () => Promise<void> }> {
  const located = locateDriver();
  if (!located) throw new Error(NO_DRIVER);
  const driver = await DriverClient.start(located.path, { onNotice: o.notify });
  const run = Run.create({ kind: o.kind, task: o.task ?? "", mode: o.mode, title: o.title, agent: o.agent, keepText: o.keepText });
  const acts = o.mode === "background" || o.mode === "drive";
  let session: ComputerSession | null = null;
  const watching = acts ? startWatch({ onStop: () => session?.stop("the person pressed Esc twice.", true) }) : { watch: null, missing: null };
  session = new ComputerSession({
    driver,
    run,
    mode: o.mode,
    ask: o.ask,
    agent: o.agent,
    limits: { ...DEFAULT_LIMITS },
    recorder: o.record === false ? null : makeRecorder({ driver, local: o.local, scope: o.record, title: o.title }),
    notify: o.notify,
    watch: watching.watch,
    systemOpen: process.platform === "darwin" && !process.env.CLIPY_CUA_DRIVER?.trim(),
    onStep: o.onStep,
  });
  if (o.record === "screen" && acts) o.notify("This run records the whole screen, starting with the first action.");
  if (watching.missing) o.notify(watching.missing);
  else if (acts) o.notify("Press Esc twice to stop.");
  return { session, close: () => driver.close() };
}

/** Uploads the recording or builds the local AREC. What the person stopped stays here. */
export async function publishSession(
  session: ComputerSession,
  app: { watchUrl: string | null; arec: string | null } | null,
  choices: RunChoices,
): Promise<PublishResult> {
  const none = { ok: false, watchUrl: null, arec: null, recordingId: null, raw: null, error: null, runDir: session.run.dir };
  if (app) return { ...none, ok: true, ...app };
  if (session.whyNoRecording) return { ...none, error: session.whyNoRecording };
  if (!session.mayPublish && !choices.local) return { ...none, error: "you stopped the run, so nothing was uploaded." };
  return publishRun(session.run, { local: choices.local, apiUrl: choices.apiUrl, apiKey: choices.apiKey });
}
