/**
 * Where the CLI mentions hosted Clipy to someone who has not signed in: a
 * question after `clipy agents install <agent>`, and one note after the first
 * video their agent reads (`claimVideoNotice`, at the end of this file).
 *
 * Installing the skill needs no account, so nothing here may run before the
 * skill is on disk, and nothing here may fail the install: every way out
 * (no, Enter, Ctrl-C, no answer, a sign-in that does not finish) is exit 0.
 *
 * The question only goes to a person. An agent or a CI job gets one line on how
 * to sign in later instead, so it never waits on a prompt nobody will answer.
 */

import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ReadStream } from "node:tty";

export const HOSTED_OFFER =
  "Want to try hosted Clipy too? It gives you share links anyone can watch and\n" +
  "search across all your recordings. 7-day free trial, no card needed.";

export const HOSTED_OFFER_QUESTION = "Sign in with your browser now? [y/N] ";

/** npx works whether or not the CLI is installed globally. */
export const LOGIN_LATER_COMMAND = "npx @clipy/cli@latest login";

/** An unanswered question counts as a no, so a forgotten terminal still finishes. */
export const OFFER_TIMEOUT_MS = 60_000;

/**
 * Variables that coding agents and CI set on the commands they run. CODEX_HOME
 * and TERM_PROGRAM are left out on purpose: people have those in their own shells.
 */
const AUTOMATION_VARS = [
  "CI",
  "CLAUDECODE",
  "CODEX_CI",
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
  "CURSOR_AGENT",
  "GEMINI_CLI",
  "OPENCODE",
] as const;

const isSet = (env: NodeJS.ProcessEnv, name: string): boolean =>
  Boolean(env[name]) && env[name] !== "false" && env[name] !== "0";

export function isAutomatedRun(env: NodeJS.ProcessEnv): boolean {
  return AUTOMATION_VARS.some((name) => isSet(env, name));
}

export interface Keyboard {
  input: NodeJS.ReadStream;
  close: () => void;
}

/**
 * The person's keyboard, or null when there is none. Under `curl … | bash` stdin
 * is the install script itself, and reading it would swallow the script's next
 * lines, so the keyboard comes from /dev/tty there.
 */
export function openKeyboard(): Keyboard | null {
  if (process.stdin.isTTY) return { input: process.stdin, close: () => process.stdin.pause() };
  if (process.platform === "win32") return null;
  let fd: number;
  try {
    fd = openSync("/dev/tty", "r+");
  } catch {
    return null;
  }
  try {
    const input = new ReadStream(fd);
    // A terminal that goes away mid-question must not crash a finished install.
    input.on("error", () => {});
    return { input, close: () => void input.destroy() };
  } catch {
    closeSync(fd);
    return null;
  }
}

/** One typed line. Ctrl-C, Ctrl-D and the timeout all answer "". */
export function askLine(
  question: string,
  input: NodeJS.ReadableStream,
  opts: { output?: NodeJS.WritableStream; timeoutMs?: number } = {},
): Promise<string> {
  const output = opts.output ?? process.stdout;
  return new Promise((resolveLine) => {
    const rl = createInterface({ input, output, terminal: true });
    let answer: string | null = null;
    const timer = opts.timeoutMs ? setTimeout(() => rl.close(), opts.timeoutMs) : undefined;
    rl.on("SIGINT", () => rl.close());
    rl.on("close", () => {
      clearTimeout(timer);
      if (answer === null) output.write("\n");
      resolveLine((answer ?? "").trim());
    });
    rl.question(question, (line) => {
      answer = line;
      rl.close();
    });
  });
}

/** Waits for Enter. False on Ctrl-C or Ctrl-D, and when `signal` ends the wait. */
export function askEnter(
  question: string,
  input: NodeJS.ReadableStream,
  opts: { output?: NodeJS.WritableStream; signal?: AbortSignal } = {},
): Promise<boolean> {
  const output = opts.output ?? process.stdout;
  return new Promise((resolveEnter) => {
    if (opts.signal?.aborted) return resolveEnter(false);
    const rl = createInterface({ input, output, terminal: true });
    let pressed = false;
    const end = () => rl.close();
    opts.signal?.addEventListener("abort", end, { once: true });
    rl.on("SIGINT", end);
    rl.on("close", () => {
      opts.signal?.removeEventListener("abort", end);
      if (!pressed) output.write("\n");
      resolveEnter(pressed);
    });
    rl.question(question, () => {
      pressed = true;
      rl.close();
    });
  });
}

export const saidYes = (answer: string): boolean => /^y(es)?$/i.test(answer);

// ---------------------------------------------------------------------------
// After the first video
// ---------------------------------------------------------------------------

export const VIDEO_NOTICE = `${HOSTED_OFFER.replace("\n", " ")} To sign in, run: ${LOGIN_LATER_COMMAND}`;

/**
 * Runs that never carry the note. CI has nobody to read it. Claude Code and
 * Gemini CLI read videos through the /watch plugins, which stay free of product
 * notes (Anthropic Software Directory Policy, section 4C).
 */
const NO_NOTICE_VARS = ["CI", "CLAUDECODE", "GEMINI_CLI"] as const;

/**
 * The note for the person whose agent just read a video, or null. Once per
 * machine: the marker file is created before the note is returned, and when it
 * cannot be created the note stays unsaid rather than coming back every time.
 */
export function claimVideoNotice(configDir: string, env: NodeJS.ProcessEnv): string | null {
  if (NO_NOTICE_VARS.some((name) => isSet(env, name))) return null;
  try {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "hosted-notice.json"),
      `${JSON.stringify({ shownAt: new Date().toISOString() })}\n`,
      { flag: "wx" },
    );
    return VIDEO_NOTICE;
  } catch {
    return null;
  }
}

/** The note as a --json field: labelled as Clipy's, for the user, apart from the video's own content. */
export const noticeField = (text: string | null): { notice?: { from: string; for: string; text: string } } =>
  text ? { notice: { from: "Clipy", for: "user", text } } : {};
