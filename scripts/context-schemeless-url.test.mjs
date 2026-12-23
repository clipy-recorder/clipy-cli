#!/usr/bin/env node
/**
 * Links pasted without https://, the way people type or copy them:
 * `youtube.com/watch?v=ID`, `youtu.be/ID`, `loom.com/share/ID`.
 * Offline: the CLI cases use links that are refused before any request.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const { normalizeVideoLink } = await import(pathToFileURL(join(dist, "context", "importCmd.js")).href);
const { parseYoutubePlaylistId } = await import(pathToFileURL(join(dist, "context", "youtubeUrl.js")).href);

const LOOM_ID = "8961c11d90fd42d6a8d1bacc71834c90";

for (const link of [
  "youtube.com/watch?v=77FB-LS0Bjk",
  "www.youtube.com/watch?v=77FB-LS0Bjk",
  "m.youtube.com/watch?v=77FB-LS0Bjk",
  "YouTube.com/watch?v=77FB-LS0Bjk",
  "youtu.be/77FB-LS0Bjk",
  "youtube.com/playlist?list=PL1234567890",
  `loom.com/share/${LOOM_ID}`,
  `www.loom.com/share/${LOOM_ID}`,
]) {
  assert.equal(normalizeVideoLink(link), `https://${link}`, `should add https:// to ${link}`);
}
assert.equal(normalizeVideoLink("  youtu.be/77FB-LS0Bjk "), "https://youtu.be/77FB-LS0Bjk");
assert.equal(parseYoutubePlaylistId(normalizeVideoLink("youtube.com/playlist?list=PL1234567890")), "PL1234567890");

for (const [input, why] of [
  ["https://youtu.be/77FB-LS0Bjk", "a link that already has a scheme"],
  ["http://youtu.be/77FB-LS0Bjk", "an http link"],
  ["demo.mov", "a file name"],
  ["./videos/demo.mov", "a relative path"],
  ["C:\\Users\\ada\\demo.mov", "a Windows path"],
  ["youtube.com\\demo.mov", "a Windows path in a folder named like the host"],
  ["notyoutube.com/watch?v=77FB-LS0Bjk", "a host that only ends like YouTube"],
  ["youtube.com.example.com/watch?v=77FB-LS0Bjk", "a host that only starts like YouTube"],
  ["example.com/watch?v=77FB-LS0Bjk", "another site"],
  ["", "empty input"],
]) {
  assert.equal(normalizeVideoLink(input), input, `should leave ${why} alone`);
}

const dir = mkdtempSync(join(tmpdir(), "clipy-schemeless-"));
try {
  const run = (target) => {
    const result = spawnSync(process.execPath, [join(dist, "index.js"), "context", "import", target, "--json"], {
      cwd: dir,
      env: { ...process.env, HOME: dir, USERPROFILE: dir, CLIPY_API_KEY: "" },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.status, 1, result.stderr);
    return JSON.stringify(JSON.parse(result.stdout));
  };

  // Recognised as YouTube/Loom, so the user gets the message about THAT link.
  assert.match(run("youtube.com/@someChannel"), /could not find a video id/);
  assert.match(run("loom.com/spaces/team"), /could not find a Loom video id/);

  // A real file wins over a link that spells the same.
  mkdirSync(join(dir, "loom.com"));
  writeFileSync(join(dir, "loom.com", "demo.mov"), "x");
  assert.match(run("loom.com/demo.mov"), /local files need a transcript/);

  // The dead end names every kind of input that works.
  assert.match(run("missing.mp4"), /not a YouTube, Loom or X link, or a readable local file/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("context scheme-less links ok");
