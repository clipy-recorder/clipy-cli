/**
 * The command lines a planner writes for `clipy do` and for Guide: one command
 * per line, read by a strict grammar. A line that is unknown or malformed
 * stops the whole batch before any of it runs.
 *
 * Portions derived from Freefall (MIT, Copyright (c) 2026 Freefall
 * contributors), https://github.com/walidboulanouar/freefall at commit
 * c7435af74fcb071677eed4f248e99be0df3bfd54, src/freefall/commands.py. See
 * THIRD_PARTY_NOTICES.md.
 */

import { parseKeys } from "./safety.js";

export type Command =
  | { op: "press"; mark: number }
  | { op: "click"; mark: number }
  | { op: "click_at"; x: number; y: number; button: "left" | "right" | "middle"; count: number }
  | { op: "type"; mark: number | null; text: string }
  | { op: "key"; keys: string }
  | { op: "scroll"; x: number; y: number; dx: number; dy: number }
  | { op: "drag"; x1: number; y1: number; x2: number; y2: number }
  | { op: "open"; what: string }
  | { op: "wait"; ms: number }
  | { op: "say"; text: string }
  | { op: "done"; summary: string }
  | { op: "ask"; question: string }
  | { op: "point"; mark: number; label: string | null }
  | { op: "point_at"; x: number; y: number; label: string | null }
  | { op: "circle"; x: number; y: number; r: number }
  | { op: "arrow"; x1: number; y1: number; x2: number; y2: number }
  | { op: "highlight"; x: number; y: number; w: number; h: number }
  | { op: "clear" };

export class GrammarError extends Error {
  constructor(
    readonly line: string,
    readonly reason: string,
  ) {
    super(`"${line.slice(0, 120)}": ${reason}`);
  }
}

export const MAX_COMMANDS = 12;
export const MAX_TEXT = 4000;
export const MAX_WAIT_MS = 10_000;
const MAX_COORDINATE = 20_000;

const NAMED_KEYS = new Set([
  "enter", "tab", "space", "escape", "backspace", "delete", "insert", "home", "end", "pageup", "pagedown",
  "up", "down", "left", "right",
]);

/** A key that exists: one character, a named key or F1 to F24, with or without modifiers. */
export function isKey(keys: string): boolean {
  const chord = parseKeys(keys);
  return chord !== null && ([...chord.key].length === 1 || NAMED_KEYS.has(chord.key) || /^f(?:[1-9]|1\d|2[0-4])$/u.test(chord.key));
}

type Token = { quoted: boolean; value: string };

function tokenize(line: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === " " || line[i] === "\t") {
      i += 1;
      continue;
    }
    if (line[i] === '"') {
      let value = "";
      let closed = false;
      for (i += 1; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (ch !== "\\") {
          value += ch;
          continue;
        }
        const next = line[++i];
        const known: Record<string, string> = { '"': '"', "\\": "\\", n: "\n", t: "\t" };
        if (next === undefined || !(next in known)) throw new GrammarError(line, `unknown escape \\${next ?? ""}`);
        value += known[next];
      }
      if (!closed) throw new GrammarError(line, "the quote is not closed");
      if (i < line.length && line[i] !== " " && line[i] !== "\t") throw new GrammarError(line, "text after the closing quote");
      tokens.push({ quoted: true, value });
      continue;
    }
    const start = i;
    while (i < line.length && line[i] !== " " && line[i] !== "\t") {
      if (line[i] === '"') throw new GrammarError(line, "a quote inside a word");
      i += 1;
    }
    tokens.push({ quoted: false, value: line.slice(start, i) });
  }
  return tokens;
}

