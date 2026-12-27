/**
 * The end of `clipy setup`: the person's first show and tell. They record their
 * screen, talk it through, press Enter, and their agent opens with the
 * recording already in its first message.
 *
 * The recording itself is the ordinary `clipy session` (the Clipy app, on a Mac
 * or a PC) or `clipy record` (the CLI's own recorder, on Linux), run as a child,
 * so setup adds no second way to record.
 */

import type { ChildProcess } from "node:child_process";
import type { SetupTarget } from "./setupTypes.js";

export const FIRST_SHOW_MAX_SEC = 300;
export const FIRST_SHOW_TITLE = "My first show and tell";

/** What the agent is told. `path` is the recording.arec the person just made. */
export function handOffPrompt(path: string): string {
  return `I just recorded my screen to show you something. Read ${path} and the screenshots it names, tell me in a line or two what I showed you, then do what I asked for in the recording. If I did not ask for anything, ask me what to do with it.`;
}

/** The command that opens this agent with a first message, or null when it has none. */
export function agentOpenCommand(target: SetupTarget, prompt: string): { cmd: string; args: string[] } | null {
  switch (target) {
    case "claude":
      return { cmd: "claude", args: [prompt] };
    case "codex":
      return { cmd: "codex", args: [prompt] };
    default:
      return null;
  }
}

/** A Windows command line can carry this text inside double quotes unchanged. */
export function cmdSafe(text: string): boolean {
  return !/["%^!\r\n]/.test(text);
}

export interface ShowResult {
  arec: string;
  /** The app is still working on it; the file is usable and fills in. */
  partial: boolean;
}

/** The last JSON object a `--json` command printed. */
export function lastJson(stdout: string): Record<string, unknown> | null {
  for (const line of stdout.trim().split("\n").reverse()) {
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // Not the result line.
    }
  }
  // printJson indents, so the object can span the whole output.
  try {
    const value = JSON.parse(stdout.slice(stdout.indexOf("{"))) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface ShowIo {
  platform: NodeJS.Platform;
  /** Setup has just installed the app, so its own setup window is still open. */
  newApp: boolean;
  /** The person keeps recordings on this computer (`onDevice.ts`). */
  onDevice: boolean;
  say: (text: string) => void;
  /** Resolves true on Enter, false on Ctrl-C, Ctrl-D or no keyboard. */
  enter: (prompt: string, signal?: AbortSignal) => Promise<boolean>;
  /** Runs this same CLI with `--json` and collects stdout. */
  clipy: (args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  /** Starts this same CLI. The caller stops the recording with SIGINT, but only until `over`: after that the CLI is working on the take. */
  start: (args: readonly string[]) => {
    child: Pick<ChildProcess, "kill">;
    /** The recording has ended by itself or by a signal, or the CLI has. */
    over: Promise<void>;
    done: Promise<{ code: number; stdout: string; stderr: string }>;
  };
}

function reasonOf(result: { stdout: string; stderr: string }): string {
  const error = lastJson(result.stdout)?.error;
  const text = typeof error === "string" ? error : result.stderr;
  return text.trim().split("\n")[0]?.replace(/^error: /, "") || "the recording did not start";
}

function showResult(stdout: string): ShowResult | null {
  const json = lastJson(stdout);
  if (typeof json?.arec !== "string") return null;
  return { arec: json.arec, partial: json.timedOut === true || (typeof json.status === "string" && json.status !== "ready") };
}

const WHILE_RECORDING = "Recording. Show your agent something and say what you want done with it.";

/** Records one take. Null when the person stopped before there was one. */
export async function recordFirstShow(io: ShowIo): Promise<ShowResult | null> {
  if (io.platform === "linux") {
    if (!(await io.enter("Press Enter to start recording your screen and microphone (Ctrl-C to skip). "))) return null;
    const take = io.start(["record", "--local", "--mic", "--max", String(FIRST_SHOW_MAX_SEC), "--title", FIRST_SHOW_TITLE, "--json"]);
    // The take also ends by itself, at --max or when the recorder cannot start.
    const ended = new AbortController();
    void take.over.then(() => ended.abort());
    io.say(WHILE_RECORDING);
    await io.enter("Press Enter when you are done. ", ended.signal);
    if (!ended.signal.aborted) take.child.kill("SIGINT");
    io.say("Writing down what you said and showed...");
    const result = await take.done;
    const shown = showResult(result.stdout);
    if (!shown) io.say(`No recording: ${reasonOf(result)}`);
    return shown;
  }

  // The app may still be waiting for a permission or a sign-in, which only the
  // person can give, so a start that is refused says why and can be tried again.
  io.say("The first time, Clipy asks whether AI agents may start recordings. Allow it: your agent will use it later too.");
  io.say(
    io.onDevice
      ? "Nothing from it is sent to Clipy."
      : "Signed in to Clipy? Then the audio goes to Clipy for the transcript, while the video stays on this computer. To keep it all here, press Ctrl-C and run clipy speech on-device first.",
  );
  let prompt = `${io.newApp ? "Once Clipy's own setup window is done, press" : "Press"} Enter to start recording (Ctrl-C to skip). `;
  for (;;) {
    if (!(await io.enter(prompt))) return null;
    const started = await io.clipy([
      "session", "start", "--local", "--source", "mac-screen", "--mic", "--max", String(FIRST_SHOW_MAX_SEC), "--title", FIRST_SHOW_TITLE, "--json",
    ]);
    if (started.code === 0 && lastJson(started.stdout)?.state === "recording") break;
    io.say(`Not recording yet: ${reasonOf(started)}`);
    prompt = "Press Enter to try again (Ctrl-C to skip). ";
  }
  io.say(WHILE_RECORDING);
  if (!(await io.enter("Press Enter when you are done (Ctrl-C throws it away). "))) {
    await io.clipy(["session", "abort"]);
    return null;
  }
  io.say("Writing down what you said and showed...");
  const stopped = await io.clipy(["session", "stop", "--local", "--json"]);
  const shown = showResult(stopped.stdout);
  if (!shown) io.say(`No recording: ${reasonOf(stopped)}`);
  return shown;
}
