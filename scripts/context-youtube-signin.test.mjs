#!/usr/bin/env node

/**
 * YouTube's "Sign in to confirm you're not a bot" wall gets its own stable
 * code and a remediation that works, instead of "report this as a bug".
 * CLIPY_YTDLP_COOKIES_FROM_BROWSER is opt-in, names a known browser only, and
 * can never inject another yt-dlp flag.
 */

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const m = await import(
  pathToFileURL(join(here, "..", "dist", "context", "ytdlp.js")).href
);

// --- cookieArgs -------------------------------------------------------------

assert.deepEqual(m.cookieArgs({}), [], "unset adds nothing");

assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "" }), []);

assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "chrome" }), [
  "--cookies-from-browser",
  "chrome",
]);

assert.deepEqual(
  m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "Firefox" }),
  ["--cookies-from-browser", "Firefox"],
);

assert.deepEqual(
  m.cookieArgs({
    CLIPY_YTDLP_COOKIES_FROM_BROWSER: "chrome:Profile 1",
  }),
  [],
  "whitespace is refused",
);

assert.deepEqual(
  m.cookieArgs({
    CLIPY_YTDLP_COOKIES_FROM_BROWSER: "chrome:Default",
  }),
  ["--cookies-from-browser", "chrome:Default"],
);

assert.deepEqual(
  m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "netscape" }),
  [],
  "unknown browser is ignored",
);

assert.deepEqual(
  m.cookieArgs({
    CLIPY_YTDLP_COOKIES_FROM_BROWSER: "--exec=rm",
  }),
  [],
  "a flag can never get through",
);

// --- the wall is recognised -------------------------------------------------

assert.ok(
  m.isSignInWall(
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser",
  ),
);

assert.ok(
  m.isSignInWall("ERROR: [youtube] abc: Sign in to confirm you're not a bot."),
);

assert.ok(!m.isSignInWall("ERROR: [youtube] abc: Video unavailable"));

// --- fetchVideoMeta turns the wall into youtube_sign_in_required -----------

const calls = [];

const stubRunner = async (bin, args, timeoutMs) => {
  calls.push([...args]);

  return {
    code: 1,
    stdout: "",
    stderr:
      "ERROR: [youtube] jNQXAC9IVRw: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication.\n",
  };
};

// First test: no cookies configured.
delete process.env.CLIPY_YTDLP_COOKIES_FROM_BROWSER;

await assert.rejects(
  () =>
    m.fetchVideoMeta(
      "yt-dlp-test",
      "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      stubRunner,
    ),
  (e) => {
    assert.equal(e.name, "ImportError");
    assert.equal(e.code, "youtube_sign_in_required");

    assert.match(e.remediation, /CLIPY_YTDLP_COOKIES_FROM_BROWSER=chrome/);

    assert.doesNotMatch(e.remediation, /report this output as a bug/);

    return true;
  },
);

assert.equal(calls.length, 1);

const withoutCookies = calls[0];

assert.ok(
  !withoutCookies.includes("--cookies-from-browser"),
  "no cookies unless asked",
);

assert.deepEqual(
  withoutCookies.slice(0, 2),
  ["--ignore-config", "--no-playlist"],
  "--ignore-config stays first",
);

// Second test: Chrome cookies explicitly configured.
process.env.CLIPY_YTDLP_COOKIES_FROM_BROWSER = "chrome";

await assert.rejects(
  () =>
    m.fetchVideoMeta(
      "yt-dlp-test",
      "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      stubRunner,
    ),
  (e) => {
    assert.equal(e.name, "ImportError");
    assert.equal(e.code, "youtube_sign_in_required");

    assert.match(
      e.remediation,
      /still refused/,
      "with cookies set, the advice changes",
    );

    return true;
  },
);

assert.equal(calls.length, 2);

const withCookies = calls[1];
const cookieIndex = withCookies.indexOf("--cookies-from-browser");

assert.ok(
  cookieIndex > 0 && withCookies[cookieIndex + 1] === "chrome",
  "the opt-in reaches yt-dlp as two argv entries",
);

console.log("context-youtube-signin: ok");
