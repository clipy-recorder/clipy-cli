/**
 * The rest of an X post, from Clipy's server.
 *
 * X's public embed service cuts a long post and holds only the title and first
 * lines of an X Article (see xPost.ts). Clipy's hosted MCP server reads both
 * whole, with the same `watch_video` tool a chat uses, so a signed-in CLI asks
 * it. Only the post's public link is sent. Without a key, or with --local,
 * nothing here runs and the import says what is missing.
 *
 * When X's service turns the read away altogether, the same answer stands in
 * for it (`readXPostFromClipy`): the words, the photos' addresses on X's photo
 * host and the videos' files on X's video host.
 */
import { canonicalXUrl, parseVariants, xPhotoUrl, type XPhoto, type XPost, type XPostCore, type XVideo } from "./xPost.js";

/** Signed-in access to Clipy's server. */
export interface ClipyServer {
  apiUrl: string;
  apiKey: string;
  version: string;
}

export interface WholeArticle {
  url?: string;
  title?: string;
  author?: string;
  publishedAt?: string;
  /** Markdown. A picture stands as `[Picture <n>]`, a line of its own. */
  text: string;
  /** Why some of it is not here, in words for a person. */
  missing?: string;
}

export interface WholeXPost {
  text?: string;
  quotedText?: string;
  article?: WholeArticle;
  /** The Article is there and Clipy could not read it. */
  articleUnavailable?: string;
}

/** The first answer can wait for X and for the Article, each up to 45 seconds on the server. */
const CALL_TIMEOUT_MS = 120_000;
/** Parts of about 60,000 characters each: far past any Article there is. */
const MAX_PARTS = 40;
const MAX_PICTURE_PARTS = 30;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

/** With one kind of line break. */
const lines = (v: unknown): string | undefined => str(v)?.replace(/\r\n?/g, "\n");

interface Content {
  text: string[];
  images: Array<{ data: Buffer; ext: string }>;
}

/** A key may make so many requests a minute, and an Article full of pictures can reach that. */
const MAX_WAITS = 2;
const MAX_WAIT_SECONDS = 60;

/** One tool call, which waits when the server says the key was too quick. Throws an Error whose message is a clause for a person: "<it> could not…: <message>". */
async function callTool(server: ClipyServer, name: string, args: Json, waited = 0): Promise<Content> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  let status: number;
  let retryAfter = 0;
  let body: Json;
  try {
    const res = await fetch(`${server.apiUrl.replace(/\/+$/, "")}/api/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${server.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": `clipy-cli/${server.version}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      // The key goes to the address it is for, and nowhere that answers with a redirect.
      redirect: "error",
      signal: controller.signal,
    });
    status = res.status;
    retryAfter = Number(res.headers.get("retry-after") ?? Number.NaN);
    body = obj(await res.json().catch(() => null));
  } catch (e) {
    throw new Error(controller.signal.aborted ? "Clipy's server took too long to answer" : `Clipy's server could not be reached (${(e as Error).message})`);
  } finally {
    clearTimeout(timer);
  }
  if (status === 401) throw new Error("Clipy did not accept the saved API key; run clipy login to sign in again");
  if (status === 403) throw new Error("the saved API key may not read recordings; run clipy login to get one that may");
  if (status === 429 && waited < MAX_WAITS) {
    const seconds = Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(retryAfter, MAX_WAIT_SECONDS) : 20;
    await new Promise((done) => setTimeout(done, seconds * 1000));
    return callTool(server, name, args, waited + 1);
  }
  if (status === 429) throw new Error("this Clipy account made too many requests; try again in a minute");
  if (status < 200 || status >= 300) throw new Error(`Clipy's server answered HTTP ${status}`);
  const error = str(obj(body.error).message);
  if (error) throw new Error(error.replace(/\.$/, ""));
  const result = obj(body.result);
  const content: Content = { text: [], images: [] };
  for (const raw of Array.isArray(result.content) ? result.content : []) {
    const item = obj(raw);
    if (item.type === "text" && typeof item.text === "string") content.text.push(item.text);
    if (item.type === "image" && typeof item.data === "string") {
      content.images.push({ data: Buffer.from(item.data, "base64"), ext: item.mimeType === "image/png" ? "png" : "jpg" });
    }
  }
  if (result.isError === true) throw new Error((content.text[0] ?? "Clipy's server gave no reason").replace(/\.$/, ""));
  return content;
}

async function watch(server: ClipyServer, url: string, articleFrom?: number): Promise<Json> {
  // postOnly: the video, if there is one, is read on this machine, so the
  // server neither fetches nor transcribes it.
  const args = { url, pictures: false, postOnly: true, ...(articleFrom ? { articleFrom } : {}) };
  const { text } = await callTool(server, "watch_video", args);
  try {
    return obj(JSON.parse(text[0] ?? ""));
  } catch {
    throw new Error("Clipy's server answered with something this version of the CLI cannot read");
  }
}

/** The post's whole text, the quoted post's, and the whole Article either of them opens. */
export async function readWholeXPost(server: ClipyServer, url: string): Promise<WholeXPost> {
  return wholeFrom(server, url, await watch(server, url));
}

/** "1:02" or "1:02:03" as Clipy writes a length. */
function durationMs(v: unknown): number {
  const text = str(v);
  return text && /^\d+(:\d{2}){1,2}$/.test(text) ? text.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) * 1000 : 0;
}

