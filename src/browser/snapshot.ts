/**
 * A page as compact text: one line per thing worth knowing, and a short ref
 * (@e1) for everything that can be acted on. Built from Chrome's accessibility
 * tree, so shadow DOM is already flattened and hidden parts are left out.
 *
 * The idea, the ref form and the list of interactive roles come from
 * vercel-labs/agent-browser (Apache-2.0), cli/src/native/snapshot.rs at commit
 * 4afc37cda839e2b6c6811c8967cfea98e8193492, changed: rewritten in TypeScript,
 * Iframe left out of the roles, and refs tied to the document they came from.
 * See THIRD_PARTY_NOTICES.md.
 */

import type { ActTarget } from "../act/safety.js";

export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  description?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

export const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "checkbox", "radio", "combobox", "listbox", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "searchbox", "slider", "spinbutton", "switch", "tab", "treeitem", "DisclosureTriangle",
  "ColorWell",
  // Chrome's own spellings for the same things.
  "ToggleButton", "PopUpButton", "Date", "DateTime", "InputTime",
]);

/** Structure worth a line even without a name of its own. */
const LANDMARKS = new Set([
  "dialog", "alertdialog", "alert", "form", "navigation", "main", "table", "row", "list", "listitem", "menu", "menubar",
  "tablist", "tree", "grid", "status", "banner", "contentinfo", "search", "article", "region",
]);
const NOISE = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);

