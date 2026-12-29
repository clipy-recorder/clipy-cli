/**
 * `clipy edit`: cuts a recording that the Clipy app keeps on this computer.
 *
 * The app does the work (`local/edit` in the desktop app) and this command
 * only asks it, over the same agent bridge that `record --local` uses, so an
 * edit by an agent comes out exactly like one made on the app's edit screen.
 * Nothing goes online.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BridgeCommandError, bridgeFilePath, bridgeRequest, type BridgeEdition, type BridgeInfo } from "./macBridge.js";

export const EDIT_USAGE = `clipy edit <recording.arec or its folder> [flags]

Cuts a recording that the Clipy app keeps on this computer and saves the result
as a new recording beside it. The original stays as it is and nothing is
uploaded. The Clipy app (or Clipy Local) has to be open.

  --read             print the transcript as numbered lines, with the pauses,
                     and change nothing. Start here
  --silences         cut every pause longer than 0.7 seconds
  --ums              cut every "um" and "uh" (needs a speech model in the app)
  --captions         write what is said into the picture
  --zoom             zoom in on every click
  --music <file>     play this music file under it, quieter while somebody speaks
                     (needs an app newer than 1.1.138)
  --cut <part>       cut this part. Repeat it for more
  --only <part>      keep only this part, and cut everything else. Repeatable
  --keep <part>      leave this part in, whatever the other flags cut
  --title <title>    name of the new recording ("<old title> (edited)")
  --dry-run          say what would be cut and how long the rest is
  --json             one JSON object

A part is a line or lines of --read, some exact words of a line, or a time:
  4    4-9    "4: the exact words"    12.5s-20s    1:05-1:20

Examples
  clipy edit ~/…/recording.arec --read
  clipy edit ~/…/recording.arec --silences --ums
  clipy edit ~/…/recording.arec --cut 1-3 --cut "7: sorry, one second" --dry-run
  clipy edit ~/…/recording.arec --only 12-20 --title "How refunds work"

Exit codes: 0 done, 1 failed, 2 wrong command.`;

class UsageError extends Error {}

export interface EditPart {
  lines?: number | [number, number];
  words?: string;
  seconds?: [number, number];
}

const LINES = /^(?:lines?\s+)?(\d+)(?:\s*-\s*(\d+))?$/iu;
const WORDS = /^(?:lines?\s+)?(\d+)(?:\s*-\s*(\d+))?\s*:\s+(\S[\s\S]*)$/iu;

function seconds(text: string): number | null {
  const plain = /^(\d+(?:\.\d+)?)s$/iu.exec(text);
  if (plain) return Number(plain[1]);
  const clock = /^(?:(\d+):)?(\d{1,3}):(\d{2}(?:\.\d+)?)$/u.exec(text);
  if (!clock) return null;
  return Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
}

export function parsePart(text: string): EditPart {
  const value = text.trim();
  const lines = (from: string, to?: string): EditPart["lines"] => (to === undefined ? Number(from) : [Number(from), Number(to)]);
  const whole = LINES.exec(value);
  if (whole) return { lines: lines(whole[1], whole[2]) };
  const some = WORDS.exec(value);
  if (some) return { lines: lines(some[1], some[2]), words: some[3].trim() };
  const ends = value.split(/\s*-\s*/u).map(seconds);
  if (ends.length === 2 && ends[0] !== null && ends[1] !== null && ends[1] > ends[0]) return { seconds: [ends[0], ends[1]] };
  throw new UsageError(`"${text}" is not a part. Use lines (4 or 4-9), words of a line ("4: the exact words") or a time (12.5s-20s or 1:05-1:20).`);
}

/** The apps that are open here, the official one first. Also on Linux, where
 *  only these commands go through the app. */
function openApps(): BridgeInfo[] {
  const file = (edition: BridgeEdition): string => {
    const named = edition === "local" ? process.env.CLIPY_LOCAL_BRIDGE_FILE : process.env.CLIPY_BRIDGE_FILE;
    if (process.platform !== "linux" || named?.trim()) return bridgeFilePath(edition);
    const data = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
    return join(data, edition === "local" ? "Clipy Local" : "Clipy", "agent-bridge.json");
  };
  return (["cloud", "local"] as const).flatMap((edition) => {
    try {
      const info = JSON.parse(readFileSync(file(edition), "utf8")) as BridgeInfo;
      if (!info.socketPath || !info.token || typeof info.pid !== "number") return [];
      process.kill(info.pid, 0);
      return [{ ...info, edition }];
    } catch {
      return [];
    }
  });
}

/** Asks the app that keeps the recording. */
async function askApp(cmd: "edit" | "edit_read", args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const apps = openApps();
  if (apps.length === 0) throw new Error("The Clipy app is not open. Open it and run this again.");
  let last: Error | null = null;
  for (const app of apps) {
    try {
      return await bridgeRequest(app, cmd, args);
    } catch (error) {
      if (!(error instanceof BridgeCommandError)) throw error;
      const name = app.edition === "local" ? "Clipy Local" : "The Clipy app";
      // An app from before the music does not know the word.
      const noMusic = error.code === "edit_failed" && /unknown field `music`/u.test(error.message);
      if (error.code === "unknown_cmd" || noMusic) {
        last = new Error(`${name}${app.appVersion ? ` (v${app.appVersion})` : ""} cannot ${noMusic ? "add music" : "edit recordings"} yet. Update it and run this again.`);
      } else if (error.code === "not_found") {
        last ??= new Error(
          `${name} does not keep this recording. clipy edit works on recordings in the app's own library, not on ones made with the CLI's recorder.`,
        );
      } else {
        throw error;
      }
    }
  }
  throw last ?? new Error("The Clipy app did not answer.");
}

