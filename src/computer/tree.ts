/**
 * A window as Clipy reads it: the driver's accessibility rows, turned into
 * numbered lines for an agent and into targets for the safety gate.
 */

import { createHash } from "node:crypto";
import { oneLine } from "../act/run.js";
import { classify, type ActTarget } from "../act/safety.js";
import { byName, type Where } from "../qa/script.js";
import type { DriverResult } from "./driverClient.js";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Row {
  /** The driver's number for it, shown as #N. */
  index: number;
  token: string;
  role: string;
  label: string;
  value: string;
  description: string;
  automationId: string;
  placeholder: string;
  enabled: boolean;
  selected: boolean;
  password: boolean;
  focused: boolean;
  parent: number | null;
  depth: number;
  /** In pixels of the window's screenshot, when the driver gave usable ones. */
  box: Rect | null;
}

/** Text without a handle: labels, headings, containers. */
export interface Text {
  role: string;
  label: string;
  parent: number | null;
  depth: number;
  box: Rect | null;
}

export interface WindowState {
  pid: number;
  windowId: number;
  app: string;
  /** The app's file name, where the shown one is translated. */
  program?: string;
  title: string;
  snapshotId: string;
  rows: Row[];
  texts: Text[];
  width: number;
  height: number;
  /** The tree could not be read in full. */
  partial: boolean;
  /** Changes when anything in the tree does. */
  fingerprint: string;
  image: { data: string; mimeType: string } | null;
  takenAt: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function rect(v: unknown): Rect | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const box = { x: num(r.x), y: num(r.y), w: num(r.w), h: num(r.h) };
  return box.w > 0 && box.h > 0 ? box : null;
}

const PASSWORD_ROLE = /password|securetextfield/iu;

const FIELD_ROLE = /text|entry|edit|document|field|combo|password|search/iu;

/** The app's description, without the hints the driver adds for its own callers. */
function ownWords(description: string): string {
  return description
    .split("; ")
    .filter((part) => !/^(?:unlabelled |closed menu with|not expanded:|off-screen: |element actions still reach it|\d+(?:st|nd|rd|th) of \d+ .* in this window)/u.test(part))
    .join("; ")
    .trim();
}

/** On a Mac elements_complete is false for every window; truncated is what says a list was cut. */
function isPartial(d: Record<string, unknown>): boolean {
  if (d.truncated === true || d.degraded === true) return true;
  return d.elements_complete === false && d.truncated !== false;
}

/** Reads one `get_window_state` answer made with tree_format "both". */
export function readWindowState(result: DriverResult, pid: number, windowId: number): WindowState {
  const d = result.data;
  const bounds = (d.window_bounds ?? {}) as Record<string, unknown>;
  const width = num(d.screenshot_width) || num(bounds.width);
  const height = num(d.screenshot_height) || num(bounds.height);
  const inside = (box: Rect | null) => {
    // Some toolkits report every control at the same off-window spot.
    if (!box || box.x + box.w <= 0 || box.y + box.h <= 0) return null;
    return width > 0 && height > 0 && (box.x >= width || box.y >= height) ? null : box;
  };
  const scaleX = num(bounds.width) > 0 && width > 0 ? width / num(bounds.width) : 1;
  const scaleY = num(bounds.height) > 0 && height > 0 ? height / num(bounds.height) : 1;
  const place = (e: Record<string, unknown>): Rect | null => {
    const shot = rect(e.screenshot_frame);
    if (shot) return inside(shot);
    const f = rect(e.frame);
    if (!f) return null;
    return inside({ x: (f.x - num(bounds.x)) * scaleX, y: (f.y - num(bounds.y)) * scaleY, w: f.w * scaleX, h: f.h * scaleY });
  };

  const rows: Row[] = [];
  for (const e of Array.isArray(d.elements) ? (d.elements as Array<Record<string, unknown>>) : []) {
    const token = str(e.element_token);
    if (!token || typeof e.element_index !== "number") continue;
    const role = str(e.role);
    const password = e.is_password === true || PASSWORD_ROLE.test(role.replace(/\s/gu, "")) || PASSWORD_ROLE.test(str(e.subrole));
    rows.push({
      index: e.element_index,
      token,
      role: str(e.subrole) === "AXSearchField" ? "search field" : role,
      // An unlabelled field is reported with its contents as the label. Contents
      // are not a name: they would end up in the steps and in the safety words.
      label: str(e.value) !== "" && str(e.label) === str(e.value) && FIELD_ROLE.test(role) ? "" : str(e.label),
      value: str(e.value),
      description: ownWords(str(e.description)),
      automationId: str(e.automation_id),
      placeholder: str(e.placeholder),
      enabled: e.enabled !== false,
      selected: e.selected === true,
      password,
      focused: e.focused === true,
      parent: typeof e.parent_index === "number" ? e.parent_index : null,
      depth: num(e.depth),
      box: place(e),
    });
  }
  const texts: Text[] = [];
  for (const o of Array.isArray(d.observations) ? (d.observations as Array<Record<string, unknown>>) : []) {
    const label = str(o.label) || str(o.value);
    texts.push({
      role: str(o.role),
      label,
      parent: typeof o.parent_index === "number" ? o.parent_index : null,
      depth: num(o.depth),
      box: place(o),
    });
  }
  const state: WindowState = {
    pid,
    windowId,
    app: str(d.app_name),
    title: str(d.window_title),
    snapshotId: str(d.snapshot_id),
    rows,
    texts,
    width,
    height,
    partial: isPartial(d),
    fingerprint: "",
    image: result.image,
    takenAt: Date.now(),
  };
  keepPasswords(state);
  state.fingerprint = fingerprint(state);
  return state;
}