export const str = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/** One line, no control or invisible characters: page text cannot fake a line of ours. */
export function flat(text: string, max: number): string {
  const one = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function axRole(node: AxNode): string {
  return str(node.role?.value);
}
export function axName(node: AxNode): string {
  return str(node.name?.value);
}
export function axProp(node: AxNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

/** Which way a checkbox, switch or toggle button is set. Empty for anything
 *  that a click does not turn the other way. */
export function axState(node: AxNode): string {
  if (/radio/iu.test(axRole(node))) return "";
  const state = axProp(node, "checked") ?? axProp(node, "pressed");
  return state === undefined ? "" : String(state);
}

export interface FrameTree {
  /** The frame's accessibility nodes, root first. */
  nodes: AxNode[];
  /** Child frames by the backend id of the iframe element that holds them. */
  children: Map<number, FrameTree>;
  /** Plain elements that act on a click, by backend id, with their text. */
  hands: Map<number, string>;
  /** Fields whose value is never shown. */
  secrets: Set<number>;
  /** The other fields, as the gate sees them. */
  fields: Map<number, ActTarget>;
  url: string;
  /** Gives the element its ref. */
  ref: (backendNodeId: number, role: string, name: string, state: string) => string;
}

export interface RenderOptions {
  /** Only things that can be acted on, and the headings and dialogs around them. */
  interactive?: boolean;
  maxChars?: number;
  /** Decides whether a value may be shown at all. */
  hideValue: (field: ActTarget, value: string) => boolean;
}

export interface Rendered {
  text: string;
  truncated: boolean;
  refs: number;
}

const MAX_OPTIONS = 40;
export const DEFAULT_SNAPSHOT_CHARS = 24_000;

export function renderSnapshot(root: FrameTree, options: RenderOptions): Rendered {
  const lines: string[] = [];
  const max = options.maxChars ?? DEFAULT_SNAPSHOT_CHARS;
  let used = 0;
  let truncated = false;
  let refs = 0;
  const emit = (depth: number, line: string): void => {
    if (truncated) return;
    const full = `${"  ".repeat(Math.min(depth, 12))}${line}`;
    if (used + full.length + 1 > max) {
      truncated = true;
      return;
    }
    used += full.length + 1;
    lines.push(full);
  };

  const frame = (tree: FrameTree, depth: number): void => {
    const byId = new Map(tree.nodes.map((node) => [node.nodeId, node]));
    const seen = new Set<string>();
    const visit = (node: AxNode, level: number, parentName: string): void => {
      if (truncated || seen.has(node.nodeId)) return;
      seen.add(node.nodeId);
      const children = (at: number, name: string) => {
        for (const id of node.childIds ?? []) {
          const child = byId.get(id);
          if (child) visit(child, at, name);
        }
      };
      const role = axRole(node);
      const backend = node.backendDOMNodeId;
      const hand = backend !== undefined ? tree.hands.get(backend) : undefined;
      if (NOISE.has(role)) return;
      if (node.ignored && hand === undefined) return children(level, parentName);
      const name = flat(axName(node), 160);

      const inner = backend !== undefined ? tree.children.get(backend) : undefined;
      if (inner) {
        emit(level, `iframe${name ? ` "${name}"` : ""} ${flat(inner.url, 120)}`);
        frame(inner, level + 1);
        return;
      }
      if (role === "RootWebArea") return children(level, "");
      if (role === "MenuListPopup") {
        // The options of a plain list, chosen by name with `select`.
        const options = optionsIn(node, byId);
        const names = options.slice(0, MAX_OPTIONS).map((n) => JSON.stringify(flat(axName(n), 60)));
        emit(level, `options: ${names.join(", ")}${options.length > MAX_OPTIONS ? `, and ${options.length - MAX_OPTIONS} more` : ""}`);
        return;
      }

      const secret = backend !== undefined && tree.secrets.has(backend);
      if (INTERACTIVE_ROLES.has(role) || secret || hand !== undefined || (role === "generic" && axProp(node, "editable"))) {
        const shown = name || flat(hand ?? "", 160);
        const kind = INTERACTIVE_ROLES.has(role) ? role : hand !== undefined ? "clickable" : "editable";
        const parts = [kind];
        if (shown) parts.push(`"${shown}"`);
        if (backend !== undefined) {
          parts.push(`[${tree.ref(backend, role, axName(node), axState(node))}]`);
          refs++;
        }
        const value = flat(str(node.value?.value), 120);
        if (secret) parts.push("(secret: only the person fills this)");
        else if (value && value !== shown) parts.push(options.hideValue((backend !== undefined && tree.fields.get(backend)) || { role: "textbox", name: shown }, value) ? "value=(hidden)" : `value="${value}"`);
        for (const flag of ["checked", "pressed", "selected", "expanded"]) {
          const state = axProp(node, flag);
          if (state !== undefined && state !== "false" && state !== false) parts.push(`(${flag})`);
          else if (flag === "expanded" && state === false) parts.push("(collapsed)");
        }
        if (axProp(node, "disabled") === true) parts.push("(disabled)");
        if (axProp(node, "required") === true) parts.push("(required)");
        if (axProp(node, "focused") === true) parts.push("(focused)");
        emit(level, parts.join(" "));
        // What is inside a button is already its name; a list of options or a field with buttons is not.
        const nested = role === "listbox" || role === "combobox" || role === "treeitem" || hand !== undefined || role === "option";
        if (nested && !secret) children(level + 1, shown);
        return;
      }

      if (role === "heading") {
        emit(level, `heading "${name}"${axProp(node, "level") ? ` level=${str(axProp(node, "level"))}` : ""}`);
        const linked = (node.childIds ?? []).some((id) => byId.has(id) && hasInteractive(byId.get(id)!, byId));
        if (linked) children(level + 1, name);
        return;
      }
      if (role === "StaticText") {
        if (!options.interactive && name && name !== parentName) emit(level, `text "${name}"`);
        return;
      }
      if (role === "image") {
        if (name && !options.interactive) emit(level, `image "${name}"`);
        return;
      }
      if (LANDMARKS.has(role) && (name || !options.interactive || role === "dialog" || role === "alertdialog")) {
        // A list item or row that only wraps one text is that text.
        emit(level, `${role}${name ? ` "${name}"` : ""}`);
        return children(level + 1, name);
      }
      children(level, name || parentName);
    };
    const top = tree.nodes.find((node) => node.parentId === undefined || !byId.has(node.parentId)) ?? tree.nodes[0];
    if (top) visit(top, depth, "");
  };
  frame(root, 0);
  if (truncated) lines.push("… the page is longer than this. Use --interactive, or `get text` with a selector for one part.");
  return { text: lines.join("\n"), truncated, refs };
}

/** Where a line stands on the page does not matter for whether it is new, and neither does the focus. */
const bare = (line: string) => line.trim().replace(" (focused)", "");

/**
 * What a page shows now and did not show before, and what is gone, in the
 * order of the page. null when most of it is new: then the page itself says it
 * better.
 */
export function pageChanges(before: readonly string[], now: readonly string[]): { added: string[]; gone: string[] } | null {
  const left = new Map<string, number>();
  for (const line of before) left.set(bare(line), (left.get(bare(line)) ?? 0) + 1);
  const added = now.filter((line) => {
    const count = left.get(bare(line)) ?? 0;
    if (count) left.set(bare(line), count - 1);
    return !count;
  });
  const size = (lines: readonly string[]) => lines.reduce((sum, line) => sum + line.trim().length + 1, 0);
  if (size(added) > size(now) / 2) return null;
  const gone: string[] = [];
  for (const line of before) {
    const count = left.get(bare(line)) ?? 0;
    if (count) {
      left.set(bare(line), count - 1);
      gone.push(line);
    }
  }
  return { added, gone };
}

/** The first lines that fit, and whether that was all. */
export function firstLines(lines: readonly string[], max: number): { text: string; all: boolean } {
  let used = 0;
  const kept: string[] = [];
  for (const line of lines) {
    if ((used += line.length + 1) > max) return { text: kept.join("\n"), all: false };
    kept.push(line);
  }
  return { text: kept.join("\n"), all: true };
}

/** Every option of a list. Newer Chrome puts them one level down, inside an ignored node, and groups hold their own. */
function optionsIn(node: AxNode, byId: Map<string, AxNode>): AxNode[] {
  return (node.childIds ?? []).flatMap((id) => {
    const child = byId.get(id);
    if (!child) return [];
    return axRole(child) === "option" ? [child] : optionsIn(child, byId);
  });
}

function hasInteractive(node: AxNode, byId: Map<string, AxNode>): boolean {
  if (!node.ignored && INTERACTIVE_ROLES.has(axRole(node))) return true;
  return (node.childIds ?? []).some((id) => byId.has(id) && hasInteractive(byId.get(id)!, byId));
}