const time = (value: number): string => {
  const tenths = Math.round(value * 10);
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, "0")}`;
};

interface ReadResult {
  title?: string | null;
  durationSeconds: number;
  lines: { line: number; seconds: [number, number]; text: string }[];
  silences: [number, number][];
  findsUms: boolean;
  /** Not from an app before captions and the zoom. */
  canCaption?: boolean;
  canZoom?: boolean;
}

function showRead(read: ReadResult): string {
  const pauses = read.silences.reduce((sum, [from, to]) => sum + to - from, 0);
  return [
    `${read.title || "Recording"}, ${time(read.durationSeconds)}`,
    `${read.silences.length} long pauses, ${pauses.toFixed(1)} seconds in all (--silences)`,
    read.findsUms ? "The ums can be cut too (--ums)" : "The ums cannot be found: the app has no speech model for them",
    ...(read.canCaption ? ["Captions can be added (--captions)"] : []),
    ...(read.canZoom ? ["The picture can zoom in on clicks (--zoom)"] : []),
    "",
    ...(read.lines.length > 0
      ? read.lines.map((l) => `${String(l.line).padStart(4)}  ${time(l.seconds[0])}-${time(l.seconds[1])}  ${l.text}`)
      : ["There is no transcript. Cut by time."]),
  ].join("\n");
}

function showEdit(result: Record<string, unknown>, dryRun: boolean): string {
  const cuts = result.cuts as [number, number][];
  const drawn = [...(result.captions ? ["captions"] : []), ...(result.zoom ? ["a zoom on clicks"] : []), ...(result.music ? [`the music "${String(result.music)}"`] : [])].join(" and ");
  if (cuts.length === 0 && !drawn) return "Nothing to cut. Nothing was saved.";
  return [
    `${time(result.sourceSeconds as number)} ${dryRun ? "would become" : "became"} ${time(result.durationSeconds as number)}`,
    ...cuts.map(([from, to]) => `  cut ${time(from)}-${time(to)}`),
    ...(drawn ? [`  add ${drawn}`] : []),
    ...(dryRun ? ["Nothing was saved."] : [`Saved as a new recording: ${String(result.arecPath)}`, `Open it: ${String(result.openUrl)}`]),
  ].join("\n");
}

const OPTIONS = {
  json: { type: "boolean" }, help: { type: "boolean", short: "h" }, read: { type: "boolean" }, silences: { type: "boolean" }, ums: { type: "boolean" }, captions: { type: "boolean" }, zoom: { type: "boolean" },
  cut: { type: "string", multiple: true }, only: { type: "string", multiple: true }, keep: { type: "string", multiple: true },
  music: { type: "string" }, title: { type: "string" }, "dry-run": { type: "boolean" }, local: { type: "boolean" },
} as const;

async function run(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values: v, positionals } = parsed;
  if (v.help || positionals.length === 0) {
    process.stdout.write(`${EDIT_USAGE}\n`);
    return v.help ? 0 : 2;
  }
  if (positionals.length > 1) throw new UsageError("Name one recording. A part with spaces needs quotes.");
  const path = resolve(positionals[0]);
  if (!existsSync(path)) throw new UsageError(`There is no file or folder at ${path}.`);
  const print = (data: unknown, text: string) => process.stdout.write(`${v.json ? JSON.stringify(data, null, 2) : text}\n`);

  const parts = (list: string[] | undefined) => (list ?? []).map(parsePart);
  const music = v.music === undefined ? undefined : resolve(v.music);
  if (music !== undefined && !existsSync(music)) throw new UsageError(`There is no file at ${music}.`);
  const edit = { cut: parts(v.cut), only: parts(v.only), keep: parts(v.keep), ...(v.silences && { silences: true }), ...(v.ums && { ums: true }), ...(v.captions && { captions: true }), ...(v.zoom && { zoom: true }), ...(music && { music }) };
  const asked = edit.cut.length + edit.only.length > 0 || v.silences || v.ums || v.captions || v.zoom || music !== undefined;
  if (v.read) {
    if (asked || edit.keep.length > 0) throw new UsageError("--read changes nothing. Leave out the other flags.");
    const read = await askApp("edit_read", { path });
    print({ ok: true, ...read }, showRead(read as unknown as ReadResult));
    return 0;
  }
  if (!asked) throw new UsageError("Say what to do: --silences, --ums, --captions, --zoom, --music, --cut or --only. --read shows the lines.");
  const dryRun = v["dry-run"] === true;
  const result = await askApp("edit", { path, edit, dryRun, ...(v.title?.trim() && { title: v.title.trim() }) });
  print({ ok: true, ...result }, showEdit(result, dryRun));
  return 0;
}

export async function editCommand(argv: string[]): Promise<number> {
  try {
    return await run(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const usage = error instanceof UsageError;
    if (argv.includes("--json")) process.stdout.write(`${JSON.stringify({ ok: false, code: usage ? "usage" : "failed", error: message }, null, 2)}\n`);
    else process.stderr.write(`error: ${message}\n`);
    return usage ? 2 : 1;
  }
}
