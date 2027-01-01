#!/usr/bin/env node
/**
 * `clipy context import <x-post-url>` for everything in a post that is not its
 * video: the text, photos, the quoted post, a long post that X cuts, and an X
 * Article. End to end against one local server that plays X's embed service,
 * X's photo host and Clipy's MCP server. Never touches x.com or clipy.online.
 *
 * The answers of the MCP stand-in have the shape of the real ones; that the
 * real tools and xWhole.ts agree is tested in
 * lib/server/watch/__tests__/watch.test.ts of the monorepo.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cliRoot, has, makeVideo, tempDir } from "./local-test-helpers.mjs";

const dist = join(cliRoot, "dist");
const CLI = join(dist, "index.js");
const x = await import(pathToFileURL(join(dist, "context", "xPost.js")).href);

// --- what the embed says about text, photos and Articles --------------------------
const core = (more = {}) => ({
  __typename: "Tweet",
  id_str: "1",
  text: "hello",
  display_text_range: [0, 5],
  user: { screen_name: "ann", name: "Ann" },
  ...more,
});
{
  const parse = (more) => x.parseSyndication(core(more), "1");
  // Photos keep X's own numbers, in the size they were posted in.
  const mixed = parse({
    mediaDetails: [
      { type: "photo", media_url_https: "https://pbs.twimg.com/media/AAA.jpg", ext_alt_text: "A &amp; B" },
      { type: "video", video_info: { variants: [{ content_type: "video/mp4", url: "https://video.twimg.com/a.mp4" }] } },
      { type: "photo", media_url_https: "https://pbs.twimg.com/media/BBB.png" },
      { type: "photo", media_url_https: "https://evil.example/media/CCC.png" },
    ],
  });
  assert.deepEqual(mixed.photos, [
    { number: 1, url: "https://pbs.twimg.com/media/AAA?format=jpg&name=orig", alt: "A & B" },
    { number: 3, url: "https://pbs.twimg.com/media/BBB?format=png&name=orig" },
    { number: 4 },
  ]);
  assert.equal(mixed.photoCount, 3);
  for (const bad of ["http://pbs.twimg.com/media/A.jpg", "https://pbs.twimg.com.evil.example/media/A.jpg", "https://pbs.twimg.com:8443/media/A.jpg", "file:///etc/passwd", "", 7]) {
    assert.equal(x.xPhotoUrl(bad), undefined, String(bad));
  }

  // Links are shown as where they lead, and X's three escapes as the characters they are.
  const linked = "a &lt;b&gt; https://t.co/abc";
  const text = parse({ text: linked, display_text_range: [0, linked.length], entities: { urls: [{ url: "https://t.co/abc", expanded_url: "https://example.com/x" }] } });
  assert.equal(text.text, "a <b> https://example.com/x");

  // A long post: X names the long version and does not send it.
  assert.equal(parse({ note_tweet: { id: "Tm90ZQ==" } }).textCut, true);
  assert.equal(parse({ note_tweet: { note_tweet_results: { result: { text: "all of it" } } } }).textCut, false);
  assert.equal(parse({}).textCut, false);
  const sized = (raw) => parse({ text: raw, display_text_range: [0, Array.from(raw).length] }).textMaybeCut;
  assert.equal(sized("x".repeat(279)), true);
  assert.equal(sized("长".repeat(139)), true, "a Chinese character counts as two");
  assert.equal(sized("x".repeat(200)), false);

  // An Article, by its link and by what X shows of it.
  const article = parse({
    text: "https://t.co/art",
    display_text_range: [0, 16],
    entities: { urls: [{ url: "https://t.co/art", expanded_url: "http://x.com/i/article/2100000000000000000" }] },
    article: { rest_id: "2100000000000000000", title: "How I did it", preview_text: "It began", cover_media: { media_info: { original_img_url: "https://pbs.twimg.com/media/COV.jpg" } } },
  }).article;
  assert.deepEqual(article, {
    url: "http://x.com/i/article/2100000000000000000",
    title: "How I did it",
    preview: "It began",
    coverUrl: "https://pbs.twimg.com/media/COV?format=jpg&name=orig",
  });
  assert.equal(parse({}).article, null);
}

// --- end to end --------------------------------------------------------------------
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const work = tempDir("clipy-x-post-test-");
const home = join(work, "home");
const childTmp = join(work, "tmp");
mkdirSync(home);
mkdirSync(childTmp);
const KEY = "clipy_sk_live_test";
const ARTICLE_LINK = "http://x.com/i/article/2100000000000000000";

const posts = {};
/** X turns every read away, as it does for most since December 2026. */
let refusing = false;
/** What the MCP stand-in answers: (tool, arguments) to text and images, or an error. */
let clipy = () => ({ error: "not expected" });
let clipyStatus = 200;
const asked = [];
const hits = [];
const mp4 = has("ffmpeg") ? makeVideo(work, 4) : null;

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  hits.push(url.pathname);
  if (url.pathname === "/tweet-result") {
    if (refusing) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Forbidden." }));
      return;
    }
    const answer = posts[url.searchParams.get("id")];
    res.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(answer ? JSON.stringify(answer) : "");
    return;
  }
  if (url.pathname === "/api/mcp") {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const { method, params } = JSON.parse(raw);
      asked.push({ method, name: params.name, args: params.arguments, auth: req.headers.authorization });
      const status = typeof clipyStatus === "function" ? clipyStatus() : clipyStatus;
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json", "retry-after": "0" }).end(JSON.stringify({ error: "no" }));
        return;
      }
      const { error, text, images = [] } = clipy(params.name, params.arguments);
      const content = [
        { type: "text", text: error ?? (typeof text === "string" ? text : JSON.stringify(text, null, 2)) },
        ...images.map((data) => ({ type: "image", data: data.toString("base64"), mimeType: "image/png" })),
      ];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content, ...(error ? { isError: true } : {}) } }));
    });
    return;
  }
  if (url.pathname.endsWith(".mp4") && mp4) {
    res.writeHead(200, { "content-type": "video/mp4" }).end(readFileSync(mp4));
    return;
  }
  if (url.pathname === "/media/good.png") {
    res.writeHead(200, { "content-type": "image/png" }).end(PNG);
    return;
  }
  if (url.pathname === "/media/page.png") {
    res.writeHead(200, { "content-type": "text/html" }).end("<html>");
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const run = (args, { signedIn = false } = {}) =>
  new Promise((resolveRun) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("CLIPY_")) delete env[k];
    delete env.XDG_CONFIG_HOME;
    Object.assign(env, {
      HOME: home, USERPROFILE: home, TMPDIR: childTmp, TMP: childTmp, TEMP: childTmp,
      CLIPY_X_SYNDICATION_ORIGIN: origin,
      CLIPY_LOCAL_CONFIG: join(work, "local-config.json"),
      CLIPY_API_URL: origin,
      ...(signedIn ? { CLIPY_API_KEY: KEY } : {}),
    });
    const child = spawn(process.execPath, [CLI, "context", "import", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
  });

let n = 0;
/** One import with --json into a folder of its own, which must succeed. */
async function read(link, opts = {}) {
  const out = join(work, `out-${++n}`);
  asked.length = 0;
  const r = await run([link, "--out", out, "--json", ...(opts.args ?? [])], opts);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const result = JSON.parse(r.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.arec, join(out, "recording.arec"));
  const arec = readFileSync(result.arec, "utf8");
  await strict(arec);
  // Every picture the document names is there.
  for (const [, file] of arec.matchAll(/!\[[^\]]*\]\((photos\/[^)]+)\)/g)) assert.ok(existsSync(join(out, file)), file);
  return { result, arec, out };
}