/**
 * Whatever a password field holds stays here and goes nowhere. An app can give
 * such a field an ordinary role, so its names count too, by the gate's own
 * rule, and for one without a name the words beside it.
 */
function keepPasswords(s: WindowState): void {
  const secret = new Set<number>();
  for (const r of s.rows) {
    const target = targetOf(s, r);
    const beside = r.label || !FIELD_ROLE.test(r.role) || r.parent === null ? [] : s.texts.filter((t) => t.parent === r.parent && t.label).map((t) => t.label);
    if (classify({ type: "read" }, { ...target, altNames: [...(target.altNames ?? []), ...beside] }).risk === "refuse") r.password = true;
    if (r.password) secret.add(r.index);
  }
  if (secret.size === 0) return;
  // What stands inside the field can be its contents as well.
  const byIndex = new Map(s.rows.map((r) => [r.index, r]));
  const within = (parent: number | null): boolean => {
    for (let at = parent, steps = 0; at !== null && steps < 50; at = byIndex.get(at)?.parent ?? null, steps++) if (secret.has(at)) return true;
    return false;
  };
  for (const r of s.rows) {
    if (r.password || within(r.parent)) r.value = "";
    if (within(r.parent)) r.label = "";
  }
  s.texts = s.texts.filter((t) => !within(t.parent));
}

function fingerprint(s: WindowState): string {
  const hash = createHash("sha256");
  hash.update(s.title);
  for (const r of s.rows) {
    hash.update(`\n${r.role}|${r.label}|${r.value}|${r.enabled}|${r.selected}|${r.box ? `${r.box.x},${r.box.y},${r.box.w},${r.box.h}` : ""}`);
  }
  for (const t of s.texts) hash.update(`\n${t.role}|${t.label}`);
  // A window without a tree can only be compared by its picture.
  if (s.rows.length === 0 && s.image) hash.update(s.image.data);
  return hash.digest("hex").slice(0, 16);
}

const DIALOG_ROLE = /dialog|alert|sheet/iu;
const PLAIN_TEXT_ROLE = /label|static ?text|heading|paragraph|^text$/iu;

/** Title and wording of the dialog a row sits in, or undefined. */
function dialogText(s: WindowState, row: Row | null): string | undefined {
  const inDialog =
    s.texts.some((t) => t.depth === 0 && DIALOG_ROLE.test(t.role)) ||
    (() => {
      for (let at = row; at; at = s.rows.find((r) => r.index === at!.parent) ?? null) {
        if (DIALOG_ROLE.test(at.role)) return true;
        if (at.parent === null || at.parent === at.index) break;
      }
      const box = row?.box;
      return Boolean(
        box &&
          s.texts.some(
            (t) => DIALOG_ROLE.test(t.role) && t.box && box.x >= t.box.x && box.y >= t.box.y && box.x + box.w <= t.box.x + t.box.w && box.y + box.h <= t.box.y + t.box.h,
          ),
      );
    })();
  if (!inDialog) return undefined;
  const words = [s.title, ...s.texts.filter((t) => PLAIN_TEXT_ROLE.test(t.role) || DIALOG_ROLE.test(t.role)).map((t) => t.label)];
  return oneLine([...new Set(words.filter(Boolean))].join(". "), 600);
}

/** What the safety gate is told about a row, or about the bare window. */
export function targetOf(s: WindowState, row: Row | null): ActTarget {
  const dialog = dialogText(s, row);
  const place = { app: s.app, ...(s.program ? { program: s.program } : {}), title: s.title };
  if (!row) return { ...place, ...(dialog ? { dialog } : {}) };
  // Text the row wraps names it when it has no name of its own.
  const inner = row.label ? [] : s.texts.filter((t) => t.parent === row.index && t.label).map((t) => t.label);
  const names = [row.label, ...inner, row.placeholder, row.description, row.automationId].filter((n) => n.trim() !== "");
  return {
    ...place,
    role: row.role,
    ...(names[0] ? { name: names[0] } : {}),
    ...(names.length > 1 ? { altNames: names.slice(1) } : {}),
    ...(row.password ? { password: true } : {}),
    ...(dialog ? { dialog } : {}),
  };
}

/** A row in the words of a QA script. */
export function whereOf(s: WindowState, row: Row): Where {
  const name = targetOf(s, row).name ?? "";
  const alike = rowsNamed(s, { role: row.role, name });
  return { role: row.role, name, ...(alike.length > 1 ? { nth: alike.indexOf(row) + 1 } : {}) };
}

