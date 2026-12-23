/** Which installed app is meant by a name, and opening it through the Mac itself. */

import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

export interface InstalledApp {
  name: string;
  launchPath: string;
  bundleId: string;
}

/** Short names that are said for longer ones. */
const SHORT_NAMES: Record<string, string> = {
  chrome: "google chrome",
  edge: "microsoft edge",
  brave: "brave browser",
  word: "microsoft word",
  excel: "microsoft excel",
  powerpoint: "microsoft powerpoint",
  teams: "microsoft teams",
  code: "visual studio code",
  vscode: "visual studio code",
  outlook: "microsoft outlook",
};

const BROWSER = /(?<![\p{L}\p{N}])(?:safari|chrome|chromium|firefox|edge|brave|arc|opera|vivaldi|orion|duckduckgo|zen|dia|comet|atlas|helium|librewolf|waterfox|tor browser)(?![\p{L}\p{N}])/iu;

/** Does this app show web pages? */
export const isBrowser = (app: string): boolean => BROWSER.test(app);

/**
 * "editor" is in "Text Editor". Part of a word only counts at its start and
 * when it is long enough: "open one" is not OneDrive.
 */
function hasWords(name: string, want: string): boolean {
  const words = (s: string) => ` ${s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ")} `;
  const w = words(want);
  return w.trim() !== "" && words(name).includes(w.trim().length >= 4 ? w.trimEnd() : w);
}

/** Only letters and digits, so that "chat GPT" is "ChatGPT". */
const plain = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** How many letters differ between two names (Levenshtein). */
function lettersApart(a: string, b: string): number {
  const [x, y] = [[...a], [...b]];
  let row = y.map((_, i) => i + 1);
  x.forEach((c, i) => {
    let corner = i;
    let left = i + 1;
    row = row.map((up, j) => {
      left = Math.min(corner + (c === y[j] ? 0 : 1), up + 1, left + 1);
      corner = up;
      return left;
    });
  });
  return row.at(-1) ?? x.length;
}

/**
 * The app that is meant, with its other copies, or the names that all fit. A
 * name can be off by a letter or two, but only when just one app comes that
 * close.
 */
export function pickApp(apps: InstalledApp[], name: string): { found: InstalledApp[]; names: string[] } {
  const want = name.trim().toLowerCase();
  const letters = plain(want);
  if (!want) return { found: [], names: [] };
  const slack = letters.length < 5 ? 0 : letters.length < 9 ? 1 : 2;
  const ways: Array<(a: InstalledApp) => boolean> = [
    (a) => a.name.toLowerCase() === want || a.bundleId.toLowerCase() === want,
    (a) => letters !== "" && plain(a.name) === letters,
    (a) => a.name.toLowerCase() === SHORT_NAMES[letters],
    (a) => hasWords(a.name, want),
    (a) => slack > 0 && lettersApart(plain(a.name), letters) <= slack,
  ];
  for (const fits of ways) {
    const found = apps.filter(fits);
    const names = [...new Set(found.map((a) => a.name))];
    if (names.length > 0) return { found: names.length === 1 ? found : [], names };
  }
  return { found: [], names: [] };
}

/**
 * Opens an app's path or a web address without bringing it to the front. The
 * driver cannot open a web address on a Mac, and an app it starts can come up
 * without a window.
 */
export function openOnMac(what: string): Promise<boolean> {
  // Nothing else may reach the command: it takes options too.
  if (!isAbsolute(what) && !/^https?:\/\//u.test(what)) return Promise.resolve(false);
  return new Promise((done) => execFile("/usr/bin/open", ["-g", what], { timeout: 10_000 }, (error) => done(!error)));
}