function coreFromClipy(part: Json, postId: string): XPostCore {
  const media: XPostCore["media"] = [];
  const videos: XVideo[] = [];
  const photos: XPhoto[] = [];
  let videosWithoutFile = 0;
  for (const raw of Array.isArray(part.attachments) ? part.attachments : []) {
    const item = obj(raw);
    const number = typeof item.number === "number" ? item.number : media.length + 1;
    if (item.type === "photo") {
      const url = xPhotoUrl(item.imageUrl);
      const alt = str(item.altText);
      photos.push({ number, ...(url ? { url } : {}), ...(alt ? { alt } : {}) });
      media.push("photo");
      continue;
    }
    if (item.type !== "video" && item.type !== "gif") continue;
    const files = (Array.isArray(item.files) ? item.files : []).map((file) => ({ ...obj(file), content_type: "video/mp4" }));
    const variants = parseVariants(files);
    if (variants.length === 0) {
      videosWithoutFile++;
      continue;
    }
    const video: XVideo = { kind: item.type, durationMs: durationMs(item.duration), variants };
    videos.push(video);
    media.push(video);
  }
  const created = new Date(str(part.createdAt) ?? Number.NaN);
  const article = str(part.article);
  return {
    postId,
    media,
    screenName: (str(part.author) ?? "").replace(/^@/, ""),
    authorName: "",
    text: lines(part.text) ?? "",
    createdAt: Number.isNaN(created.getTime()) ? null : created.toISOString(),
    videos,
    photoCount: photos.length,
    photos,
    textCut: part.textCut === true,
    textMaybeCut: false,
    article: article ? { url: article } : null,
    poll: null,
    videosWithoutFile,
  };
}

/** The whole post as Clipy's server reads it, in the shape X's embed service gives. Throws an Error with a clause for a person. */
export async function readXPostFromClipy(server: ClipyServer, postId: string): Promise<{ post: XPost; whole: WholeXPost }> {
  const url = canonicalXUrl(postId);
  const first = await watch(server, url);
  const found = obj(first.post);
  if (!Array.isArray(found.attachments)) throw new Error("Clipy's server answered without the post");
  const quoted = obj(found.quotedPost);
  const quotedId = /\/status\/(\d{1,20})/.exec(str(quoted.url) ?? "")?.[1] ?? "";
  const poll = obj(found.poll).options;
  const post: XPost = {
    ...coreFromClipy(found, postId),
    poll: Array.isArray(poll)
      ? poll.flatMap((raw) => {
          const { label, votes } = obj(raw);
          const name = str(label);
          return name ? [{ label: name, ...(typeof votes === "number" ? { votes } : {}) }] : [];
        })
      : null,
    quoted: Array.isArray(quoted.attachments) ? coreFromClipy(quoted, quotedId) : null,
    quotedWithheld: quoted.unavailable === true,
  };
  return { post, whole: await wholeFrom(server, url, first) };
}

async function wholeFrom(server: ClipyServer, url: string, first: Json): Promise<WholeXPost> {
  const post = obj(first.post);
  const quoted = obj(post.quotedPost);
  const out: WholeXPost = {};
  const own = post.textCut === true ? undefined : lines(post.text);
  const other = quoted.textCut === true ? undefined : lines(quoted.text);
  if (own) out.text = own;
  if (other) out.quotedText = other;
  const article = obj(first.article);
  const start = lines(article.text);
  if (!start) {
    const why = str(article.note);
    if (why) out.articleUnavailable = why;
    return out;
  }
  const parts = [start];
  let missing: string | undefined;
  let next = article.nextFrom;
  let at = 0;
  while (typeof next === "number") {
    // A part that does not go forward would ask for the same one for ever.
    if (next <= at || parts.length >= MAX_PARTS) {
      missing = "The Article goes on after this, and Clipy's server did not send the rest.";
      break;
    }
    at = next;
    try {
      const page = obj((await watch(server, url, at)).article);
      const text = lines(page.text);
      if (!text) throw new Error("Clipy's server sent an empty part");
      parts.push(text);
      next = page.nextFrom;
    } catch (e) {
      missing = `The Article goes on after this. The next part could not be read: ${(e as Error).message}.`;
      break;
    }
  }
  const [articleUrl, title, author, publishedAt] = [article.url, article.title, article.author, article.publishedAt].map(str);
  out.article = {
    ...(articleUrl ? { url: articleUrl } : {}),
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    text: parts.join("\n\n"),
    ...(missing ? { missing } : {}),
  };
  return out;
}

/** `[Picture 3, the cover]` on a line of its own. */
export const ARTICLE_PICTURE = /^\[Picture (\d{1,3})(, the cover|, a still of a video)?\]$/;

/** The numbers of the pictures that stand in an Article, in order. */
export function articlePictures(text: string): number[] {
  const found = text.split("\n").flatMap((line) => {
    const m = ARTICLE_PICTURE.exec(line.trim());
    return m ? [Number(m[1])] : [];
  });
  return [...new Set(found)];
}

/** One picture of the Article. A full page of small text comes in several parts, from top to bottom; `cut` when it goes on after them. */
export async function readArticlePicture(server: ClipyServer, url: string, number: number): Promise<{ parts: Array<{ data: Buffer; ext: string }>; cut: boolean }> {
  const out: Array<{ data: Buffer; ext: string }> = [];
  let part = 1;
  let cut = false;
  for (;;) {
    const { text, images } = await callTool(server, "get_video_pictures", { url, photo: number, ...(part > 1 ? { part } : {}) });
    out.push(...images);
    const next = Number(/with part (\d{1,3}) goes on/.exec(text[0] ?? "")?.[1]);
    if (!(next > part)) break;
    cut = images.length === 0 || out.length >= MAX_PICTURE_PARTS;
    if (cut) break;
    part = next;
  }
  if (out.length === 0) throw new Error("Clipy's server sent no picture");
  return { parts: out, cut };
}
