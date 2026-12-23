/**
 * Finds the moments where the picture changes, with ffmpeg, on this machine.
 *
 * A transcript names the moments someone talked about. It says nothing about a
 * screen that changed without a word, so an import that cuts frames from the
 * words alone misses everything shown but never said. ffmpeg's scene score
 * covers that side: it compares each sampled frame with the one before it and
 * reports how different they are.
 *
 * One score per sample is not one moment. A scroll or an animation changes the
 * picture for a second or two and scores on every sample of it, so neighbouring
 * changes are grouped and the frame is taken where the group ends: the screen
 * as it settled, which is the state a person would point at.
 */

import { resolveFf, runFf } from "./ffmpeg.js";

export interface SceneChange {
  /** Where the picture has settled after the change. */
  timestampMs: number;
  /** ffmpeg's scene score for the strongest sample in the group, 0 to 1. */
  score: number;
}

/**
 * Below this a difference is compression noise, a blinking caret or a person
 * shifting in their chair. Screen recordings score 0.05 and up for a panel or
 * a page changing; a cut between two camera shots scores far higher.
 */
export const MIN_SCENE_SCORE = 0.04;

/** Changes this close together are one event (a scroll, a transition). */
const GROUP_GAP_MS = 1_500;
/** How long after the last change the frame is taken, so a fade has finished. */
const SETTLE_MS = 400;

/**
 * Up to this length every frame is decoded and two a second are compared.
 * Past it only keyframes are decoded: a long video would otherwise take
 * minutes, and its keyframes land on scene cuts anyway.
 */
const FULL_DECODE_MAX_MS = 20 * 60_000;
const SAMPLES_PER_SECOND = 2;

/** About 80 bytes a sample: room for a four-hour video scored on every keyframe. */
const SCAN_OUTPUT_CAP = 4 * 1024 * 1024;

/** A minute, plus the time a slow machine needs to decode the video once. */
function timeoutFor(durationMs: number): number {
  return 60_000 + Math.min(durationMs, 4 * 60 * 60_000) / 4;
}

/**
 * `metadata=print` writes two lines per selected frame:
 *   frame:12   pts:6144    pts_time:6.5
 *   lavfi.scene_score=0.213000
 */
export function parseSceneScores(output: string): { timestampMs: number; score: number }[] {
  const out: { timestampMs: number; score: number }[] = [];
  let pendingMs: number | null = null;
  for (const line of output.split("\n")) {
    const time = /pts_time:(-?\d+(?:\.\d+)?)/.exec(line);
    if (time) {
      pendingMs = Math.round(Number(time[1]) * 1000);
      continue;
    }
    const score = /lavfi\.scene_score=(\d+(?:\.\d+)?)/.exec(line);
    if (score && pendingMs !== null) {
      const value = Number(score[1]);
      if (Number.isFinite(value) && pendingMs >= 0) out.push({ timestampMs: pendingMs, score: value });
      pendingMs = null;
    }
  }
  return out;
}

/** Groups neighbouring samples into one change each, timed where it settles. */
export function groupSceneChanges(
  samples: readonly { timestampMs: number; score: number }[],
  durationMs: number,
): SceneChange[] {
  const sorted = [...samples].sort((a, b) => a.timestampMs - b.timestampMs);
  const groups: { lastMs: number; score: number }[] = [];
  for (const sample of sorted) {
    const current = groups[groups.length - 1];
    if (current && sample.timestampMs - current.lastMs <= GROUP_GAP_MS) {
      current.lastMs = sample.timestampMs;
      current.score = Math.max(current.score, sample.score);
    } else {
      groups.push({ lastMs: sample.timestampMs, score: sample.score });
    }
  }
  const lastUsable = durationMs > 0 ? Math.max(0, durationMs - 100) : Number.POSITIVE_INFINITY;
  return groups.map((group, index) => {
    const next = groups[index + 1];
    // Never past the start of the next change: that frame would show it instead.
    const ceiling = Math.min(lastUsable, next ? next.lastMs - 100 : Number.POSITIVE_INFINITY);
    return {
      timestampMs: Math.max(group.lastMs, Math.min(group.lastMs + SETTLE_MS, ceiling)),
      score: group.score,
    };
  });
}

/**
 * Scores the whole video once. The video is scaled down first: the score is a
 * comparison of two pictures, and 320 pixels across answers it as well as 1280
 * in a fraction of the time.
 */
export async function detectSceneChanges(input: {
  videoPath: string;
  durationMs: number;
  notify?: (msg: string) => void;
}): Promise<SceneChange[]> {
  const notify = input.notify ?? (() => {});
  const bin = await resolveFf("ffmpeg", notify);
  const keyframesOnly = input.durationMs > FULL_DECODE_MAX_MS;
  const filter = [
    ...(keyframesOnly ? [] : [`fps=${SAMPLES_PER_SECOND}`]),
    "scale=320:-2",
    `select='gt(scene,${MIN_SCENE_SCORE})'`,
    "metadata=print:file=-",
  ].join(",");
  const res = await runFf(
    bin,
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      ...(keyframesOnly ? ["-skip_frame", "nokey"] : []),
      "-i",
      input.videoPath,
      "-an",
      "-vf",
      filter,
      "-f",
      "null",
      "-",
    ],
    timeoutFor(input.durationMs),
    SCAN_OUTPUT_CAP,
  );
  if (res.code !== 0) {
    throw new Error(`ffmpeg could not scan the video for scene changes: ${res.stderr.trim().split("\n").pop() ?? `exit ${res.code}`}`);
  }
  return groupSceneChanges(parseSceneScores(res.stdout), input.durationMs);
}
