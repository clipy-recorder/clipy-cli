/**
 * Between a page and the shared safety gate (src/act/safety.ts): turns an
 * element into the target the gate judges, and picks the strictest answer when
 * one command does more than one thing. The rules themselves live only there.
 */

import { classify, type ActAction, type ActTarget, type Classification } from "../act/safety.js";
import { flat } from "./snapshot.js";
import type { Described } from "./tab.js";

const TAG_ROLES: Record<string, string> = {
  a: "link", button: "button", summary: "button", select: "combobox", textarea: "textbox", option: "option", label: "button",
};
const NOT_A_ROLE = new Set(["", "generic", "none", "presentation", "LabelText", "StaticText", "image"]);

export function toTarget(d: Described): ActTarget {
  let role = d.role;
  // Chrome names date and time fields after their type; all of them take typing.
  if (d.editable) role = d.tag === "textarea" ? "textarea" : ["searchbox", "combobox", "spinbutton"].includes(role) ? role : "textbox";
  else if (d.tag === "input" && NOT_A_ROLE.has(role)) role = d.type === "checkbox" || d.type === "radio" ? d.type : "button";
  // A plain element that acts on a click is a button in all but name, so it is
  // judged by its text like one.
  else if (NOT_A_ROLE.has(role)) role = TAG_ROLES[d.tag] ?? (d.pointer ? "button" : role || "generic");
  const names = [...new Set([d.name, ...d.names].map((n) => flat(n, 160)).filter(Boolean))];
  return {
    role,
    ...(names[0] ? { name: names[0] } : {}),
    ...(names.length > 1 ? { altNames: names.slice(1) } : {}),
    // One-time codes and card fields are the person's, like a password.
    ...(d.password || d.secret ? { password: true } : {}),
    ...(d.dialog ? { dialog: flat(d.dialog, 400) } : {}),
    url: d.url,
    title: flat(d.title, 160),
  };
}

export interface Judged {
  action: ActAction;
  target: ActTarget | null;
}

const RANK = { none: 0, confirm: 1, refuse: 2 } as const;

/** The strictest answer over everything a command would do. */
export function judge(parts: Judged[]): Classification {
  let worst: Classification = { risk: "none", kind: null, why: "" };
  for (const part of parts) {
    const c = classify(part.action, part.target);
    if (RANK[c.risk] > RANK[worst.risk]) worst = c;
  }
  return worst;
}

/** What clicking this would do, beyond the click: a link that leaves the browser, or hands over a program. */
export function clickParts(d: Described, button: "left" | "right" | "middle", count: number): Judged[] {
  const target = toTarget(d);
  const parts: Judged[] = [{ action: { type: "click", button, count }, target }];
  if (d.href && button !== "right") {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(d.href)?.[1]?.toLowerCase();
    if (scheme === "http" || scheme === "https") {
      const file = decodeName(d.href);
      const handed: Judged = { action: { type: "open", what: file }, target };
      // A script's page on a code site is only a page; a program or installer is not.
      const program = /\.(?:exe|msi|scr|bat|cmd)$/i.test(file) || classify(handed.action).kind === "install";
      if (file && (d.download || program)) parts.push(handed);
    } else if (scheme && !["javascript", "blob", "data", "about"].includes(scheme)) {
      parts.push({ action: { type: "open", what: d.href }, target });
    }
  }
  return parts;
}

function decodeName(href: string): string {
  try {
    return decodeURIComponent(new URL(href).pathname.split("/").pop() ?? "").replace(/[;|&`$<>\n]/g, " ");
  } catch {
    return "";
  }
}

/** Same element, same meaning? Compared right before acting. */
export function sameTarget(before: Described, after: Described): boolean {
  const key = (d: Described) =>
    JSON.stringify([d.role, d.name, d.state, d.names, d.tag, d.type, d.password, d.href, d.dialog, d.url.replace(/#.*$/, ""), d.disabled]);
  return key(before) === key(after);
}

const SCHEMES = new Set(["http:", "https:"]);

/** http, https and about:blank. Every other address is refused, including the
 *  about: pages that are Chrome's own settings under another name. */
export function pageAllowed(url: string): boolean {
  if (/^about:(?:blank|srcdoc)(?:[?#].*)?$/i.test(url)) return true;
  try {
    return SCHEMES.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** "example.com" and "localhost:3000" are addresses too. Null when it is not one. */
export function normalizeUrl(raw: string): string | null {
  const text = raw.trim();
  if (!text || /[\s\p{Cc}]/u.test(text)) return null;
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(text);
  const bare = local || /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?::\d+)?(?:[/?#]|$)/u.test(text);
  const url = bare ? `${local ? "http" : "https"}://${text}` : text;
  return pageAllowed(url) ? url : null;
}
