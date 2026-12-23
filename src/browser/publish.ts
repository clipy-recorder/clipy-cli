/** Saves a finished run: as a Clipy recording, or as a local AREC. */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { publishRun, readRun, runsRoot, type PublishOptions, type PublishResult, type Run, type RunFile } from "../act/run.js";

const RUN_ID = /^[0-9A-Za-z][0-9A-Za-z-]{5,80}$/;

/** Browser runs on this computer, newest first. */
export function browserRuns(root = runsRoot()): RunFile[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const runs: RunFile[] = [];
  for (const name of names.filter((n) => RUN_ID.test(n)).sort().reverse()) {
    try {
      const { file } = readRun(join(root, name));
      if (file.kind === "browser") runs.push(file);
    } catch {
      // not a run, or half written
    }
    if (runs.length >= 50) break;
  }
  return runs;
}

export async function publishById(runId: string, opts: PublishOptions & { title?: string } = {}): Promise<PublishResult> {
  const dir = join(runsRoot(), runId);
  const failed = (error: string): PublishResult => ({ ok: false, watchUrl: null, arec: null, recordingId: null, raw: null, error, runDir: dir });
  if (!RUN_ID.test(runId) || !existsSync(join(dir, "run.json"))) return failed(`there is no run ${runId.slice(0, 80)} on this computer`);
  const { file, steps } = readRun(dir);
  if (file.status === "running") return failed("that run has not ended");
  const video = file.video ? join(dir, file.video) : null;
  const { title, ...rest } = opts;
  // The parts of a Run that publishing reads, from the files it left behind.
  const saved = {
    id: file.id, dir, steps, file: title ? { ...file, title } : file,
    video: () => (video && existsSync(video) ? video : null),
  };
  return publishRun(saved as unknown as Run, { recordingKind: "demo", ...rest });
}
