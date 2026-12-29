/**
 * A QA script: the steps of a finished run, written so they can be done again
 * without an AI model. It is a small JSON file for the person's own repository,
 * readable and meant to be edited. Controls are named by role and name, the way
 * a person would, never by a position on the screen.
 */

import { oneLine, type RunFile, type RunStep } from "../act/run.js";

/** A control on a page or in a window. `*` in a name matches anything. */
export interface Where {
  role?: string;
  name?: string;
  /** 1 for the first of several alike. Left out when there is only one. */
  nth?: number;
  /** Instead of the rest, in a browser script. */
  css?: string;
}

export const STEP_KINDS = [
  "open", "back", "forward", "reload", "tab", "closetab", "click", "hover", "fill", "type", "press", "select", "scroll", "dialog", "signin", "check", "todo",
] as const;

/** One step. Which fields count depends on `do`. */
export interface QaStep {
  do: (typeof STEP_KINDS)[number];
  on?: Where;
  /** The window it happens in, in a computer script. */
  window?: { app: string; title?: string };
  /** open, and check on an address (with *). A path is taken from baseUrl. */
  url?: string;
  /** open in a computer script: an app or an address. For todo: what is missing. */
  what?: string;
  /** Typed text, a dialog's answer, or the words a check looks for. */
  text?: string;
  /** check: what the field at `on` holds. */
  value?: string;
  /** check: it must not be there. */
  gone?: boolean;
  /** check: a person could press the control at `on`: in sight, not covered, not disabled. */
  usable?: boolean;
  /** check: the page is no wider than the screen, and cuts no words off at its edge. */
  fits?: boolean;
  key?: string;
  options?: string[];
  direction?: string;
  amount?: number;
  /** Where to scroll in an app's window, as parts of its width and height. */
  at?: { x: number; y: number };
  button?: "right" | "middle";
  double?: boolean;
  accept?: boolean;
  tab?: string;
  newTab?: boolean;
}

/** A step as the run log keeps it. null: something was typed and not kept. */
export type Replay = Omit<QaStep, "text" | "value" | "key"> & {
  text?: string | null;
  value?: string | null;
  key?: string | null;
  /** The address had more to it than was kept. */
  cut?: boolean;
};

export interface QaScript {
  clipyQa: 1;
  name: string;
  title: string;
  kind: "browser" | "computer";
  baseUrl?: string;
  /** "mobile", "tablet" or a size such as "1440x900". Browser scripts only. */
  screen?: string;
  /** Values for ${name} in the steps. null: given when it runs. */
  vars?: Record<string, string | null>;
  steps: QaStep[];
}

export class ScriptError extends Error {}

const SCREENS: Record<string, { width: number; height: number; mobile: true }> = {
  mobile: { width: 390, height: 844, mobile: true },
  tablet: { width: 768, height: 1024, mobile: true },
};

/** The page size a script or `--screen` names, or null when it names none. */
export function screenOf(text: string): { width: number; height: number; mobile?: boolean } | null {
  if (Object.hasOwn(SCREENS, text)) return SCREENS[text];
  const size = /^(\d{3,4})x(\d{3,4})$/u.exec(text);
  return size ? { width: Number(size[1]), height: Number(size[2]) } : null;
}

export function slug(text: string, joiner = "-"): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, joiner)
    .replace(new RegExp(`^${joiner}+|${joiner}+$`, "gu"), "")
    .slice(0, 60)
    .replace(new RegExp(`${joiner}+$`, "u"), "");
}

/** Changes every text in a step, however deep. */
function eachText<T>(value: T, change: (text: string) => string): T {
  if (typeof value === "string") return change(value) as T;
  if (Array.isArray(value)) return value.map((one) => eachText(one, change)) as T;
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, eachText(v, change)])) as T;
  return value;
}

