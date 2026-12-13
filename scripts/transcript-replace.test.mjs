#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const revision = "a".repeat(64);
const ready = { status: "ready", revision: "b".repeat(64) };
const apiKey = "clipy_sk_test";
const plaintext = "corrected transcript";
const conflict = "Transcript changed since editing began. Refresh and try again.";
const transcriptRoute = "/api/v1/recordings/public-1/transcript";

test("transcript replacement", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "clipy-transcript-replace-"));
  const replacement = join(dir, "replacement.json");
  const shortDeadline = join(dir, "short-deadline.cjs");
  // Keep real HTTP and AbortController behavior. Shorten only the CLI's
  // existing 20-second deadline, inside subprocesses that exercise timeouts.
  writeFileSync(shortDeadline, `
const schedule = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 20_000 ? 1000 : ms, ...args);
`);

  const requests = [];
  let respond;
  const server = createServer((req, res) => {
    const request = { method: req.method, url: req.url, body: "" };
    requests.push(request);
    if (req.method !== "PUT" || req.url !== transcriptRoute) {
      res.writeHead(404).end();
      return;
    }
    req.setEncoding("utf8");
    req.on("data", (chunk) => { request.body += chunk; });
    req.on("end", () => respond(res));
  });
  t.after(async () => {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  });
  const apiUrl = await listen(server);

  async function close(server) {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }

  async function listen(server) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    return `http://127.0.0.1:${server.address().port}`;
  }

  function run(args, input, preload = []) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...preload, cli, ...args], {
        env: {
          ...process.env,
          CLIPY_API_KEY: apiKey,
          CLIPY_API_URL: apiUrl,
          NODE_OPTIONS: "",
          NO_COLOR: "1",
          XDG_CONFIG_HOME: dir,
        },
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const watchdog = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, 8_000);
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.on("error", (error) => {
        clearTimeout(watchdog);
        reject(error);
      });
      child.on("close", (code, signal) => {
        clearTimeout(watchdog);
        resolve({ code, signal, stdout, stderr, timedOut });
      });
      if (child.stdin) {
        child.stdin.on("error", (error) => {
          if (error.code !== "EPIPE") reject(error);
        });
        child.stdin.end(input);
      }
    });
  }

  function replace(file = replacement, input, preload) {
    return run(["transcript", "public-1", "--replace", file, "--revision", revision], input, preload);
  }

  function reply(status, body) {
    return (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  }

  function assertExit(result, code) {
    assert.equal(result.timedOut, false, "the CLI did not exit before the subprocess watchdog");
    assert.equal(result.signal, null);
    assert.equal(result.code, code, result.stderr);
  }

  function assertPuts(count) {
    assert.equal(requests.length, count);
    for (const { method, url } of requests) {
      assert.equal(method, "PUT");
      assert.equal(url, transcriptRoute);
    }
  }

  async function check(name, fn) {
    await t.test(name, async () => {
      requests.length = 0;
      respond = reply(200, ready);
      writeFileSync(replacement, JSON.stringify({ plaintext }));
      await fn();
    });
  }

  await check("documents the required revision and rejects an omitted revision without a PUT", async () => {
    const guide = await run(["guide", "--json"]);
    assertExit(guide, 0);
    const transcriptGuide = JSON.parse(guide.stdout).commands.find((command) => command.name === "transcript");
    assert.match(transcriptGuide.usage, /--replace .* --revision <sha256>/);
    assert.ok(transcriptGuide.flags.includes("--revision <sha256>"));

    const missing = await run(["transcript", "public-1", "--replace", replacement]);
    assertExit(missing, 2);
    assert.match(missing.stderr, /--revision is required/);
    assert.equal(requests.length, 0);
  });

  await check("rejects missing and unreadable files without a PUT", async () => {
    const missing = await replace(join(dir, "missing.json"));
    assertExit(missing, 2);
    assert.match(missing.stderr, /cannot read.*missing\.json.*file not found/i);
    const unreadable = await replace(dir);
    assertExit(unreadable, 2);
    assert.match(unreadable.stderr, /cannot read.*clipy-transcript-replace/i);
    assert.equal(requests.length, 0);
  });

  for (const [name, raw, diagnostic] of [
    ["malformed JSON", '{"plaintext":"private fixture",', /valid JSON/],
    ["null", "null", /JSON object/],
    ["array", "[]", /JSON object/],
    ["string", '"text"', /JSON object/],
    ["number", "1", /JSON object/],
    ["boolean", "true", /JSON object/],
    ["missing transcript fields", "{}", /plaintext.*segments/],
    ["non-string plaintext", '{"plaintext":42}', /plaintext.*string/],
    ["non-array segments", '{"segments":"text"}', /segments.*array/],
    ["invalid segment entries", '{"segments":[null]}', /segments.*start.*end.*text/],
    ["non-numeric segment timestamps", '{"segments":[{"start":"0","end":1,"text":"x"}]}', /segments.*start.*end.*text/],
    ["non-string segment text", '{"segments":[{"start":0,"end":1,"text":42}]}', /segments.*start.*end.*text/],
  ]) {
    await check(`rejects ${name} without a PUT`, async () => {
      writeFileSync(replacement, raw);
      const result = await replace();
      assertExit(result, 2);
      assert.match(result.stderr, diagnostic);
      assert.doesNotMatch(result.stderr, /private fixture/);
      assert.equal(requests.length, 0);
    });
  }

  await check("reads a file and exits promptly after a successful PUT", async () => {
    const result = await replace();
    assertExit(result, 0);
    assert.deepEqual(JSON.parse(result.stdout), ready);
    assertPuts(1);
    assert.deepEqual(JSON.parse(requests[0].body), { plaintext, expectedRevision: revision });
  });

  await check("accepts stdin, preserves fields and empty values, and uses the CLI revision", async () => {
    const body = {
      plaintext: "",
      segments: [{ start: 0, end: 1.5, text: "", speaker: "Demo" }],
      language: "en",
      expectedRevision: "c".repeat(64),
    };
    for (const segments of [body.segments, []]) {
      const result = await replace("-", JSON.stringify({ ...body, segments }));
      assertExit(result, 0);
      assert.deepEqual(JSON.parse(result.stdout), ready);
      assert.deepEqual(JSON.parse(requests.at(-1).body), { ...body, segments, expectedRevision: revision });
    }
    assertPuts(2);
  });

  await check("preserves HTTP 403 ingest guidance", async () => {
    respond = reply(403, { error: "Write permission required" });
    const result = await replace();
    assertExit(result, 1);
    assert.match(result.stderr, /Clipy API error 403/);
    assert.match(result.stderr, /needs the "ingest" permission/);
    assert.doesNotMatch(result.stderr, /Write permission required/);
    assertPuts(1);
  });

  await check("gives HTTP 409 revision guidance even for a punctuation-only segment", async () => {
    writeFileSync(replacement, JSON.stringify({ segments: [{ start: 0, end: 1, text: "." }] }));
    respond = reply(409, { error: conflict });
    const result = await replace();
    assertExit(result, 1);
    assert.match(result.stderr, /409.*revision conflict/i);
    assert.match(result.stderr, /re-read.*transcript.*revision.*before retrying/i);
    assert.match(result.stderr, /clipy transcript <id> --json/);
    assert.doesNotMatch(result.stderr, /Refresh and try again/);
    assertPuts(1);
  });

  await check("handles HTTP 502 with JSON null", async () => {
    respond = reply(502, null);
    const result = await replace();
    assertExit(result, 1);
    assert.match(result.stderr, /Clipy API error 502/);
    assert.doesNotMatch(result.stderr, /Cannot read properties/);
    assertPuts(1);
  });

  await check("reports the status for a non-JSON error without printing the body", async () => {
    respond = (res) => res.writeHead(502).end(`<html>${apiKey} ${plaintext}</html>`);
    const result = await replace();
    assertExit(result, 1);
    assert.match(result.stderr, /Clipy API error 502/);
    assert.doesNotMatch(result.stderr, /<html>|clipy_sk_test|corrected transcript/);
    assertPuts(1);
  });

  await check("withholds JSON errors that echo the key or the full transcript", async () => {
    for (const value of [apiKey, `Authorization: Bearer ${apiKey}`, plaintext]) {
      respond = reply(400, { error: `Invalid request: ${value}` });
      const result = await replace();
      assertExit(result, 1);
      assert.match(result.stderr, /Clipy API error 400/);
      assert.doesNotMatch(result.stdout + result.stderr, /Authorization:|clipy_sk_test|corrected transcript/);
    }
    assertPuts(3);
  });

  await check("withholds a partial transcript excerpt from a server error", async () => {
    respond = reply(400, { error: "Invalid request near the word corrected" });
    const result = await replace();
    assertExit(result, 1);
    assert.match(result.stderr, /Clipy API error 400/);
    assert.doesNotMatch(result.stdout + result.stderr, /corrected|clipy_sk_test/);
    assertPuts(1);
  });

  let redirectedRequests = 0;
  const redirectTarget = createServer((req, res) => {
    redirectedRequests++;
    req.resume();
    res.end(JSON.stringify(ready));
  });
  t.after(() => close(redirectTarget));
  const redirectOrigin = await listen(redirectTarget);
  const location = `${redirectOrigin}/redirected?token=dummy-redirect-secret`;
  for (const status of [301, 302, 303, 307, 308]) {
    await check(`refuses HTTP ${status} without following the redirect`, async () => {
      redirectedRequests = 0;
      respond = (res) => res.writeHead(status, { location }).end(`${plaintext} ${apiKey}`);
      const result = await replace();
      assertPuts(1);
      assert.equal(redirectedRequests, 0, "the CLI contacted the redirect target");
      assertExit(result, 1);
      assert.match(result.stderr, new RegExp(`HTTP ${status}.*redirect`, "i"));
      assert.match(result.stderr, /canonical API URL/i);
      assert.equal(result.stdout, "");
      assert.ok(!result.stderr.includes(redirectOrigin));
      assert.doesNotMatch(result.stderr, /redirected\?|dummy-redirect-secret|clipy_sk_test|corrected transcript/);
    });
  }

  await check("reports a dropped connection without retrying", async () => {
    respond = (res) => res.destroy();
    const result = await replace();
    assertExit(result, 1);
    assert.match(result.stderr, /connection.*interrupted/i);
    assert.match(result.stderr, /re-read.*transcript.*revision/i);
    assertPuts(1);
  });

  await check("reports an interrupted response body without retrying", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"status":', () => res.destroy());
    };
    const result = await replace();
    assertExit(result, 1);
    assert.match(result.stderr, /connection.*interrupted/i);
    assert.match(result.stderr, /re-read.*transcript.*revision/i);
    assertPuts(1);
  });

  for (const [name, expectedStatus, handleResponse] of [
    ["before response headers", null, () => {}],
    ["during the response body", "200", (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"status":');
    }],
  ]) {
    await check(`times out ${name} without retrying`, async () => {
      respond = handleResponse;
      const result = await replace(replacement, undefined, ["--require", shortDeadline]);
      assertExit(result, 1);
      assert.match(result.stderr, /timed out after 20s/i);
      assert.equal(result.stderr.match(/\bHTTP (\d+)\b/)?.[1] ?? null, expectedStatus);
      assert.match(result.stderr, /may have.*applied/i);
      assert.match(result.stderr, /re-read.*transcript.*revision/i);
      assertPuts(1);
    });
  }
});
