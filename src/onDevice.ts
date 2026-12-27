/**
 * Where a `--local` recording made by the Clipy app gets its transcript.
 *
 * Signed in, the app sends the audio to Clipy, which is faster and more
 * accurate; the video and screenshots stay on the computer. `--on-device` turns
 * that off for one recording and `clipy speech on-device` for all of them:
 * nothing is sent then, and a recording that cannot stay here is not made.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { bridgeRequest, type BridgeInfo } from "./macBridge.js";

const FILE = "recordings.json";

export const ON_DEVICE_COMMAND = "clipy speech on-device";
export const ONLINE_COMMAND = "clipy speech online";

/** The CLI's config folder. */
export function configDir(): string {
  return join(process.env.XDG_CONFIG_HOME?.trim() ? process.env.XDG_CONFIG_HOME : join(homedir(), ".config"), "clipy");
}

/** Whether the person keeps every recording on this computer. `dir` is the CLI's config folder. */
export function keepsOnDevice(dir: string): boolean {
  const path = join(dir, FILE);
  if (!existsSync(path)) return false;
  const stored = JSON.parse(readFileSync(path, "utf8")) as { onDevice?: unknown };
  return stored.onDevice === true;
}

export function setKeepsOnDevice(dir: string, onDevice: boolean): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, FILE), `${JSON.stringify({ onDevice }, null, 2)}\n`);
}

/** Who writes the transcript: Clipy online, or a speech model on this computer (or the app's own key). */
export type AudioGoesTo = "clipy" | "this-computer";

export type LocalAudioPlan = { ok: true; onDevice: boolean; audioTo: AudioGoesTo } | { ok: false; reason: string };

/**
 * What the app will do with the audio, from its `status`. An app that does not
 * know `onDevice` would send it anyway, so with `wanted` that is a refusal.
 */
export function planLocalAudio(
  app: { edition?: "cloud" | "local"; appVersion?: string },
  status: Record<string, unknown>,
  wanted: boolean,
): LocalAudioPlan {
  // Clipy Local has no account and sends nothing to Clipy.
  if (app.edition === "local" || (status.signedIn === false && status.onDevice !== true)) {
    return { ok: true, onDevice: false, audioTo: "this-computer" };
  }
  if (!wanted) {
    const stays = status.signedIn === false || status.recordingsOnDevice === true;
    return { ok: true, onDevice: false, audioTo: stays ? "this-computer" : "clipy" };
  }
  if (status.onDevice === true) return { ok: true, onDevice: true, audioTo: "this-computer" };
  return {
    ok: false,
    reason: `nothing was recorded: you asked for recordings to stay on this computer, and this Clipy app${app.appVersion ? ` (v${app.appVersion})` : ""} would send the audio to Clipy. Update Clipy from https://clipy.online/download, sign out in the app, or allow it with ${ONLINE_COMMAND}`,
  };
}

/** Settles where the audio goes before anything is recorded. Throws when the take has to stay here and cannot. */
export async function settleLocalAudio(info: BridgeInfo, flag = false): Promise<Extract<LocalAudioPlan, { ok: true }>> {
  let wanted = flag;
  try {
    wanted = wanted || keepsOnDevice(configDir());
  } catch (e) {
    throw new Error(`could not read whether recordings stay on this computer (${(e as Error).message}). Choose again: ${ON_DEVICE_COMMAND}, or ${ONLINE_COMMAND}`);
  }
  // No answer counts as an app that sends the audio.
  const status = info.edition === "local" ? {} : await bridgeRequest(info, "status").catch(() => ({}));
  const plan = planLocalAudio(info, status, wanted);
  if (!plan.ok) throw new Error(plan.reason);
  return plan;
}

/** After a start: the app must say the take stays here, or it is thrown away. */
export async function discardUnlessKept(info: BridgeInfo, audio: { onDevice: boolean }, started: Record<string, unknown>): Promise<void> {
  if (!audio.onDevice || started.onDevice === true) return;
  await bridgeRequest(info, "abort").catch(() => {});
  throw new Error("the Clipy app did not keep the recording on this computer, so it was thrown away. Update Clipy from https://clipy.online/download and try again");
}

/** One line for the person, before or as the recording starts. */
export function audioNote(audioTo: AudioGoesTo): string {
  return audioTo === "clipy"
    ? "The video and screenshots stay on this computer. The audio goes to Clipy for the transcript, and the text for the key moments. To keep it all here, add --on-device."
    : "The video and screenshots stay on this computer, and nothing is sent to Clipy.";
}
