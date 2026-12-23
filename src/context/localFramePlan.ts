/**
 * Picks which moments of an imported video get a frame, on this machine, with
 * no account and no model.
 *
 * Two kinds of evidence say a moment is worth a picture, and they cover each
 * other's blind side. The transcript says where the speaker leaned on the
 * screen ("click this one here"); the scene scan says where the picture
 * changed, whether anyone mentioned it or not. A talk with slides gets a frame
 * per slide, a walkthrough gets the screens it moved through, and a video with
 * neither still gets a start, middle and end so the agent can see what kind of
 * video it is.
 *
 * Pure and deterministic: the same transcript and the same scene changes give
 * the same frames, so a re-run never reshuffles a bundle.
 */

import type { VisualGap, VisualGapReason } from "../context-core/index.js";
import type { SceneChange } from "./sceneChanges.js";

export type LocalFrameSource = "requested" | "spoken_reference" | "opening" | "scene_change" | "overview";

export interface LocalFramePick {
  timestampMs: number;
  source: LocalFrameSource;
  /** Why this moment has a frame, written into the document beside it. */
  caption?: string;
}

/** Fewest and most frames an import picks without being told a number. */
export const MIN_AUTO_FRAMES = 4;
export const MAX_AUTO_FRAMES = 24;
/** What --max-frames accepts. */
export const MAX_FRAMES_LIMIT = 60;

/** Two picks closer than this would show the same thing. */
const MIN_SPACING_MS = 3_000;
/** A reference is spoken as the thing appears, so look a moment after it. */
const SPOKEN_REFERENCE_OFFSET_MS = 1_500;
/** Below this many picks, add overview samples so the video is never unseen. */
const OVERVIEW_FLOOR = 3;

/**
 * Four frames for a short clip and one more for each minute, up to 24. A bug
 * repro of thirty seconds needs several looks; an hour-long talk does not need
 * sixty.
 */
export function defaultFrameBudget(durationMs: number): number {
  const minutes = Math.max(0, Math.floor(durationMs / 60_000));
  return Math.min(MAX_AUTO_FRAMES, MIN_AUTO_FRAMES + minutes);
}

/** A frame cannot help with "the link is in the description", and an empty
 *  transcript is covered by the scene scan and the overview samples. */
const FRAMEABLE_GAPS: ReadonlySet<VisualGapReason> = new Set(["bare_deixis", "dashboard_ui", "garbled_command"]);

function captionForGap(gap: VisualGap): string {
  const said = gap.excerpt.replace(/\s+/g, " ").trim();
  const quoted = said ? `: "${said}"` : "";
  // The match is a phrase, not a gesture: "tricks like this" trips it too. So
  // the caption says why the frame was taken, never what the speaker did.
  if (gap.reason === "garbled_command") return `Taken because a command is being read out here; check it against this frame${quoted}`;
  if (gap.reason === "dashboard_ui") return `Taken because the words here describe an interface${quoted}`;
  return `Taken because the words here lean on the screen${quoted}`;
}

/** Evenly spaced picks out of a longer list, keeping the first and the last. */
function spread<T>(items: readonly T[], count: number): T[] {
  if (count <= 0) return [];
  if (items.length <= count) return [...items];
  if (count === 1) return [items[0]];
  const out: T[] = [];
  for (let i = 0; i < count; i += 1) out.push(items[Math.round((i * (items.length - 1)) / (count - 1))]);
  return out;
}

export interface LocalFramePlanInput {
  durationMs: number;
  /** --frame-at times. Always kept, and never counted against the budget. */
  requestedMs: readonly number[];
  /** Where the transcript is blind (the sufficiency report's gaps). */
  gaps: readonly VisualGap[];
  /** Where the picture changed; empty when the scan was skipped or failed. */
  sceneChanges: readonly SceneChange[];
  /** --max-frames, or the default for this length. */
  budget?: number;
}

export function planLocalFrames(input: LocalFramePlanInput): LocalFramePick[] {
  const durationMs = Math.max(0, input.durationMs);
  const lastMs = durationMs > 0 ? Math.max(0, durationMs - 100) : Number.POSITIVE_INFINITY;
  const clamp = (t: number): number => Math.max(0, Math.min(Math.round(t), lastMs));
  const budget = Math.max(0, Math.min(MAX_FRAMES_LIMIT, input.budget ?? defaultFrameBudget(durationMs)));

  const picks: LocalFramePick[] = [];
  const free = (t: number): boolean => picks.every((p) => Math.abs(p.timestampMs - t) >= MIN_SPACING_MS);
  const autoCount = (): number => picks.filter((p) => p.source !== "requested").length;

  for (const t of input.requestedMs) {
    if (Number.isFinite(t) && t >= 0) picks.push({ timestampMs: clamp(t), source: "requested" });
  }

  // Spoken references first, because the speaker chose those moments. They get
  // at most half the budget when the picture also changes, so a presenter who
  // says "right here" fifty times does not crowd out every unspoken change.
  const frameable = input.gaps.filter((g) => FRAMEABLE_GAPS.has(g.reason));
  const spokenShare = input.sceneChanges.length > 0 ? Math.ceil(budget / 2) : budget;
  for (const gap of spread(frameable, spokenShare)) {
    if (autoCount() >= budget) break;
    const t = clamp(gap.timestampMs + SPOKEN_REFERENCE_OFFSET_MS);
    if (free(t)) picks.push({ timestampMs: t, source: "spoken_reference", caption: captionForGap(gap) });
  }

  // A scene change shows the picture AFTER it changed, so the one state no
  // change can show is the first. A walkthrough usually opens on the screen
  // everything else is compared with.
  const firstChangeMs = input.sceneChanges.reduce((min, c) => Math.min(min, c.timestampMs), Number.POSITIVE_INFINITY);
  if (Number.isFinite(firstChangeMs) && firstChangeMs >= MIN_SPACING_MS && autoCount() < budget) {
    const t = clamp(Math.min(1_000, firstChangeMs / 2));
    if (free(t)) picks.push({ timestampMs: t, source: "opening", caption: "How the video opens, before the picture first changes" });
  }

  // Then the strongest changes of picture, wherever they fall.
  const strongestFirst = [...input.sceneChanges].sort((a, b) => b.score - a.score || a.timestampMs - b.timestampMs);
  for (const change of strongestFirst) {
    if (autoCount() >= budget) break;
    const t = clamp(change.timestampMs);
    if (free(t)) picks.push({ timestampMs: t, source: "scene_change", caption: "The picture changed here" });
  }

  // A video nobody pointed at and whose picture never moved (one slide, one
  // face) still gets looked at.
  if (budget > 0 && picks.length < Math.min(OVERVIEW_FLOOR, budget) && durationMs > 0) {
    for (const fraction of [0.1, 0.5, 0.9]) {
      if (autoCount() >= budget || picks.length >= OVERVIEW_FLOOR) break;
      const t = clamp(durationMs * fraction);
      if (free(t)) {
        picks.push({
          timestampMs: t,
          source: "overview",
          caption: "Overview sample of the video, not a selected moment",
        });
      }
    }
  }

  return picks.sort((a, b) => a.timestampMs - b.timestampMs);
}
