/**
 * What a `clipy qa run` found, as Markdown for a pull request. Everything in it
 * comes from the run itself: which scripts passed, and what they did before the
 * change when the results of the old version are given. An agent's own account
 * of its work is `clipy proof`; nothing of that kind is taken in here.
 */

import { markdownCell, watchLinkAt } from "../proofEvidence.js";
import type { Outcome, ScriptResult } from "./runner.js";

export interface QaResults {
  results: ScriptResult[];
}

const WORDS: Record<Exclude<Outcome, "not_run">, string> = { passed: "**PASS**", failed: "**FAIL**", needs_person: "**NEEDS A PERSON**" };

/** The results `clipy qa run --json` printed, or null when it is something else. */
export function readResults(json: string): QaResults | null {
  try {
    const raw = JSON.parse(json) as Partial<QaResults> | null;
    const good = Array.isArray(raw?.results) && raw.results.every((r) => typeof r?.name === "string" && Object.hasOwn(WORDS, r.outcome) && Array.isArray(r.steps));
    return good ? (raw as QaResults) : null;
  } catch {
    return null;
  }
}

/** The same script at another size is another test. */
const sameTest = (a: ScriptResult) => (b: ScriptResult) => a.name === b.name && a.screen === b.screen;

/** What the change did, from the same script on the old version and on the new one. */
export function changeWords(now: ScriptResult, before: ScriptResult | undefined): string {
  if (!before) return "not run before";
  if (before.outcome === "needs_person" || now.outcome === "needs_person") return "cannot be compared";
  if (now.outcome === "passed") return before.outcome === "passed" ? "worked before too" : "**fixed: failed before**";
  return before.outcome === "passed" ? "**broken: worked before**" : "failed before too";
}

export function renderQaMarkdown({ results }: QaResults, before?: QaResults): string {
  const passed = results.filter((r) => r.outcome === "passed").length;
  const lines = [passed === results.length ? `### QA: all ${results.length} passed` : `### QA: ${passed} of ${results.length} passed`, ""];
  const watch = results.some((r) => r.watchUrl);
  const head = ["Test", "Result", ...(before ? ["Compared with the old version"] : []), ...(watch ? ["Recording"] : [])];
  lines.push(`| ${head.join(" | ")} |`, `|${"---|".repeat(head.length)}`);
  for (const r of results) {
    const failed = r.steps.find((s) => s.outcome === "failed" || s.outcome === "needs_person");
    const at = failed?.atMs === undefined ? 0 : failed.atMs / 1000;
    const cells = [
      markdownCell(r.title) + (r.screen ? ` (${markdownCell(r.screen)} size)` : ""),
      WORDS[r.outcome],
      ...(before ? [changeWords(r, before.results.find(sameTest(r)))] : []),
      ...(watch ? [r.watchUrl ? `[${failed ? "Watch it fail" : "Watch"}](${failed ? watchLinkAt(r.watchUrl, at) : r.watchUrl})` : ""] : []),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  for (const r of results) if (r.error) lines.push("", `**${markdownCell(r.title)}** stopped at ${markdownCell(r.error)}`);
  lines.push("", "<details><summary>Every step</summary>", "");
  for (const r of results) {
    lines.push(`**${markdownCell(r.title)}**`, "");
    for (const s of r.steps) lines.push(`${s.n}. ${s.outcome === "passed" ? "" : s.outcome === "not_run" ? "(not run) " : `${WORDS[s.outcome]} `}${markdownCell(s.step)}`);
    lines.push("");
    const checks = r.steps.filter((s) => s.step.startsWith("Check ")).length;
    if (!checks) lines.push("This test checks nothing. It only shows that its steps can be done.", "");
  }
  lines.push("</details>", "", "<sub>Done by Clipy from the saved steps, without an AI model. A test that this change also edits proves less: look at it in the diff.</sub>");
  return `${lines.join("\n")}\n`;
}
