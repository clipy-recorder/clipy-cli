/** Asking the person, for the browser: the shared question and dialog of
 *  src/act/confirm.ts, with the page's address in it. */

import { askOnScreen as askShared, CONFIRM_TIMEOUT_MS, type ConfirmAnswer, type ConfirmRequest } from "../act/confirm.js";
import { oneLine } from "../act/run.js";

export interface Question {
  /** What the agent wants to do: `Click button "Delete"`. */
  what: string;
  /** Why this one needs a yes. */
  why: string;
  /** The page's address. */
  where: string;
  agent: string | null;
}

/** `stop` fires when the session ends first; that counts as no. */
export type Ask = (question: Question, stop: AbortSignal) => Promise<ConfirmAnswer>;

export function toRequest(q: Question): ConfirmRequest {
  // Each part has its own bound, so a long button name cannot push the site out.
  return { action: `${oneLine(q.what, 150)} on ${oneLine(q.where, 80)}`, why: q.why, agent: q.agent };
}

/** The system's own dialog, or nobody. */
export const askOnScreen: Ask = async (question, stop) => {
  if (stop.aborted) return "no";
  const answer = await askShared(toRequest(question), CONFIRM_TIMEOUT_MS, stop);
  return stop.aborted ? "no" : answer;
};
