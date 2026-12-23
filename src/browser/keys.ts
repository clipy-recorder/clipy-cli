/** Key chords as Chrome's Input.dispatchKeyEvent wants them. */

export interface KeyEvent {
  key: string;
  code: string;
  keyCode: number;
  /** What it types; absent for keys that type nothing. */
  text?: string;
  modifiers: number;
}

const NAMED: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
};
for (let n = 1; n <= 12; n++) NAMED[`f${n}`] = { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };

/** The other printing keys of a US keyboard: code, key code, plain, shifted. */
const PRINTING: Array<[string, number, string, string]> = [
  ...[..."0123456789"].map((d, i): [string, number, string, string] => [`Digit${d}`, 48 + i, d, ")!@#$%^&*("[i]]),
  ["Backquote", 192, "`", "~"], ["Minus", 189, "-", "_"], ["Equal", 187, "=", "+"], ["BracketLeft", 219, "[", "{"],
  ["BracketRight", 221, "]", "}"], ["Backslash", 220, "\\", "|"], ["Semicolon", 186, ";", ":"], ["Quote", 222, "'", '"'],
  ["Comma", 188, ",", "<"], ["Period", 190, ".", ">"], ["Slash", 191, "/", "?"],
];

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

/** From the gate's own reading of a chord (parseKeys), so what was checked is
 *  what is pressed. Null for a key this module cannot press. */
export function keyEvent(chord: { mods: string[]; key: string }): KeyEvent | null {
  let modifiers = 0;
  for (const mod of chord.mods) {
    if (mod === "alt") modifiers |= ALT;
    else if (mod === "ctrl") modifiers |= CTRL;
    else if (mod === "cmd" || mod === "super") modifiers |= META;
    else if (mod === "shift") modifiers |= SHIFT;
    else return null;
  }
  const named = NAMED[chord.key];
  const types = (modifiers & (ALT | CTRL | META)) === 0;
  if (named) {
    const { text, ...rest } = named;
    return { ...rest, modifiers, ...(text && types ? { text } : {}) };
  }
  if ([...chord.key].length !== 1) return null;
  const upper = chord.key.toUpperCase();
  const letter = /^[A-Z]$/.test(upper);
  const printing = PRINTING.find(([, , plain, shifted]) => chord.key === plain || chord.key === shifted);
  const typed = !(modifiers & SHIFT) ? chord.key : printing ? printing[3] : upper;
  return {
    key: typed,
    code: letter ? `Key${upper}` : printing?.[0] ?? "",
    keyCode: letter ? upper.charCodeAt(0) : printing?.[1] ?? 0,
    modifiers,
    ...(types ? { text: typed } : {}),
  };
}
