/**
 * Watches for the person: Esc twice within a second stops everything, and in
 * drive mode a touch on the mouse or keyboard pauses it. Clipy only learns
 * that Esc was pressed and that something was touched, never which other key.
 *
 * It uses what each system already has: a small script for osascript on macOS
 * and for PowerShell on Windows, and `xinput` on Linux with X11. Without one of
 * those, `start` says so and the person stops a run from their agent or with
 * Ctrl-C.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PersonWatch } from "./session.js";

/** Two presses within a second. */
export class DoublePress {
  private last = -Infinity;
  press(at: number): boolean {
    const twice = at - this.last <= 1000;
    this.last = twice ? -Infinity : at;
    return twice;
  }
}

// Hardware state only, so what the driver posts is not mistaken for the person.
const MAC_SCRIPT = `ObjC.import('CoreGraphics'); ObjC.import('Foundation');
const say = (s) => $.NSFileHandle.fileHandleWithStandardOutput.writeData($(s + '\\n').dataUsingEncoding(4));
let down = false; let quiet = 1e9;
say('ready');
while (true) {
  const esc = $.CGEventSourceKeyState(1, 53);
  if (esc && !down) say('esc');
  down = esc;
  const idle = $.CGEventSourceSecondsSinceLastEventType(1, 4294967295);
  if (idle < quiet) say('touch');
  quiet = idle;
  $.NSThread.sleepForTimeInterval(0.03);
}`;

// Low-level hooks see a flag on injected input, and the driver's is injected.
const WINDOWS_SCRIPT = `Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Windows.Forms;
public static class ClipyWatch {
  delegate IntPtr Hook(int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, Hook h, IntPtr m, uint t);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int c, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
  static Hook k, m; static int last;
  static void Say(string s) { Console.Out.WriteLine(s); Console.Out.Flush(); }
  static void Touch() { int t = Environment.TickCount; if (t - last > 200 || t < last) { last = t; Say("touch"); } }
  public static void Run() {
    k = (c, w, l) => { if (c >= 0) { int f = Marshal.ReadInt32(l, 8); if ((f & 0x10) == 0) {
      if ((int)w == 0x100 && Marshal.ReadInt32(l) == 27) Say("esc"); Touch(); } } return CallNextHookEx(IntPtr.Zero, c, w, l); };
    m = (c, w, l) => { if (c >= 0) { int f = Marshal.ReadInt32(l, 12); if ((f & 1) == 0) Touch(); } return CallNextHookEx(IntPtr.Zero, c, w, l); };
    IntPtr h = GetModuleHandle(null); SetWindowsHookEx(13, k, h, 0); SetWindowsHookEx(14, m, h, 0); Say("ready"); Application.Run();
  }
}
'@
[ClipyWatch]::Run()`;

function plan(platform: string, env: NodeJS.ProcessEnv): { command: string; args: string[] } | null {
  if (platform === "darwin") return { command: "/usr/bin/osascript", args: ["-l", "JavaScript", "-e", MAC_SCRIPT] };
  if (platform === "win32") {
    return {
      command: join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64")],
    };
  }
  if (!env.DISPLAY || !existsSync("/usr/bin/xinput")) return null;
  return { command: "/usr/bin/xinput", args: ["test-xi2", "--root"] };
}

const X11_ESCAPE = 9;

export interface WatchEvents {
  onStop: () => void;
}

export interface StartedWatch {
  watch: PersonWatch | null;
  /** Why the person cannot be watched for, in plain words. */
  missing: string | null;
}

export function startWatch(events: WatchEvents, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): StartedWatch {
  const p = plan(platform, env);
  if (!p) {
    return { watch: null, missing: "Esc twice cannot stop this run here: it needs xinput and an X11 desktop. Stop it from your agent or with Ctrl-C." };
  }
  let child: ChildProcess;
  try {
    child = spawn(p.command, p.args, { stdio: ["ignore", "pipe", "ignore"], env, windowsHide: true });
  } catch {
    return { watch: null, missing: "Esc twice cannot stop this run here." };
  }
  const presses = new DoublePress();
  let touchedAt: number | null = null;
  let ours = 0;
  let oursUntil = 0;
  let broken = false;
  const isOurs = () => ours > 0 || Date.now() < oursUntil;
  const esc = () => {
    if (presses.press(Date.now())) events.onStop();
  };
  const touch = () => {
    touchedAt = Date.now();
  };
  // xinput prints one block per event: "EVENT type 13 (RawKeyPress)", the
  // devices, then "detail: 9".
  let kind = "";
  let buffer = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (platform !== "linux") {
        if (line === "esc") esc();
        else if (line === "touch") touch();
        continue;
      }
      const head = /^EVENT type \d+ \((\w+)\)/u.exec(line);
      if (head) {
        kind = head[1];
        // The driver's own input comes through here too while it acts.
        if (/^Raw(?:KeyPress|ButtonPress|Motion)$/u.test(kind) && !isOurs()) touch();
      } else if (kind === "RawKeyPress" && line === `detail: ${X11_ESCAPE}`) {
        if (!isOurs()) esc();
        kind = "";
      }
    }
  });
  child.on("error", () => (broken = true));
  child.on("exit", () => (broken = true));
  child.unref();
  return {
    missing: null,
    watch: {
      idleMs: () => (broken ? null : touchedAt === null ? Infinity : Date.now() - touchedAt),
      acting(on) {
        ours = on ? 1 : 0;
        if (!on) oursUntil = Date.now() + 80;
      },
      close: () => void child.kill(),
    },
  };
}