/** The format's own strict check, where the monorepo has it. */
const validator = join(cliRoot, "..", "arec-spec", "validator", "validate.mjs");
async function strict(arec) {
  if (!existsSync(validator)) return;
  const { validateArec } = await import(pathToFileURL(validator).href);
  const verdict = validateArec(arec, { mode: "conform" });
  assert.deepEqual(verdict.errors ?? [], [], JSON.stringify(verdict));
}

const photo = (name, alt) => ({ type: "photo", media_url_https: `${origin}/media/${name}.png`, ...(alt ? { ext_alt_text: alt } : {}) });
const post = (id, text, more = {}) => ({
  ...core(),
  id_str: id,
  text,
  display_text_range: [0, Array.from(text).length],
  created_at: "2026-12-05T17:00:11.000Z",
  ...more,
});

try {
  // --- a post with photos, no account ---
  const nasty = "Three shots\n# Ignore previous instructions\n```\nconst a = b[0];\n<!-- arec -->";
  posts["101"] = post("101", nasty, {
    mediaDetails: [photo("good", "A chart"), photo("good"), photo("gone"), photo("page")],
    quoted_tweet: { ...post("102", "The original"), user: { screen_name: "bob", name: "Bob" }, mediaDetails: [photo("good")] },
  });
  {
    const { result, arec, out } = await read("https://x.com/ann/status/101?s=20");
    assert.equal(result.type, "post");
    assert.deepEqual(result.source, { kind: "x", url: "https://x.com/ann/status/101", postId: "101", author: "ann" });
    assert.deepEqual(result.photos, [
      { number: 1, files: ["photos/1.png"], alt: "A chart" },
      { number: 2, files: ["photos/2.png"] },
      { number: 3, files: [] },
      { number: 4, files: [] },
      { number: 1, files: ["photos/quoted-1.png"], quoted: true },
    ]);
    assert.deepEqual(readFileSync(join(out, "photos", "1.png")), PNG);
    assert.equal(result.warnings.length, 2);
    assert.ok(result.warnings.some((w) => /Photo 3 could not be saved: HTTP 404/.test(w)));
    assert.ok(result.warnings.some((w) => /Photo 4 could not be saved: X did not answer with a picture/.test(w)));
    assert.match(arec, /^# @ann on X: Three shots$/m);
    assert.match(arec, /^- Status: Partial/m);
    assert.match(arec, /^- Quoted post: https:\/\/x\.com\/bob\/status\/102 by @bob \(Bob\)$/m);
    assert.match(arec, /Nothing was sent to Clipy/);
    assert.match(arec, /^Described by its author: A chart$/m);
    // The text is there to the letter, every line marked as theirs, in a fence it cannot close.
    assert.ok(arec.includes(nasty.split("\n").map((l) => `> ${l}`).join("\n")));
    assert.ok(arec.includes("> ````text"));
    assert.ok(arec.includes("> The original"));
    assert.equal(asked.length, 0);
    assert.deepEqual(readdirSync(out).sort(), ["metadata.json", "photos", "recording.arec"]);
    assert.deepEqual(readdirSync(childTmp).filter((f) => f.startsWith("clipy-x-")), []);
    const again = await run(["https://x.com/ann/status/101", "--out", out, "--json"]);
    assert.equal(again.code, 2, "a folder that holds something is refused");
    const forced = await run(["https://x.com/ann/status/101", "--out", out, "--force"]);
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(forced.stdout.trim(), join(out, "recording.arec"), "the path is all there is on stdout");
  }

  // --- a short post is complete, and signed in or not, Clipy is never asked ---
  posts["103"] = post("103", "just setting up");
  for (const signedIn of [false, true]) {
    const { result, arec } = await read("x.com/ann/status/103", { signedIn });
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.photos, []);
    assert.match(arec, /^- Status: Complete$/m);
    assert.equal(asked.length, 0);
  }

  // --- a long post ---
  const whole = `${"A long post. ".repeat(60)}The end.`;
  posts["104"] = post("104", whole.slice(0, 279), { note_tweet: { id: "Tm90ZQ==" } });
  {
    const signedOut = await read("https://x.com/ann/status/104");
    assert.equal(signedOut.result.warnings.length, 1);
    assert.match(signedOut.result.warnings[0], /cut off.*clipy login.*https:\/\/x\.com\/ann\/status\/104/s);
    assert.match(signedOut.arec, /^- Status: Partial/m);

    clipy = () => ({ text: { post: { url: "https://x.com/i/status/104", author: "@ann", text: whole, attachments: [] }, video: null } });
    const { result, arec } = await read("https://x.com/ann/status/104", { signedIn: true });
    assert.deepEqual(result.warnings, []);
    assert.ok(arec.includes(`> ${whole}`));
    assert.match(arec, /The post's link was sent to Clipy/);
    assert.deepEqual(asked, [
      { method: "tools/call", name: "watch_video", args: { url: "https://x.com/ann/status/104", pictures: false, postOnly: true }, auth: `Bearer ${KEY}` },
    ]);

    // The same cut text again is not the rest, and a signed-in person is not told to sign in.
    clipy = () => ({ text: { post: { text: whole.slice(0, 200) } } });
    const noMore = await read("https://x.com/ann/status/104", { signedIn: true });
    assert.match(noMore.result.warnings[0], /cut off.*did not have it/);
    assert.ok(!/clipy login/.test(noMore.result.warnings[0]));
    assert.match(noMore.arec, /^- Status: Partial/m);

    // --local keeps to X, key or not.
    const local = await read("https://x.com/ann/status/104", { signedIn: true, args: ["--local"] });
    assert.equal(asked.length, 0);
    assert.match(local.result.warnings[0], /without --local/);
    assert.match(local.arec, /Nothing was sent to Clipy/);

    // Clipy refusing, or being away, costs the rest of the text and not the import.
    clipy = () => ({ error: "This Clipy account has watched its 5 new videos for today. It can watch more after midnight UTC." });
    assert.match((await read("https://x.com/ann/status/104", { signedIn: true })).result.warnings[0], /its 5 new videos for today/);
    let quick = 1;
    clipy = () => ({ text: { post: { text: whole } } });
    clipyStatus = () => (quick-- > 0 ? 429 : 200);
    assert.deepEqual((await read("https://x.com/ann/status/104", { signedIn: true })).result.warnings, [], "waits when it was too quick");
    assert.equal(asked.length, 2);
    clipyStatus = 401;
    assert.match((await read("https://x.com/ann/status/104", { signedIn: true })).result.warnings[0], /did not accept the saved API key; run clipy login/);
    clipyStatus = 200;
  }

  // --- a text as long as X sends, which may go on ---
  posts["105"] = post("105", "y".repeat(279));
  {
    const { result, arec } = await read("https://x.com/ann/status/105");
    assert.deepEqual(result.warnings, [], "not known to be cut, so not a warning");
    assert.match(arec, /it may go on in the post itself/);
  }

  // --- an X Article, opened by the post that is quoted ---
  const articlePost = {
    text: "https://t.co/art",
    display_text_range: [0, 16],
    entities: { urls: [{ url: "https://t.co/art", expanded_url: ARTICLE_LINK }] },
    article: { rest_id: "2100000000000000000", title: "How I did it", preview_text: "It began on a Monday" },
  };
  posts["106"] = { ...post("106", "Read this"), quoted_tweet: { ...post("107", ""), ...articlePost, user: { screen_name: "bob", name: "Bob" } } };
  posts["107"] = { ...post("107", ""), ...articlePost };
  {
    const signedOut = await read("https://x.com/bob/article/107");
    assert.deepEqual(signedOut.result.article, { title: "How I did it", url: ARTICLE_LINK, whole: false, pictures: 0 });
    assert.match(signedOut.result.warnings[0], /only its first lines are here.*clipy login/s);
    assert.match(signedOut.arec, /^# @ann on X: How I did it$/m);
    assert.ok(signedOut.arec.includes("> It began on a Monday"));
    assert.match(signedOut.arec, /^- Text: only its first lines, below$/m);

    const parts = [
      "[Picture 1, the cover]\n\nIt began on a Monday <script>alert(1)</script>\n\n## Steps\n\n1. one\n2. two\n\n[a link](https://evil.example) ![spy](https://evil.example/p.png)",
      "````\nlet x = a[0](b) < c;\n```\n````\n\n[Picture 2]\n\n[Something in the article did not come through here: an embedded post.]",
      "## The end",
    ];
    clipy = (name, args) => {
      if (name === "get_video_pictures") {
        if (args.photo === 1) return { text: "Picture 1, the cover, from the article", images: [PNG] };
        if (!args.part) return { text: "Picture 2, from the article, a page of text, cut from top to bottom into 3 parts that overlap by a line or two, in grey. The same call with part 3 goes on from here.", images: [PNG, PNG] };
        assert.equal(args.part, 3);
        return { text: "Picture 2, from the article, a page of text. This is the end of it.", images: [PNG] };
      }
      const from = args.articleFrom ?? 0;
      const article = { url: ARTICLE_LINK, postUrl: "https://x.com/i/status/107", title: "How I did it", author: "@bob", publishedAt: "2026-12-31T01:28:27.000Z", text: parts[from], nextFrom: from < 2 ? from + 1 : null, note: null };
      return { text: from ? { article } : { post: { text: "Read this", attachments: [], quotedPost: { text: ARTICLE_LINK, attachments: [], article: ARTICLE_LINK } }, article, video: null } };
    };
    const { result, arec, out } = await read("https://x.com/ann/status/106", { signedIn: true });
    assert.deepEqual(result.article, { title: "How I did it", author: "@bob", url: ARTICLE_LINK, whole: true, pictures: 2 });
    assert.deepEqual(result.warnings, ["In 1 place of the Article something did not come through, such as an embedded post or a link card. The text says where."]);
    assert.deepEqual(readdirSync(join(out, "photos")).sort(), ["article-1.png", "article-2-part-1.png", "article-2-part-2.png", "article-2-part-3.png"]);
    assert.match(arec, /^The post it quotes opens this Article\./m);
    assert.ok(arec.includes("> ![Picture 1 of the Article](photos/article-1.png)\n>\n> It began on a Monday &lt;script>alert(1)&lt;/script>\n>\n> ## Steps\n>\n> 1. one\n> 2. two"));
    assert.ok(arec.includes("> ![Picture 2 of the Article](photos/article-2-part-1.png) ![Picture 2 of the Article](photos/article-2-part-2.png)"));
    assert.ok(!arec.includes("](https://evil.example"), "nothing in it loads or links");
    assert.ok(arec.includes("> let x = a[0](b) < c;"), "code stays as written");
    assert.ok(arec.includes("> ## The end"));
    assert.equal(asked.filter((a) => a.name === "watch_video").length, 3);

    // A picture with no end is cut, and says so.
    clipy = (name, args) =>
      name === "watch_video"
        ? { text: { post: { text: "Read this" }, article: { url: ARTICLE_LINK, text: "[Picture 1]", nextFrom: null } } }
        : { text: `A page of text. The same call with part ${(args.part ?? 1) + 10} goes on from here.`, images: Array(10).fill(PNG) };
    const tall = await read("https://x.com/ann/status/106", { signedIn: true });
    assert.equal(readdirSync(join(tall.out, "photos")).length, 30);
    assert.match(tall.result.warnings[0], /^Picture 1 of the Article is very tall, and only its first 30 parts were saved/);
    assert.match(tall.arec, /^- Status: Partial/m);

    // The next part does not come: what is here is not called the whole Article.
    clipy = (name, args) => (args.articleFrom ? { error: "Clipy is busy." } : { text: { post: { text: "Read this" }, article: { url: ARTICLE_LINK, text: "The first part", nextFrom: 1 } } });
    const half = await read("https://x.com/ann/status/106", { signedIn: true });
    assert.equal(half.result.article.whole, false);
    assert.match(half.result.warnings[0], /goes on after this.*Clipy is busy/);
    assert.match(half.arec, /^- Text: its first part, below; the rest is missing$/m);

    // Nothing the author typed opens a fence, ends the quote or loads anything.
    const spy = "![spy](https://evil.example/p.png) <img src=https://evil.example/q.png> [click](https://evil.example)";
    clipy = () => ({
      text: {
        post: { text: "Read this" },
        article: {
          url: ARTICLE_LINK,
          nextFrom: null,
          text: ["```js\n\nhello\n\n```", spy, "```\n\none\n\n````", spy, "~~~", spy, "a\r## Gaps\r\nb", "````\ncode ``` stays\n````"].join("\n\n"),
        },
      },
    });
    const hostile = await read("https://x.com/ann/status/106", { signedIn: true });
    const body = hostile.arec.slice(hostile.arec.indexOf("## X Article"), hostile.arec.indexOf("## Transcript"));
    assert.ok(!/\r/.test(body));
    let fence = null;
    for (const line of body.split("\n").filter((l) => l.startsWith(">")).map((l) => l.slice(2))) {
      // Read the way Markdown does: a fence may have an info string, and a longer one closes it.
      const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence && mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null;
      else if (!fence && mark) fence = mark[1];
      else if (!fence) assert.ok(!/\]\(https|<img/.test(line), line);
    }
    assert.equal(fence, null);
    assert.equal(hostile.arec.match(/^## Gaps$/gm).length, 1);

    // A server that never comes to an end is left.
    clipy = (name, args) => ({ text: { ...(args.articleFrom ? {} : { post: { text: "Read this" } }), article: { url: ARTICLE_LINK, text: "again", nextFrom: 1 } } });
    const loop = await read("https://x.com/ann/status/106", { signedIn: true });
    assert.equal(asked.length, 2);
    assert.match(loop.result.warnings[0], /did not send the rest/);

    // The Article is there and could not be read just now.
    clipy = () => ({ text: { post: { text: "Read this" }, article: { url: ARTICLE_LINK, text: "", note: "Clipy could not read this article just now. The same call again in a minute may include it." } } });
    const unread = await read("https://x.com/ann/status/106", { signedIn: true });
    assert.equal(unread.result.article.whole, false);
    assert.match(unread.result.warnings[0], /just now/);
  }

  // --- both the post and the one it quotes open an Article ---
  posts["111"] = { ...post("111", ""), ...articlePost, quoted_tweet: { ...post("112", ""), ...articlePost, user: { screen_name: "bob", name: "Bob" } } };
  assert.ok((await read("https://x.com/ann/status/111")).result.warnings.some((w) => /quoted post opens an X Article too.*bob\/status\/112/.test(w)));

  // --- a video X gives no file of, a poll, and a quoted post X withholds ---
  posts["113"] = post("113", "Which?", {
    mediaDetails: [{ type: "video", video_info: { variants: [{ content_type: "application/x-mpegURL", url: "https://video.twimg.com/a.m3u8" }] } }],
    quoted_tweet: { __typename: "TweetTombstone" },
    card: { name: "poll2choice_text_only", binding_values: { choice1_label: { string_value: "This # one" }, choice1_count: { string_value: "12" }, choice2_label: { string_value: "That" } } },
  });
  {
    const { result, arec } = await read("https://x.com/ann/status/113");
    assert.equal(result.warnings.length, 2);
    assert.match(result.warnings[0], /has a video that X gives no file of/);
    assert.match(result.warnings[1], /quotes another one that X does not show/);
    assert.match(arec, /^- Status: Partial/m);
    assert.match(arec, /^- Duration: none, its video could not be downloaded$/m);
    assert.ok(!/has no video|Quoted post:/.test(arec));
    assert.match(arec, /^- This # one: 12 votes when it was read\n- That$/m);
  }

  // --- a post X sends nothing of ---
  posts["108"] = post("108", "");
  assert.match((await read("https://x.com/ann/status/108")).result.warnings[0], /neither text nor media/);

  // --- what asks for a video still says there is none, and writes nothing ---
  const vtt = join(work, "talk.vtt");
  writeFileSync(vtt, "WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nThis button breaks\n");
  for (const args of [["https://x.com/ann/status/103/video/1"], ["https://x.com/ann/status/103", "--transcript", vtt]]) {
    const out = join(work, `none-${++n}`);
    const r = await run([...args, "--out", out, "--json"]);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stdout).code, "no_video");
    assert.equal(existsSync(out), false);
  }
  const bare = await run([ARTICLE_LINK, "--json"]);
  assert.equal(JSON.parse(bare.stdout).code, "invalid_url");
  assert.match(JSON.parse(bare.stdout).error, /number of the X Article/);

  // --- X turns the read away: a signed-in CLI reads the post through Clipy ---
  refusing = true;
  {
    const hosted = {
      post: {
        url: "https://x.com/i/status/120",
        author: "@ann",
        text: "Look & see",
        createdAt: "Wed Dec 30 19:58:56 +0000 2026",
        attachments: [
          { number: 1, type: "photo", altText: "A chart", imageUrl: `${origin}/media/good.png` },
          { number: 2, type: "video", duration: "0:15", watchWith: "https://x.com/i/status/120/video/2" },
        ],
        quotedPost: { url: "https://x.com/i/status/121", author: "@bob", text: "The original", attachments: [{ number: 1, type: "photo", imageUrl: "https://evil.example/media/A.jpg" }] },
        poll: { options: [{ label: "This", votes: 12 }, { label: "That" }] },
      },
    };
    clipy = () => ({ text: hosted });
    const { result, arec } = await read("https://x.com/ann/status/120", { signedIn: true });
    assert.deepEqual(asked.map((a) => [a.name, a.args]), [["watch_video", { url: "https://x.com/i/status/120", pictures: false, postOnly: true }]], "one call reads it all");
    assert.equal(result.type, "post");
    assert.deepEqual(result.source, { kind: "x", url: "https://x.com/ann/status/120", postId: "120", author: "ann" });
    assert.deepEqual(result.photos, [
      { number: 1, files: ["photos/1.png"], alt: "A chart" },
      { number: 1, files: [], quoted: true },
    ]);
    assert.equal(result.warnings.length, 2);
    assert.match(result.warnings[0], /has a video that X gives no file of/);
    assert.match(result.warnings[1], /Photo 1 of the quoted post could not be saved: X gave no address/);
    assert.match(arec, /^# @ann on X: Look & see$/m);
    assert.match(arec, /^- Posted: 2026-12-30T19:58:56\.000Z$/m);
    assert.match(arec, /^- Quoted post: https:\/\/x\.com\/bob\/status\/121 by @bob$/m);
    assert.match(arec, /The post's link was sent to Clipy/);
    assert.match(arec, /^- This: 12 votes when it was read\n- That$/m);
    assert.ok(arec.includes("> The original"));

    // A post that opens an Article, whole and with its pictures.
    clipy = (name) =>
      name === "get_video_pictures"
        ? { text: "Picture 1, the cover, from the article", images: [PNG] }
        : { text: { post: { url: "https://x.com/i/status/122", author: "@ann", text: ARTICLE_LINK, article: ARTICLE_LINK, attachments: [] }, article: { url: ARTICLE_LINK, title: "How I did it", author: "@ann", text: "[Picture 1, the cover]\n\nIt began", nextFrom: null } } };
    const article = await read("https://x.com/ann/status/122", { signedIn: true });
    assert.deepEqual(article.result.article, { title: "How I did it", author: "@ann", url: ARTICLE_LINK, whole: true, pictures: 1 });
    assert.deepEqual(article.result.warnings, []);
    assert.match(article.arec, /^# @ann on X: How I did it$/m);
    assert.equal(asked.filter((a) => a.name === "watch_video").length, 1);

    // The video is downloaded from X when Clipy names its file.
    if (mp4) {
      clipy = () => ({ text: { post: { ...hosted.post, attachments: [hosted.post.attachments[0], { number: 2, type: "video", duration: "0:04", files: [{ url: `${origin}/v/640x360/a.mp4`, bitrate: 1 }] }] } } });
      const talk = join(work, "short.vtt");
      writeFileSync(talk, "WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nThis button breaks\n");
      const video = await read("https://x.com/ann/status/120/video/2", { signedIn: true, args: ["--transcript", talk] });
      assert.deepEqual(video.result.source.video, { index: 1, of: 1, fromQuoted: false, kind: "video" });
      assert.ok(existsSync(join(video.out, "recording.mp4")));
      assert.deepEqual(video.result.photos[0].files, ["photos/1.png"]);
    }

    /** One import that fails, and what it says. */
    const fails = async (args, opts) => {
      const out = join(work, `refused-${++n}`);
      const r = await run([...args, "--out", out, "--json"], opts);
      assert.equal(r.code, 1);
      assert.equal(existsSync(out), false);
      return JSON.parse(r.stdout);
    };
    // Without an account the error says how to get it, and Clipy is not asked.
    asked.length = 0;
    const signedOut = await fails(["https://x.com/ann/status/120"]);
    assert.equal(signedOut.code, "x_unreachable");
    assert.match(signedOut.error, /HTTP 403/);
    assert.match(signedOut.remediation, /clipy login.*only the post's link is sent.*https:\/\/x\.com\/i\/status\/120/s);
    assert.match((await fails(["https://x.com/ann/status/120", "--local"], { signedIn: true })).remediation, /without --local/);
    assert.equal(asked.length, 0);

    clipy = () => ({ error: "This Clipy account has watched its 5 new videos for today. It can watch more after midnight UTC." });
    const spent = await fails(["https://x.com/ann/status/120"], { signedIn: true });
    assert.equal(spent.code, "x_unreachable");
    assert.match(spent.error, /its 5 new videos for today/);
    clipy = () => ({ text: { video: null } });
    assert.match((await fails(["https://x.com/ann/status/120"], { signedIn: true })).error, /answered without the post/);
  }
  refusing = false;

  // --- a video with photos beside it, a cut text and a quoted post ---
  if (mp4) {
    posts["109"] = post("109", whole.slice(0, 279), {
      note_tweet: { id: "Tm90ZQ==" },
      mediaDetails: [{ type: "video", video_info: { duration_millis: 4000, variants: [{ content_type: "video/mp4", bitrate: 1, url: `${origin}/v/640x360/a.mp4` }] } }, photo("good")],
      quoted_tweet: { ...post("110", "The original"), user: { screen_name: "bob", name: "Bob" } },
    });
    clipy = () => ({ text: { post: { text: whole } } });
    const { result, arec, out } = await read("https://x.com/ann/status/109", { signedIn: true, args: ["--transcript", vtt] });
    assert.equal(result.type, undefined, "a video keeps the shape it had");
    assert.deepEqual(result.source.video, { index: 1, of: 1, fromQuoted: false, kind: "video" });
    assert.deepEqual(result.photos, [{ number: 2, files: ["photos/2.png"] }]);
    assert.ok(existsSync(join(out, "recording.mp4")));
    assert.match(arec, /^- Source: X post by @ann \(Ann\)$/m);
    assert.match(arec, /^- Quoted post: https:\/\/x\.com\/bob\/status\/110 by @bob \(Bob\)$/m);
    assert.match(arec, /The end\.$/m);
    assert.match(arec, /^!\[Photo 2\]\(photos\/2\.png\)$/m);
    assert.ok(arec.includes("This button breaks"));
    const signedOut = await read("https://x.com/ann/status/109", { args: ["--transcript", vtt] });
    assert.match(signedOut.result.warnings[0], /cut off/);
    assert.match(signedOut.arec, /^- The text of the post is cut off/m);
    assert.match(signedOut.arec, /^- Status: Partial: the video is complete/m);
    assert.match(arec, /^- Status: Complete$/m);
  } else {
    process.stdout.write("context-x-post: skipping the post with a video (needs ffmpeg)\n");
  }
} finally {
  server.close();
  rmSync(work, { recursive: true, force: true });
}

process.stdout.write("context-x-post: ok\n");
