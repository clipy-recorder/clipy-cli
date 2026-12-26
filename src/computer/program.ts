/**
 * What an app is called on the disk. A Mac translates the names it shows
 * ("ターミナル", "Systemeinstellungen"), but not the file names of its apps, so
 * the safety gate reads both. The driver only has the shown one.
 */

import { execFile } from "node:child_process";

/** "Terminal" for /…/Terminal.app/Contents/MacOS/Terminal. Null for a program
 *  that is in no bundle: those have no windows. */
export function programName(path: string): string | null {
  const names = path.trim().split("/").map((part) => /^(.+)\.(?:app|bundle|xpc)$/u.exec(part)?.[1]);
  return names.filter((name) => name !== undefined).pop() ?? null;
}

/** The name on the disk of a running program. Null where it is not needed or
 *  not known. */
export function programOf(pid: number, platform: string = process.platform): Promise<string | null> {
  if (platform !== "darwin" || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-ww", "-o", "comm=", "-p", String(pid)], { timeout: 2_000 }, (error, stdout) => {
      resolve(error ? null : programName(stdout));
    });
  });
}