export function parseCommand(raw: string): Command {
  const line = raw.trim();
  const bad = (reason: string): never => {
    throw new GrammarError(line, reason);
  };
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/u.test(line)) bad("control characters");
  const [head, ...rest] = tokenize(line);
  if (!head || head.quoted) return bad("no command");
  const args = [...rest];

  const isMark = () => args.length > 0 && !args[0].quoted && args[0].value.startsWith("#");
  const mark = (): number => {
    const t = args.shift();
    const m = t && !t.quoted ? /^#(\d{1,5})$/u.exec(t.value) : null;
    return m ? Number(m[1]) : bad("expected a mark like #12");
  };
  const int = (what: string, min: number, max: number): number => {
    const t = args.shift();
    if (!t || t.quoted || !/^-?\d{1,6}$/u.test(t.value)) return bad(`expected a whole number for ${what}`);
    const n = Number(t.value);
    return n < min || n > max ? bad(`${what} is out of range`) : n;
  };
  const at = (what: string) => int(what, 0, MAX_COORDINATE);
  const text = (what: string, empty = false): string => {
    const t = args.shift();
    if (!t || !t.quoted) return bad(`expected ${what} in quotes`);
    if (!empty && !t.value.trim()) return bad(`${what} is empty`);
    return t.value.length > MAX_TEXT ? bad(`${what} is too long`) : t.value;
  };
  const label = () => (args.length > 0 ? text("a label") : null);

  const parse = (): Command => {
    switch (head.value) {
      case "press":
        return { op: "press", mark: mark() };
      case "click": {
        if (isMark()) return { op: "click", mark: mark() };
        const x = at("X");
        const y = at("Y");
        let button: "left" | "right" | "middle" = "left";
        let count = 1;
        if (args[0] && !args[0].quoted && /^(?:left|right|middle)$/u.test(args[0].value)) {
          button = args.shift()!.value as typeof button;
        }
        if (args[0] && !args[0].quoted && /^x[1-3]$/u.test(args[0].value)) count = Number(args.shift()!.value.slice(1));
        return { op: "click_at", x, y, button, count };
      }
      case "type":
        return { op: "type", mark: isMark() ? mark() : null, text: text("the text") };
      case "key": {
        const t = args.shift();
        if (!t || t.quoted) return bad("expected a key like Return or ctrl+s");
        return isKey(t.value) ? { op: "key", keys: t.value } : bad(`unknown key ${t.value}`);
      }
      case "scroll":
        return { op: "scroll", x: at("X"), y: at("Y"), dx: int("DX", -5000, 5000), dy: int("DY", -5000, 5000) };
      case "drag":
        return { op: "drag", x1: at("X1"), y1: at("Y1"), x2: at("X2"), y2: at("Y2") };
      case "open":
        return { op: "open", what: text("an app or address") };
      case "wait":
        return { op: "wait", ms: int("MS", 0, MAX_WAIT_MS) };
      case "say":
        return { op: "say", text: text("the words") };
      case "done":
        return { op: "done", summary: text("a summary") };
      case "ask":
        return { op: "ask", question: text("a question") };
      case "point":
        if (isMark()) return { op: "point", mark: mark(), label: label() };
        return { op: "point_at", x: at("X"), y: at("Y"), label: label() };
      case "circle":
        return { op: "circle", x: at("X"), y: at("Y"), r: int("R", 1, 5000) };
      case "arrow":
        return { op: "arrow", x1: at("X1"), y1: at("Y1"), x2: at("X2"), y2: at("Y2") };
      case "highlight":
        return { op: "highlight", x: at("X"), y: at("Y"), w: int("W", 1, MAX_COORDINATE), h: int("H", 1, MAX_COORDINATE) };
      case "clear":
        return { op: "clear" };
      default:
        return bad(`unknown command ${head.value}`);
    }
  };
  const command = parse();
  if (args.length > 0) bad(`unexpected ${args[0].value.slice(0, 40)}`);
  return command;
}

/** Commands after which a batch ends. */
export function endsBatch(command: Command): boolean {
  return command.op === "done" || command.op === "ask";
}

/** A whole batch, or an error and nothing at all. Blank lines are fine; prose is not. */
export function parseBatch(reply: string): Command[] {
  const lines = reply
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (lines.length === 0) throw new GrammarError("", "no commands");
  if (lines.length > MAX_COMMANDS) throw new GrammarError(lines[MAX_COMMANDS], `more than ${MAX_COMMANDS} commands in one go`);
  const commands = lines.map(parseCommand);
  const end = commands.findIndex(endsBatch);
  if (end !== -1 && end !== commands.length - 1) throw new GrammarError(lines[end + 1], "nothing may follow done or ask");
  return commands;
}

/** The grammar as the planner is told it. */
export const GRAMMAR_HELP = `press #N | click #N | click X Y [left|right|middle] [x2]
type #N "text" | type "text"
key KEY[+KEY]
scroll X Y DX DY | drag X1 Y1 X2 Y2
open "App or URL" | wait MS
say "text" | done "summary" | ask "question"`;