/** Text from a run is never read as a variable. */
const literal = (text: string) => text.replace(/\$(?=\$*\{)/gu, "$$$$");

/** Turns a finished run into a script, and says what the person should know about it. */
export function fromRun(file: RunFile, steps: readonly RunStep[], opts: { name?: string; checks?: string[] } = {}): { script: QaScript; warnings: string[] } {
  if (file.kind === "guide") throw new ScriptError("a Guide run points at things and does nothing itself, so there is nothing to repeat");
  if (file.status === "running") throw new ScriptError("that run has not ended yet; finish it first");
  const kind = file.kind === "browser" ? "browser" : "computer";
  const warnings: string[] = [];
  const vars: Record<string, string | null> = {};
  const variable = (hint: string): string => {
    const base = /^[a-z]/u.test(slug(hint, "_")) ? slug(hint, "_") : "text";
    let name = base;
    for (let i = 2; name in vars; i++) name = `${base}_${i}`;
    vars[name] = null;
    return `\${${name}}`;
  };
  const out: QaStep[] = [];
  for (const step of steps) {
    if (!step.ok || step.verdict === "preview") continue;
    const { replay } = step;
    if (!replay) {
      if (["note", "look", "read", "wait"].includes(step.action)) continue;
      const what = oneLine(`${step.action}${step.target ? ` ${step.target}` : ""}${step.note ? ` (${step.note})` : ""}`, 200);
      warnings.push(`Step ${step.n} cannot be repeated as it was: ${what}. Replace the "todo" step, or delete it.`);
      out.push({ do: "todo", what });
      continue;
    }
    const { text, value, key, cut, ...rest } = replay;
    const next: QaStep = eachText(rest, literal);
    if (text !== undefined) next.text = text === null ? variable(replay.on?.name || "answer") : literal(text);
    if (value !== undefined) next.value = value === null ? variable(replay.on?.name || "value") : literal(value);
    if (key !== undefined) next.key = key === null ? variable("key") : literal(key);
    if (cut) warnings.push(`Step ${step.n} opened an address with more after the ? or #, which Clipy does not keep. Add it to the script if the page needs it.`);
    out.push(next);
  }
  const lastWindow = [...out].reverse().find((s) => s.window)?.window;
  for (const text of opts.checks ?? []) out.push({ do: "check", text: literal(text), ...(kind === "computer" && lastWindow ? { window: lastWindow } : {}) });
  if (!out.some((s) => s.do !== "check")) throw new ScriptError("nothing was done in that run, so there is nothing to repeat");

  let baseUrl: string | undefined;
  if (kind === "browser") {
    const first = out.find((s) => s.do === "open" && /^https?:/iu.test(s.url ?? ""))?.url;
    baseUrl = first ? new URL(first).origin : undefined;
    for (const s of out) {
      if (baseUrl && s.url !== undefined && (s.url === baseUrl || s.url.startsWith(`${baseUrl}/`))) s.url = s.url.slice(baseUrl.length) || "/";
    }
  }
  if (file.status !== "done") warnings.push(`That run ended early (${file.status}), so the script may stop before the end of the task.`);
  if (kind === "computer" && file.mode === "drive") warnings.push("That run used the real mouse and keyboard. If an app does not react in the background, run the script with --mode drive.");
  if (!out.some((s) => s.do === "check")) warnings.push('Nothing in it is checked yet: it only shows that the steps can be done. Add a step such as {"do": "check", "text": "Saved"}.');
  const missing = Object.keys(vars);
  if (missing.length) {
    warnings.push(`Typed text is not kept, so the script asks for it: ${missing.join(", ")}. Write the values under "vars", or give them when it runs: --set ${missing[0]}=...`);
  }
  const title = oneLine(file.title || file.task, 120);
  const name = slug(opts.name ?? title) || file.id;
  return {
    script: {
      clipyQa: 1, name, title, kind,
      ...(baseUrl ? { baseUrl } : {}),
      ...(missing.length ? { vars } : {}),
      steps: out,
    },
    warnings,
  };
}

const FIELDS: Record<string, (v: unknown) => boolean> = {
  do: (v) => (STEP_KINDS as readonly unknown[]).includes(v),
  on: (v) => isWhere(v),
  window: (v) => isRecord(v) && typeof v.app === "string" && v.app !== "" && (v.title === undefined || typeof v.title === "string"),
  options: (v) => Array.isArray(v) && v.length > 0 && v.every((one) => typeof one === "string"),
  amount: (v) => typeof v === "number" && v > 0,
  at: (v) => isRecord(v) && Object.keys(v).length === 2 && [v.x, v.y].every((n) => typeof n === "number" && n >= 0 && n <= 1),
  fits: (v) => v === true,
  button: (v) => v === "right" || v === "middle",
  direction: (v) => ["up", "down", "left", "right"].includes(v as string),
  ...Object.fromEntries(["url", "what", "text", "value", "key", "tab"].map((k) => [k, (v: unknown) => typeof v === "string"])),
  ...Object.fromEntries(["gone", "usable", "double", "accept", "newTab"].map((k) => [k, (v: unknown) => typeof v === "boolean"])),
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isWhere(v: unknown): boolean {
  if (!isRecord(v)) return false;
  const keys = Object.keys(v);
  if (keys.some((k) => !["role", "name", "nth", "css"].includes(k))) return false;
  if (v.nth !== undefined && !(Number.isInteger(v.nth) && (v.nth as number) > 0)) return false;
  if (["role", "name", "css"].some((k) => v[k] !== undefined && typeof v[k] !== "string")) return false;
  return Boolean(v.css || v.role || v.name);
}

/** What each kind of step cannot do without, by the kind of script. */
function missingFrom(s: QaStep, kind: QaScript["kind"]): string | null {
  const browser = kind === "browser";
  if (!browser && ["back", "forward", "reload", "tab", "closetab", "hover", "fill", "select", "dialog", "signin"].includes(s.do)) return `"${s.do}" works in browser scripts only`;
  if (!browser && s.on?.css) return "css works in browser scripts only";
  if (s.at && (browser || s.do !== "scroll")) return '"at" is for scrolling in a computer script';
  switch (s.do) {
    case "open": return browser ? (s.url ? null : 'needs "url"') : s.what ? null : 'needs "what"';
    case "click": case "hover": return s.on ? null : 'needs "on"';
    case "fill": case "type": return !s.on ? 'needs "on"' : s.text === undefined ? 'needs "text"' : null;
    case "select": return !s.on ? 'needs "on"' : s.options ? null : 'needs "options"';
    case "press": return s.key ? null : 'needs "key"';
    case "dialog": return s.accept === undefined ? 'needs "accept": true or false' : null;
    case "tab": return s.tab ? null : 'needs "tab"';
    case "check": {
      if (!browser && s.url) return "a computer script has no address to check";
      if (s.value !== undefined && !s.on) return '"value" needs "on"';
      if (!browser && (s.usable || s.fits)) return `"${s.fits ? "fits" : "usable"}" works in browser scripts only`;
      if (s.usable && (!s.on || s.gone)) return s.on ? '"usable" and "gone" do not go together' : '"usable" needs "on"';
      if (s.fits && s.gone) return '"fits" and "gone" do not go together';
      const looksFor = [s.text, s.url, s.on, s.fits].filter((v) => v !== undefined && v !== "");
      return looksFor.length === 1 ? null : `needs one of "text", "url"${browser ? ', "on" or "fits"' : ' or "on"'}`;
    }
    default: return null;
  }
}

/** Reads a script a person may have edited. Every problem is named with its step. */
export function parseScript(json: string, where: string): QaScript {
  const bad = (why: string): never => {
    throw new ScriptError(`${where}: ${why}`);
  };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return bad(`not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isRecord(raw) || raw.clipyQa !== 1) return bad('not a Clipy QA script ("clipyQa": 1 is missing)');
  if (raw.kind !== "browser" && raw.kind !== "computer") return bad('"kind" is browser or computer');
  if (typeof raw.name !== "string" || !raw.name) return bad('"name" is missing');
  if (raw.baseUrl !== undefined && (typeof raw.baseUrl !== "string" || !baseOf(raw.baseUrl))) return bad('"baseUrl" is an http or https address');
  if (raw.screen !== undefined && (raw.kind !== "browser" || typeof raw.screen !== "string" || !screenOf(raw.screen))) return bad('"screen" is mobile, tablet or a size such as 1440x900, in a browser script');
  const vars = raw.vars ?? {};
  if (!isRecord(vars) || Object.values(vars).some((v) => v !== null && typeof v !== "string")) return bad('"vars" holds text, or null for a value given when it runs');
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) return bad('"steps" is empty');
  const kind = raw.kind;
  raw.steps.forEach((step: unknown, i) => {
    if (!isRecord(step)) return bad(`step ${i + 1} is not a step`);
    if (!FIELDS.do(step.do)) return bad(`step ${i + 1}: there is no step called ${JSON.stringify(step.do)}`);
    for (const [key, value] of Object.entries(step)) {
      if (!(key in FIELDS)) bad(`step ${i + 1}: there is no field called "${key}"`);
      if (!FIELDS[key](value)) bad(`step ${i + 1}: "${key}" is not right`);
    }
    const missing = missingFrom(step as unknown as QaStep, kind);
    if (missing) bad(`step ${i + 1} (${String(step.do)}): ${missing}`);
  });
  return { ...(raw as unknown as QaScript), title: typeof raw.title === "string" && raw.title ? raw.title : raw.name };
}

/** An address without a slash at the end, or null. */
export function baseOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return /^https?:$/u.test(parsed.protocol) && !parsed.search && !parsed.hash ? parsed.href.replace(/\/+$/u, "") : null;
  } catch {
    return null;
  }
}

export interface Given {
  baseUrl?: string;
  set?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
}

/** The steps with every value filled in. All that is missing is named at once, before anything is done. */
export function readySteps(script: QaScript, given: Given = {}): QaStep[] {
  const missing = new Set<string>();
  const vars = script.vars ?? {};
  const fill = (text: string): string =>
    text.replace(/\$\$(?=\$*\{)|\$\{([\w-]+)\}/gu, (_whole, name: string | undefined) => {
      if (name === undefined) return "$";
      const value = given.set?.[name] ?? given.env?.[`CLIPY_QA_${name.toUpperCase().replace(/-/gu, "_")}`] ?? vars[name];
      if (typeof value !== "string") missing.add(name);
      return value ?? "";
    });
  const base = given.baseUrl ?? script.baseUrl;
  const root = base ? baseOf(base) : null;
  if (given.baseUrl !== undefined && !root) throw new ScriptError("--base-url is an http or https address");
  const steps = script.steps.map((step, i) => {
    if (step.do === "todo") throw new ScriptError(`${script.name}: step ${i + 1} still has to be written: ${step.what ?? "todo"}`);
    const next = eachText(step, fill);
    if (next.url?.startsWith("/")) {
      if (!root) throw new ScriptError(`${script.name}: step ${i + 1} opens ${next.url}, and there is no baseUrl. Add one, or use --base-url`);
      next.url = `${root}${next.url}`;
    }
    return next;
  });
  if (missing.size) {
    const names = [...missing];
    throw new ScriptError(`${script.name}: no value for ${names.join(", ")}. Use --set ${names[0]}=..., CLIPY_QA_${names[0].toUpperCase().replace(/-/gu, "_")}, or "vars" in the script`);
  }
  return steps;
}

/** `*` matches anything; the exact name always matches itself. */
export function nameMatches(pattern: string, name: string): boolean {
  if (pattern === name) return true;
  if (!pattern.includes("*")) return false;
  return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join("[^]*")}$`, "u").test(name);
}

/** Those with this name, or else those a pattern fits. No name given means all of them; "" means no name. */
export function byName<T extends { name: string }>(all: T[], name: string | undefined): T[] {
  if (name === undefined) return all;
  const exact = all.filter((one) => one.name === name);
  return exact.length ? exact : all.filter((one) => nameMatches(name, one.name));
}

export function describeWhere(on: Where | undefined): string {
  if (!on) return "";
  if (on.css) return on.css;
  return `${on.role ?? "control"}${on.name ? ` "${oneLine(on.name, 80)}"` : on.name === "" ? " without a name" : ""}${on.nth ? ` (number ${on.nth})` : ""}`;
}

/** A step for the report. Typed text is left out: it can come from --set. */
export function describeQaStep(s: QaStep): string {
  const on = describeWhere(s.on);
  const inApp = s.window ? ` in ${s.window.app}` : "";
  switch (s.do) {
    case "open": return `Open ${(s.url ?? s.what ?? "").replace(/[?#].*$/u, "")}`;
    case "back": return "Go back";
    case "forward": return "Go forward";
    case "reload": return "Reload the page";
    case "tab": return `Switch to tab ${s.tab ?? ""}`;
    case "closetab": return `Close tab ${s.tab ?? ""}`.trim();
    case "click": return `${s.button === "right" ? "Right-click" : s.button === "middle" ? "Middle-click" : s.double ? "Double-click" : "Click"} ${on}${inApp}`;
    case "hover": return `Point at ${on}`;
    case "fill": return `Fill in ${on}`;
    case "type": return `Type into ${on}${inApp}`;
    case "press": return `Press ${[...(s.key ?? "")].length === 1 ? "a key" : s.key}${on ? ` on ${on}` : ""}${inApp}`;
    case "select": return `Choose ${(s.options ?? []).map((o) => `"${oneLine(o, 60)}"`).join(", ")} in ${on}`;
    case "scroll": return `Scroll ${s.direction ?? "down"}${on ? ` in ${on}` : ""}${inApp}`;
    case "dialog": return s.accept ? "Accept the question from the page" : "Dismiss the question from the page";
    case "signin": return "The person signs in";
    case "check": return `Check ${checkWords(s)}${inApp}`;
    case "todo": return `To do: ${s.what ?? ""}`;
  }
}

/** What a check looks for: `"Saved" is shown`. The value of a field is left out. */
export function checkWords(c: Pick<QaStep, "text" | "url" | "on" | "value" | "gone" | "usable" | "fits">): string {
  if (c.fits) return "the page fits the width of the screen";
  if (c.url) return `the address ${c.gone ? "is not" : "is"} ${oneLine(c.url, 120)}`;
  if (c.text) return `"${oneLine(c.text, 120)}" is ${c.gone ? "not " : ""}shown`;
  if (c.value !== undefined) return `${describeWhere(c.on)} ${c.gone ? "does not hold" : "holds"} the expected value`;
  if (c.usable) return `${describeWhere(c.on)} can be pressed`;
  return `${describeWhere(c.on)} is ${c.gone ? "not " : ""}there`;
}
