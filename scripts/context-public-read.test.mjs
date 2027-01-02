#!/usr/bin/env node
/**
 * The skill says public recordings need no auth, so `clipy context <id>` must
 * print one without a stored key, and must not send the owner-only read receipt.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "index.js");
const home = mkdtempSync(join(tmpdir(), "clipy-public-read-"));

const requests = [];
const server = createServer((req, res) => {
  requests.push(`${req.method} ${req.url} ${req.headers.authorization ?? "anonymous"}`);
  if (req.url === "/api/agent-context/public1") {
    res.setHeader("content-type", "text/markdown");
    res.end("# Public take\n\n- Status: Complete\n");
  } else {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "Video not found" }));
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  CLIPY_API_KEY: "",
  CLIPY_API_URL: `http://127.0.0.1:${server.address().port}`,
};

function run(args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

const open = await run(["context", "public1"]);
assert.equal(open.code, 0, open.stderr);
assert.match(open.stdout, /# Public take/);
assert.deepEqual(requests, ["GET /api/agent-context/public1 anonymous"]);

// A recording that is not public still tells the user how to sign in.
const hidden = await run(["context", "private1"]);
assert.equal(hidden.code, 1);
assert.match(hidden.stderr, /Video not found.*clipy login/);

server.close();
console.log("context-public-read: ok");
