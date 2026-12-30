#!/usr/bin/env node
/**
 * An import WITHOUT --sync looks at the video on this machine: it scans the
 * picture for changes, adds the moments the speaker points at the screen, and
 * cuts a frame of each. No server is started here, and any call to one would
 * fail the run: CLIPY_API_URL points at a closed port.
 *
 * yt-dlp is stubbed on PATH, so the YouTube cases never touch the network. The
 * stub's "download" copies a real video built with ffmpeg, so the scan and the
 * frame extraction run for real.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "index.js");
const { planLocalFrames, defaultFrameBudget } = await import(
  pathToFileURL(join(here, "..", "dist", "context", "localFramePlan.js")).href
);

const { parseSceneScores, groupSceneChanges, MIN_SCENE_SCORE } = await import(
  pathToFileURL(join(here, "..", "dist", "context", "sceneChanges.js")).href
);

// ---------------------------------------------------------------------------
// The planner, with no video at all.
// ---------------------------------------------------------------------------

assert.equal(defaultFrameBudget(30_000), 4, "a short clip gets four frames");
assert.equal(
  defaultFrameBudget(7 * 60_000 + 42_000),
  11,
  "one more for each whole minute",
);
assert.equal(defaultFrameBudget(3 * 60 * 60_000), 24, "and never more than 24");

{
  // A scroll scores on every sample; it is one change, timed where it ends.
  const samples = parseSceneScores(
    [
      "frame:0    pts:5120    pts_time:5",
      "lavfi.scene_score=0.210000",
      "frame:1    pts:5632    pts_time:5.5",
      "lavfi.scene_score=0.340000",
      "frame:2    pts:6144    pts_time:6",
      "lavfi.scene_score=0.120000",
      "frame:3    pts:20480   pts_time:20",
      "lavfi.scene_score=0.500000",
    ].join("\n"),
  );
  assert.equal(samples.length, 4);
  const changes = groupSceneChanges(samples, 30_000);
  assert.deepEqual(
    changes.map((c) => [c.timestampMs, c.score]),
    [
      [6_400, 0.34],
      [20_400, 0.5],
    ],
    "three neighbouring samples are one change, taken just after the last of them",
  );
  // The frame after a change must not land on the next change.
  const tight = groupSceneChanges(
    [
      { timestampMs: 1_000, score: 0.3 },
      { timestampMs: 2_800, score: 0.3 },
    ],
    10_000,
  );
  assert.ok(
    tight[0].timestampMs < 2_800,
    "a settle time never runs into the next change",
  );
  assert.ok(MIN_SCENE_SCORE > 0 && MIN_SCENE_SCORE < 0.2);
}

{
  const gap = (timestampMs, reason = "bare_deixis") => ({
    timestampMs,
    reason,
    excerpt: "click this one here",
  });
  const scene = (timestampMs, score) => ({ timestampMs, score });

  const plan = planLocalFrames({
    durationMs: 120_000,
    requestedMs: [90_000],
    gaps: [gap(30_000), gap(31_000, "external_reference")],
    sceneChanges: [scene(10_000, 0.2), scene(60_000, 0.6), scene(61_000, 0.5)],
  });
  const at = (source) =>
    plan.filter((p) => p.source === source).map((p) => p.timestampMs);
  assert.deepEqual(
    at("requested"),
    [90_000],
    "--frame-at times are always kept",
  );
  assert.deepEqual(
    at("spoken_reference"),
    [31_500],
    "a spoken reference is framed a moment after it is said",
  );
  assert.deepEqual(
    at("opening"),
    [1_000],
    "the state before the first change gets a frame",
  );
  assert.deepEqual(
    at("scene_change"),
    [10_000, 60_000],
    "two changes a second apart are one frame",
  );
  assert.ok(
    plan.every((p, i) => i === 0 || p.timestampMs > plan[i - 1].timestampMs),
    "the plan comes back in video order",
  );
  assert.match(
    plan.find((p) => p.source === "spoken_reference").caption,
    /the words here lean on the screen.*click this one here/,
  );
  assert.equal(
    plan.filter((p) => p.source === "spoken_reference").length,
    1,
    '"the link is in the description" is not something a frame can show',
  );

  // The budget bounds what the import picks by itself, strongest changes first.
  const many = Array.from({ length: 40 }, (_, i) =>
    scene(10_000 + i * 5_000, i === 7 ? 0.9 : 0.1 + i * 0.001),
  );
  const capped = planLocalFrames({
    durationMs: 300_000,
    requestedMs: [],
    gaps: [],
    sceneChanges: many,
    budget: 3,
  });
  assert.equal(capped.length, 3);
  assert.ok(
    capped.some((p) => p.timestampMs === 45_000),
    "the strongest change survives a small budget",
  );

  // Nothing said about the screen and a picture that never moves: still looked at.
  const still = planLocalFrames({
    durationMs: 100_000,
    requestedMs: [],
    gaps: [],
    sceneChanges: [],
  });
  assert.deepEqual(
    still.map((p) => [p.source, p.timestampMs]),
    [
      ["overview", 10_000],
      ["overview", 50_000],
      ["overview", 90_000],
    ],
  );
  assert.match(still[0].caption, /not a selected moment/);

  // Same input, same plan.
  assert.deepEqual(
    planLocalFrames({
      durationMs: 300_000,
      requestedMs: [],
      gaps: [gap(5_000)],
      sceneChanges: many,
    }),
    planLocalFrames({
      durationMs: 300_000,
      requestedMs: [],
      gaps: [gap(5_000)],
      sceneChanges: many,
    }),
  );
}

// ---------------------------------------------------------------------------
// The whole import, on a real video.
// ---------------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "clipy-local-frames-test-"));
const home = join(dir, "home");
const binDir = join(dir, "bin");
mkdirSync(home);
mkdirSync(binDir);

// Three screens: white for 8 s, navy for 10 s, gray for 10 s.
const video = join(dir, "clip.mp4");
const made = spawnSync("ffmpeg", [
  "-v",
  "error",
  "-y",
  "-f",
  "lavfi",
  "-i",
  "color=c=white:s=640x360:d=8",
  "-f",
  "lavfi",
  "-i",
  "color=c=navy:s=640x360:d=10",
  "-f",
  "lavfi",
  "-i",
  "color=c=gray:s=640x360:d=10",
  "-filter_complex",
  "[0][1][2]concat=n=3:v=1",
  "-r",
  "30",
  "-pix_fmt",
  "yuv420p",
  video,
]);
assert.equal(made.status, 0, `could not build the test video: ${made.stderr}`);

const vtt = join(dir, "clip.vtt");
writeFileSync(
  vtt,
  "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nFirst we open the dashboard.\n\n" +
    "00:00:11.000 --> 00:00:14.000\nThen go to settings and click this one here.\n\n" +
    "00:00:22.000 --> 00:00:25.000\nAnd that is the whole flow.\n",
);
const brokenFfmpegStub = join(dir, "broken-ffmpeg-stub.mjs");

writeFileSync(
  brokenFfmpegStub,
  `
process.stderr.write("stub ffmpeg: simulated failure\\n");
process.exit(1);
`,
);
const argvLog = join(dir, "yt-dlp-argv.log");
const stub = join(dir, "yt-dlp-stub.mjs");

writeFileSync(join(binDir, "yt-dlp.exe"), "");

writeFileSync(
  stub,
  `
import { appendFileSync, copyFileSync } from "node:fs";

const args = process.argv.slice(2);

appendFileSync(
  ${JSON.stringify(argvLog)},
  JSON.stringify(args) + "\\n"
);

if (args.includes("-J")) {
  const parsed = {
    id: "dQw4w9WgXcQ",
    title: "Local Frames Test Video",
    duration: 30,
    webpage_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    extractor: "youtube",
    description: "Test video for local frame extraction.",
  };

  if (process.env.CLIPY_STUB_DURATION !== undefined) {
    parsed.duration = Number(process.env.CLIPY_STUB_DURATION);
  }

  process.stdout.write(JSON.stringify(parsed));
  process.exit(0);
}

if (args.includes("-o")) {
  if (process.env.CLIPY_STUB_DOWNLOAD === "fail") {
    process.stderr.write("stub yt-dlp: simulated download failure\\n");
    process.exit(1);
  }

  const outputIndex = args.indexOf("-o");
  const output = args[outputIndex + 1];

  if (!output) {
    process.stderr.write("stub yt-dlp: missing output path\\n");
    process.exit(1);
  }

  const target = output.replace("%(ext)s", "mp4");

  try {
    copyFileSync(${JSON.stringify(video)}, target);
    process.exit(0);
  } catch (error) {
    process.stderr.write(String(error) + "\\n");
    process.exit(1);
  }
}

process.stderr.write("stub yt-dlp: unexpected call\\n");
process.exit(1);
`,
);

const preload = join(dir, "windows-test-preload.mjs");

writeFileSync(
  preload,
  `
import childProcess from "node:child_process";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

const originalSpawn = childProcess.spawn;

childProcess.spawn = function (command, args = [], options) {
  const name = path.basename(String(command)).toLowerCase();

  if (name === "yt-dlp.exe") {
    return originalSpawn(
      process.execPath,
      [process.env.CLIPY_TEST_YTDLP_STUB, ...args],
      options
    );
  }

  return originalSpawn(command, args, options);
};

syncBuiltinESMExports();
`,
);
function runCli(args, extraEnv = {}) {
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      [cli, "context", "import", ...args, "--json"],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          // Nothing listens here. An import without --sync must never call out.
          CLIPY_API_URL: "http://127.0.0.1:9",
          CLIPY_API_KEY: "",
          CLIPY_TEST_YTDLP_STUB: stub,
          CLIPY_TEST_BROKEN_FFMPEG_STUB: brokenFfmpegStub,
          NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
          ...extraEnv,
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}
const ytCalls = () =>
  existsSync(argvLog)
    ? readFileSync(argvLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const downloads = () => ytCalls().filter((c) => c.includes("-o"));
const YT = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

// 1. A file: frames by default, each saying why it was taken.
{
  const out = join(dir, "out-file");
  const run = await runCli([video, "--transcript", vtt, "--output", out]);
  assert.equal(run.status, 0, `CLI failed: ${run.stderr}`);
  const json = JSON.parse(run.stdout);
  assert.equal(
    json.frames,
    4,
    `expected the opening, two changes and one spoken reference: ${run.stderr}`,
  );
  assert.deepEqual(json.warnings, []);
  assert.equal(json.profile, "visual");
  assert.equal(
    json.synced,
    undefined,
    "an import without --sync reports no sync at all",
  );
  assert.equal(json.classification, null);

  const files = readdirSync(join(json.bundlePath, "frames"));
  assert.equal(files.length, 4);
  const manifest = JSON.parse(
    readFileSync(join(json.bundlePath, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.frames.length, 4);
  assert.ok(
    manifest.frames.every((f) => f.sha256 && f.caption),
    "every picked frame carries its reason",
  );
  const times = manifest.frames.map((f) => f.timestampMs);
  assert.ok(times[0] <= 1_000, "the opening screen is framed");
  assert.ok(
    times.some((t) => t >= 8_000 && t <= 9_000),
    "the change to the second screen is framed",
  );
  assert.ok(
    times.some((t) => t >= 12_000 && t <= 13_000),
    "the moment the speaker points at the screen is framed",
  );
  assert.ok(
    times.some((t) => t >= 18_000 && t <= 19_000),
    "the change to the third screen is framed",
  );

  const arec = readFileSync(json.contextPath, "utf8");
  assert.match(arec, /How the video opens, before the picture first changes/);
  assert.match(arec, /The picture changed here/);
  assert.match(
    arec,
    /Taken because the words here lean on the screen: ".*click this one here/,
  );
  assert.match(
    arec,
    /!\[frame at 00:08\]\(frames\//,
    "frames sit in the transcript where they belong",
  );
  assert.doesNotMatch(arec, /## Incomplete/);
  assert.doesNotMatch(arec, /transcript-only bundle/);
  assert.match(
    run.stderr,
    /Picked 4 moments: 1 where the words lean on the screen, the opening, 2 where the picture changes\./,
  );

  // A second run over the same source picks the same frames.
  const again = await runCli([video, "--transcript", vtt, "--output", out]);
  assert.equal(again.status, 0, again.stderr);
  const manifestAgain = JSON.parse(
    readFileSync(
      join(JSON.parse(again.stdout).bundlePath, "manifest.json"),
      "utf8",
    ),
  );
  assert.deepEqual(
    manifestAgain.frames.map((f) => [f.timestampMs, f.sha256]),
    manifest.frames.map((f) => [f.timestampMs, f.sha256]),
  );
}

// 2. --no-frames keeps the transcript-only bundle, and --max-frames bounds the pick.
{
  const none = await runCli([
    video,
    "--transcript",
    vtt,
    "--output",
    join(dir, "out-none"),
    "--no-frames",
  ]);
  assert.equal(none.status, 0, none.stderr);
  const json = JSON.parse(none.stdout);
  assert.equal(json.frames, 0);
  assert.ok(!existsSync(join(json.bundlePath, "frames")));
  assert.match(
    readFileSync(json.contextPath, "utf8"),
    /transcript-only bundle/,
  );
  assert.doesNotMatch(none.stderr, /Scanning the video/);

  const two = await runCli([
    video,
    "--transcript",
    vtt,
    "--output",
    join(dir, "out-two"),
    "--max-frames",
    "2",
    "--frame-at",
    "0:20",
  ]);
  assert.equal(two.status, 0, two.stderr);
  const manifest = JSON.parse(
    readFileSync(
      join(JSON.parse(two.stdout).bundlePath, "manifest.json"),
      "utf8",
    ),
  );
  assert.equal(
    manifest.frames.length,
    3,
    "--max-frames bounds the picks; a --frame-at time comes on top",
  );
  assert.ok(
    manifest.frames.some((f) => f.timestampMs === 20_000 && !f.caption),
    "the requested frame is there, uncaptioned",
  );
}

// 3. Flags that contradict each other fail before anything is written.
for (const [args, pattern] of [
  [
    ["--frames", "--no-frames"],
    /--frames asks for frames and --no-frames refuses them/,
  ],
  [
    ["--max-frames", "0"],
    /--max-frames "0" is not a whole number from 1 to 60/,
  ],
  [["--max-frames", "61"], /is not a whole number from 1 to 60/],
  [
    ["--max-frames", "5", "--no-frames"],
    /--max-frames sets how many frames to cut and --no-frames refuses them/,
  ],
  [["--max-frames", "5", "--sync"], /with --sync the server picks them/],
]) {
  const out = join(dir, `out-bad-${args.join("").replace(/\W/g, "")}`);
  const run = await runCli([
    video,
    "--transcript",
    vtt,
    "--output",
    out,
    ...args,
  ]);
  assert.equal(run.status, 1, `${args.join(" ")} should fail: ${run.stdout}`);
  const json = JSON.parse(run.stdout);
  assert.equal(json.ok, false);
  assert.equal(json.code, "invalid_option");
  assert.match(json.error, pattern);
  assert.ok(!existsSync(out), `${args.join(" ")} must not write a bundle`);
}

// 4. A YouTube link: the video is downloaded once, at 720p at most, and framed.
{
  const run = await runCli([
    YT,
    "--transcript",
    vtt,
    "--output",
    join(dir, "out-yt"),
  ]);
  assert.equal(run.status, 0, `CLI failed: ${run.stderr}`);
  const json = JSON.parse(run.stdout);
  assert.equal(json.frames, 4, run.stderr);
  assert.deepEqual(json.warnings, []);
  assert.equal(downloads().length, 1, "exactly one download");
  const format = downloads()[0][downloads()[0].indexOf("-f") + 1];
  assert.match(format, /height<=720/, "the kept copy is 720p at most");
  assert.match(format, /\+ba/, "and it is downloaded with its sound");
  assert.ok(
    downloads()[0].includes("--ffmpeg-location"),
    "yt-dlp is told where ffmpeg is, to join the tracks",
  );
  assert.match(run.stderr, /stays in the import's folder so you can watch it/);

  // The video is kept beside the document, and the document says so.
  assert.equal(json.video, join(json.bundlePath, "video.mp4"));
  assert.ok(
    existsSync(json.video) && readFileSync(json.video).length > 0,
    "the video is in the folder",
  );
  const arec = readFileSync(json.contextPath, "utf8");
  assert.match(arec, /The picture changed here/);
  assert.match(arec, /holds 4 viewable images/);
  assert.match(
    arec,
    /`video\.mp4` is a copy of the video saved on this machine/,
  );
  assert.equal(
    JSON.parse(readFileSync(join(json.bundlePath, "manifest.json"), "utf8"))
      .localVideo.file,
    "video.mp4",
  );

  // Asking for one more moment reuses the saved copy: no second download.
  const more = await runCli([
    YT,
    "--transcript",
    vtt,
    "--output",
    join(dir, "out-yt"),
    "--frame-at",
    "0:25",
  ]);
  assert.equal(more.status, 0, more.stderr);
  const moreJson = JSON.parse(more.stdout);
  assert.equal(
    downloads().length,
    1,
    "the rerun cut its frames from the saved video",
  );
  assert.match(
    more.stderr,
    /Using the copy of the video already in this folder/,
  );
  assert.equal(moreJson.frames, 5);
  assert.ok(
    existsSync(moreJson.video),
    "and the video is still there afterwards",
  );

  // --no-frames leaves a saved video alone; --no-keep-video removes it.
  const words = await runCli([
    YT,
    "--transcript",
    vtt,
    "--output",
    join(dir, "out-yt"),
    "--no-frames",
  ]);
  assert.equal(words.status, 0, words.stderr);
  assert.ok(
    existsSync(JSON.parse(words.stdout).video),
    "a transcript-only rerun does not delete the user's video",
  );
  assert.equal(downloads().length, 1);

  const gone = await runCli([
    YT,
    "--transcript",
    vtt,
    "--output",
    join(dir, "out-yt"),
    "--no-keep-video",
  ]);
  assert.equal(gone.status, 0, gone.stderr);
  const goneJson = JSON.parse(gone.stdout);
  assert.equal(goneJson.video, undefined);
  assert.equal(goneJson.frames, 4);
  assert.ok(
    !existsSync(join(goneJson.bundlePath, "video.mp4")),
    "--no-keep-video leaves no video behind",
  );
  assert.equal(downloads().length, 2, "with no saved copy it downloads again");
  const plain = downloads()[1][downloads()[1].indexOf("-f") + 1];
  assert.doesNotMatch(
    plain,
    /\+ba/,
    "a copy that is thrown away is downloaded without sound",
  );
  assert.doesNotMatch(readFileSync(goneJson.contextPath, "utf8"), /video\.mp4/);
}

// 5. Over an hour: no download unless --frames asks for it.
{
  const before = downloads().length;
  const long = await runCli(
    [YT, "--transcript", vtt, "--output", join(dir, "out-long")],
    { CLIPY_STUB_DURATION: "3700" },
  );
  assert.equal(long.status, 0, long.stderr);
  assert.equal(JSON.parse(long.stdout).frames, 0);
  assert.equal(
    downloads().length,
    before,
    "a long video is not downloaded by default",
  );
  assert.match(long.stderr, /imported as a transcript without downloading it/);
  assert.match(
    long.stderr,
    /clipy context import .* --frames/,
    "and the command that adds the frames is printed",
  );

  const forced = await runCli(
    [
      YT,
      "--transcript",
      vtt,
      "--output",
      join(dir, "out-long-frames"),
      "--frames",
    ],
    {
      CLIPY_STUB_DURATION: "3700",
    },
  );
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(downloads().length, before + 1, "--frames downloads it");
  assert.ok(JSON.parse(forced.stdout).frames > 0);
}

// 6. A download that fails costs the pictures, never the import, and the
//    document says so with the command that finishes it.
{
  const run = await runCli(
    [YT, "--transcript", vtt, "--output", join(dir, "out-fail")],
    { CLIPY_STUB_DOWNLOAD: "fail" },
  );
  assert.equal(
    run.status,
    0,
    `a failed download must not fail the import: ${run.stderr}`,
  );
  const json = JSON.parse(run.stdout);
  assert.equal(json.ok, true);
  assert.equal(json.frames, 0);
  assert.equal(json.warnings.length, 1);
  assert.match(json.warnings[0].error, /frames could not be extracted/);
  assert.match(json.warnings[0].remediation, /clipy context import/);
  assert.doesNotMatch(
    json.warnings[0].remediation,
    /--sync/,
    "a local import is never told to upload",
  );
  const arec = readFileSync(json.contextPath, "utf8");
  assert.match(arec, /## Incomplete/);
  assert.match(
    arec,
    /To complete this bundle, re-run exactly: `clipy context import/,
  );
  assert.doesNotMatch(
    arec,
    /classifier asked for/,
    "no classifier ran, so none is blamed",
  );
  assert.doesNotMatch(arec, /server classification below/);
  assert.match(
    arec,
    /First we open the dashboard/,
    "the transcript is all there",
  );
}

// 7. An ffmpeg that is installed but cannot read the video: every cut is
//    skipped without an error, so the import has to notice it got nothing.
{
  const brokenDir = join(dir, "broken-ffmpeg");
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(brokenDir, "ffmpeg.exe"), "");
  const run = await runCli(
    [YT, "--transcript", vtt, "--output", join(dir, "out-broken")],
    {
      PATH: `${brokenDir}${delimiter}${binDir}${delimiter}${process.env.PATH}`,
      CLIPY_TEST_BROKEN_FFMPEG: "1",
    },
  );
  assert.equal(
    run.status,
    0,
    `frames that cannot be cut must not fail the import: ${run.stderr}`,
  );
  const json = JSON.parse(run.stdout);
  assert.equal(json.ok, true);
  assert.equal(json.frames, 0);
  assert.equal(
    json.warnings.length,
    1,
    "an import that planned frames and cut none says so",
  );
  assert.match(
    json.warnings[0].error,
    /none of the \d+ picked moments? could be cut/,
  );
  assert.notEqual(
    json.warnings[0].code,
    "ffmpeg_missing",
    "ffmpeg is installed; the fix is not to install it",
  );
  assert.match(json.warnings[0].remediation, /clipy context import/);
  assert.match(readFileSync(json.contextPath, "utf8"), /## Incomplete/);
}

process.stdout.write("context-local-frames: ok\n");