/** The rows a QA script means, in the window's own order. */
export function rowsNamed(s: WindowState, on: Where): Row[] {
  const all = s.rows.filter((r) => on.role === undefined || r.role === on.role).map((row) => ({ row, name: targetOf(s, row).name ?? "" }));
  return byName(all, on.name).map((one) => one.row);
}

/** The smallest row under a point of the screenshot, or null. */
export function rowAt(s: WindowState, x: number, y: number): Row | null {
  let best: Row | null = null;
  for (const r of s.rows) {
    const b = r.box;
    if (!b || x < b.x || y < b.y || x >= b.x + b.w || y >= b.y + b.h) continue;
    if (!best || b.w * b.h <= best.box!.w * best.box!.h) best = r;
  }
  return best;
}

function sameRow(a: Row, b: Row): boolean {
  return a.role === b.role && a.label === b.label && a.automationId === b.automationId && a.description === b.description && a.password === b.password;
}

function parentLabel(s: WindowState, r: Row): string {
  const p = s.rows.find((x) => x.index === r.parent);
  return p ? `${p.role}|${p.label}` : "";
}

/** What stands before, after and next to a row. */
function surroundings(s: WindowState, r: Row): string {
  const i = s.rows.indexOf(r);
  const near = [s.rows[i - 1], s.rows[i + 1]].map((x) => (x ? `${x.role}|${x.label}|${x.description}` : ""));
  const texts = r.parent === null ? [] : s.texts.filter((t) => t.parent === r.parent).map((t) => t.label);
  return JSON.stringify([near, texts]);
}

/** It shows which way it is set, and pressing it turns it the other way. */
const SWITCH_ROLE = /check|switch|toggle/iu;

/**
 * The row the agent saw, in a fresh reading of the same window. Null when it
 * is gone, when there is no telling which one it is now, or when it is a switch
 * that was turned since: pressing it would undo that.
 */
export function findAgain(before: WindowState, row: Row, now: WindowState): Row | null {
  const found = sameAgain(before, row, now);
  const turned = found && SWITCH_ROLE.test(row.role) && (found.value !== row.value || found.selected !== row.selected);
  return turned ? null : found;
}

function sameAgain(before: WindowState, row: Row, now: WindowState): Row | null {
  const alike = (s: WindowState) => s.rows.filter((r) => sameRow(r, row) && parentLabel(s, r) === parentLabel(before, row));
  const [then, matches] = [alike(before), alike(now)];
  // One of two alike that is left may be the other one.
  if (matches.length === 0 || matches.length !== then.length) return null;
  if (matches.length === 1) return matches[0];
  // Several alike: only the one in the same place, beside the same things.
  const match = matches[then.indexOf(row)];
  return match && surroundings(now, match) === surroundings(before, row) ? match : null;
}

const MAX_LINES = 220;

/** The window for an agent: one line per thing it can act on, plus plain text. */
export function renderTree(s: WindowState, opts: { find?: string; maxLines?: number } = {}): string {
  const max = opts.maxLines ?? MAX_LINES;
  const needle = opts.find?.trim().toLowerCase();
  const lines: string[] = [];
  const shown = new Set<string>();
  for (const r of s.rows) {
    const inner = r.label ? "" : s.texts.filter((t) => t.parent === r.index && t.label).map((t) => t.label).join(" ");
    const name = r.label || inner || r.placeholder;
    const facts = [
      r.password ? "password field, only the person types here" : "",
      r.value && r.value !== name ? `value: "${oneLine(r.value, 300)}"` : "",
      !r.password && r.description && r.description !== name ? `(${oneLine(r.description, 100)})` : "",
      r.selected ? "[selected]" : "",
      r.enabled ? "" : "[disabled]",
      r.box ? `@${Math.round(r.box.x + r.box.w / 2)},${Math.round(r.box.y + r.box.h / 2)}` : "",
    ].filter(Boolean);
    lines.push(`#${r.index} ${r.role}${name ? ` "${oneLine(name, 160)}"` : ""}${facts.length ? ` ${facts.join(" ")}` : ""}`);
    shown.add(name);
  }
  for (const t of s.texts) {
    if (!t.label || t.depth === 0 || shown.has(t.label)) continue;
    shown.add(t.label);
    lines.push(`${t.role} "${oneLine(t.label, 300)}"`);
  }
  const wanted = needle ? lines.filter((l) => l.toLowerCase().includes(needle)) : lines;
  const cut = wanted.slice(0, max);
  if (wanted.length > cut.length) cut.push(`(${wanted.length - cut.length} more lines: use find to narrow it down)`);
  if (needle && wanted.length === 0) cut.push(`(nothing here contains "${oneLine(needle, 60)}", out of ${lines.length} lines)`);
  if (!needle && lines.length === 0) cut.push("(this window has no readable parts: use the picture and x, y)");
  return cut.join("\n");
}
