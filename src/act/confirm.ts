/**
 * Asking the person. The one place a "confirm" from the safety gate can turn
 * into a yes.
 *
 * In order: the question form of the person's MCP client (elicitation), a
 * window on their own screen, and otherwise nobody, which means no. No answer,
 * a closed window, an error and a timeout are all no. No tool, argument,
 * environment variable or file answers for the person, and there is no
 * terminal prompt: an agent with a shell could type into that.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { oneLine } from "./run.js";
import { CONFIRM_TITLE } from "./safety.js";

export interface ConfirmRequest {
  /** What would happen: `Click button "Send" in Mail`. */
  action: string;
  /** Why it asks, from the safety gate. */
  why: string;
  /** Text that would be typed or an address that would be opened. */
  detail?: string;
  /** Who is asking to do this: "claude", a model id. */
  agent?: string | null;
}

export type ConfirmAnswer = "yes" | "no" | "no_one_to_ask";

/** Sends one MCP `elicitation/create` and returns the client's result. */
export type Elicit = (params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;

export const CONFIRM_TIMEOUT_MS = 2 * 60_000;
export const YES = "Do it once";
export const NO = "No";

/** The question. Everything read from a screen is quoted on one line and bounded. */
export function confirmText(req: ConfirmRequest): string {
  const who = req.agent ? oneLine(req.agent, 60) : "Your AI agent";
  const lines = [`${who} wants to do this on your computer:`, "", oneLine(req.action, 240)];
  if (req.detail) lines.push(`Text: "${oneLine(req.detail, 300)}"`);
  lines.push("", oneLine(req.why, 200), "", "If you did not expect this, choose No.");
  return lines.join("\n");
}

export async function askByElicitation(elicit: Elicit, req: ConfirmRequest, timeoutMs = CONFIRM_TIMEOUT_MS): Promise<ConfirmAnswer> {
  try {
    const answer = (await elicit(
      {
        mode: "form",
        message: `${CONFIRM_TITLE}\n\n${confirmText(req)}`,
        requestedSchema: {
          type: "object",
          // A choice the person has to make: accepting an empty form is not a yes.
          properties: { decision: { type: "string", title: "Allow this one action?", enum: [NO, YES] } },
          required: ["decision"],
        },
      },
      timeoutMs,
    )) as { action?: unknown; content?: { decision?: unknown } } | null;
    return answer?.action === "accept" && answer.content?.decision === YES ? "yes" : "no";
  } catch {
    return "no";
  }
}

export interface PromptPlan {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Exit code and output that mean yes. Everything else is no. */
  yes: (code: number | null, stdout: string) => boolean;
}

/**
 * The window for this platform, or null when there is no screen to ask on.
 * Programs are taken from their fixed system folders, never from PATH, and the
 * text travels as an argument or a variable, never inside a script.
 */
export function promptPlan(
  text: string,
  timeoutMs: number,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): PromptPlan | null {
  const seconds = String(Math.max(1, Math.round(timeoutMs / 1000)));
  if (platform === "darwin") {
    const script = [
      "on run argv",
      "activate",
      `set r to display dialog (item 1 of argv) with title (item 2 of argv) buttons {(item 3 of argv), (item 4 of argv)} default button 2 cancel button 2 with icon caution giving up after (item 5 of argv as integer)`,
      `if gave up of r then return "timeout"`,
      `return button returned of r`,
      "end run",
    ];
    return {
      command: "/usr/bin/osascript",
      args: [...script.flatMap((l) => ["-e", l]), text, CONFIRM_TITLE, YES, NO, seconds],
      yes: (code, out) => code === 0 && out.trim() === YES,
    };
  }
  if (platform === "win32") {
    const root = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
    // MessageBox: Yes/No, warning icon, No is the default, above other windows,
    // dismissed automatically by a WinForms timer when timeoutMs expires.
    const timeoutMsSafe = Math.max(1000, Math.round(timeoutMs));
    const script =
      "Add-Type -AssemblyName System.Windows.Forms;" +
      "$o=New-Object System.Windows.Forms.Form;$o.TopMost=$true;$o.ShowInTaskbar=$false;" +
      `$t=New-Object System.Windows.Forms.Timer;$t.Interval=${timeoutMsSafe};` +
      "$t.Add_Tick({$t.Stop();$o.Close()});$t.Start();" +
      "try{$r=[System.Windows.Forms.MessageBox]::Show($o,$env:CLIPY_ASK_TEXT,$env:CLIPY_ASK_TITLE,'YesNo','Warning','Button2');if($r -eq 'Yes'){'yes'}else{'no'}}finally{$t.Stop();$t.Dispose();$o.Dispose()}";
    return {
      command: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      env: { CLIPY_ASK_TEXT: `${text}\n\nYes: do it once. No: do not do it.`, CLIPY_ASK_TITLE: CONFIRM_TITLE },
      yes: (code, out) => code === 0 && out.trim() === "yes",
    };
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  const find = (name: string) => ["/usr/bin", "/bin", "/usr/local/bin", "/run/current-system/sw/bin"].map((d) => `${d}/${name}`).find(exists);
  const zenity = find("zenity");
  if (zenity) {
    return {
      command: zenity,
      args: [
        "--question",
        "--no-markup",
        "--default-cancel",
        "--width=420",
        `--title=${CONFIRM_TITLE}`,
        `--text=${text}`,
        `--ok-label=${YES}`,
        `--cancel-label=${NO}`,
        `--timeout=${seconds}`,
      ],
      yes: (code) => code === 0,
    };
  }
  const kdialog = find("kdialog");
  if (kdialog) {
    // Prefix leading "-" so kdialog cannot parse a crafted agent name as a flag.
    const safeText = text.startsWith("-") ? ` ${text}` : text;
    return {
      command: kdialog,
      args: ["--title", CONFIRM_TITLE, "--yes-label", YES, "--no-label", NO, "--warningyesno", safeText],
      yes: (code) => code === 0,
    };
  }
  return null;
}

export async function askOnScreen(req: ConfirmRequest, timeoutMs = CONFIRM_TIMEOUT_MS, signal?: AbortSignal): Promise<ConfirmAnswer> {
  const plan = promptPlan(confirmText(req), timeoutMs);
  if (!plan) return "no_one_to_ask";
  return new Promise((done) => {
    let out = "";
    let missing = false;
    const child = spawn(plan.command, plan.args, {
      env: { ...process.env, ...plan.env },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs + 5000);
    signal?.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", () => (missing = true));
    child.on("close", (code) => {
      clearTimeout(timer);
      done(missing ? "no_one_to_ask" : plan.yes(code, out) ? "yes" : "no");
    });
  });
}

/** An aborted signal takes the question back: the answer is no. */
export type Asker = (req: ConfirmRequest, signal?: AbortSignal) => Promise<ConfirmAnswer>;

/** Elicitation when the client offers it, else a window, else no one. */
export function makeAsker(elicit: Elicit | null): Asker {
  return async (req, signal) => {
    if (signal?.aborted) return "no";
    if (!elicit) return askOnScreen(req, CONFIRM_TIMEOUT_MS, signal);
    const takenBack = new Promise<ConfirmAnswer>((done) => signal?.addEventListener("abort", () => done("no"), { once: true }));
    return Promise.race([askByElicitation(elicit, req), takenBack]);
  };
}
