/**
 * Loaded into the CLI under test (NODE_OPTIONS=--import) on a Mac, where a
 * screen can't be taken away by unsetting DISPLAY. The system dialog can't be
 * opened, so a question ends in "nobody to ask", which is a no. Without this
 * the tests put real approval windows in front of whoever is at the Mac.
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

/** What a test adds to the CLI's environment so nobody can be asked. */
export const noScreenEnv = () => {
  if (process.platform !== "darwin") return {};
  return { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${import.meta.url}`.trim() };
};

const { spawn } = childProcess;
childProcess.spawn = (command, ...rest) => spawn(command === "/usr/bin/osascript" ? "/nonexistent/osascript" : command, ...rest);
syncBuiltinESMExports();
