#!/usr/bin/env node
/**
 * The managed yt-dlp refreshes itself when stale and NEVER touches a
 * yt-dlp installed by the user.
 *
 * Each case runs in its own process because resolveYtDlp memoises its answer.
 * The update runner is injected so tests work on Windows, Linux and macOS
 * without requiring a native yt-dlp executable.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const ytdlpModule = join(here, "..", "dist", "context", "ytdlp.js");
const ytdlpModuleUrl = pathToFileURL(ytdlpModule).href;

const NODE_DIR = dirname(process.execPath);
const DAY_MS = 24 * 60 * 60 * 1000;

function writeStub(path) {
  writeFileSync(path, "test yt-dlp placeholder");
}

function resolveIn(home, path, log) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
          import(${JSON.stringify(ytdlpModuleUrl)})
            .then(async (m) => {
              const { appendFileSync } = await import("node:fs");
              const notes = [];

              const updateRunner = async (bin, args, timeoutMs) => {
                appendFileSync(
                  ${JSON.stringify(log)},
                  JSON.stringify(args) + "\\n"
                );

                return {
                  code: 0,
                  stdout: "",
                  stderr: ""
                };
              };

              const bin = await m.resolveYtDlp(
                (message) => notes.push(message),
                updateRunner
              );

              process.stdout.write(
                JSON.stringify({ bin, notes })
              );
            })
            .catch((err) => {
              console.error(err);
              process.exitCode = 1;
            });
        `,
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          PATH: path,
        },
      },
    );

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    child.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    child.on("error", reject);

    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

function calls(log) {
  if (!existsSync(log)) return [];

  return readFileSync(log, "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
}

// --- A stale managed copy updates itself -----------------------------

{
  const dir = mkdtempSync(join(tmpdir(), "clipy-upd-stale-"));
  const home = join(dir, "home");

  mkdirSync(join(home, ".clipy", "bin"), { recursive: true });

  const managed = join(
    home,
    ".clipy",
    "bin",
    process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp",
  );

  const log = join(dir, "calls.log");

  writeStub(managed);

  const old = new Date(Date.now() - 30 * DAY_MS);
  utimesSync(managed, old, old);

  const res = await resolveIn(home, NODE_DIR, log);

  assert.equal(res.status, 0, res.stderr);

  const { bin, notes } = JSON.parse(res.stdout);

  assert.equal(bin, managed, "the managed copy must be preferred");

  assert.deepEqual(
    calls(log).map((line) => JSON.parse(line)),
    [["-U"]],
    "a 30-day-old managed copy must self-update",
  );

  assert.ok(
    notes.some((n) => /30 days old/.test(n)),
    "the update must be narrated with the actual age",
  );

  assert.ok(
    notes.some((n) => /not a system install/.test(n)),
    "the narration must say whose binary is being touched",
  );

  // The mtime stamp means the next process does not re-check immediately.
  const res2 = await resolveIn(home, NODE_DIR, log);

  assert.equal(res2.status, 0, res2.stderr);

  assert.equal(
    JSON.parse(res2.stdout).notes.length,
    0,
    "a freshly checked copy must not re-check",
  );

  assert.equal(
    calls(log).length,
    1,
    "the update must not run twice in a row",
  );
}

// --- A fresh managed copy is left alone -------------------------------

{
  const dir = mkdtempSync(join(tmpdir(), "clipy-upd-fresh-"));
  const home = join(dir, "home");

  mkdirSync(join(home, ".clipy", "bin"), { recursive: true });

  const managed = join(
    home,
    ".clipy",
    "bin",
    process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp",
  );

  const log = join(dir, "calls.log");

  writeStub(managed);

  const recent = new Date(Date.now() - 2 * DAY_MS);
  utimesSync(managed, recent, recent);

  const res = await resolveIn(home, NODE_DIR, log);

  assert.equal(res.status, 0, res.stderr);

  assert.deepEqual(
    calls(log),
    [],
    "a 2-day-old copy must not be updated",
  );

  assert.deepEqual(
    JSON.parse(res.stdout).notes,
    [],
    "a fresh copy must not narrate anything",
  );
}

// --- A PATH-installed yt-dlp is NEVER updated ------------------------

{
  const dir = mkdtempSync(join(tmpdir(), "clipy-upd-path-"));
  const home = join(dir, "home");
  const binDir = join(dir, "bin");

  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const onPath = join(
    binDir,
    process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp",
  );

  const log = join(dir, "calls.log");

  writeStub(onPath);

  const ancient = new Date(Date.now() - 400 * DAY_MS);
  utimesSync(onPath, ancient, ancient);

  const pathValue = [
    binDir,
    NODE_DIR,
  ].join(process.platform === "win32" ? ";" : ":");

  const res = await resolveIn(home, pathValue, log);

  assert.equal(res.status, 0, res.stderr);

  assert.equal(
    JSON.parse(res.stdout).bin,
    onPath,
    "a PATH copy is still used",
  );

  assert.deepEqual(
    calls(log),
    [],
    "a user-installed yt-dlp must NEVER be self-updated, however old it is",
  );
}

process.stdout.write(
  "✓ yt-dlp management: stale managed copy self-updates once; PATH installs are never touched\n",
);
