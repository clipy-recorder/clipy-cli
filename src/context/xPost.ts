/**
 * An X (Twitter) post, read without an account.
 *
 * X's embed widget reads a post from a public endpoint,
 * `cdn.syndication.twimg.com/tweet-result`, the same one every embedded post
 * on the web uses. It returns the post text, the author, the photos on
 * `pbs.twimg.com` and the video's MP4 renditions on `video.twimg.com`, which
 * download over plain HTTPS with no cookie, no token and no login. So, like
 * the Loom path, nothing here shells out: no yt-dlp, no browser, no key.
 *
 * Two things it does not return whole: a long post is cut after about 280
 * characters, and an X Article is only its title and first lines. Both are
 * marked here (`textCut`, `article`), and `xWhole.ts` gets the rest.
 *
 * Downloaded media is someone else's content. It goes to a temp directory, is
 * bounded in size and time, and the caller deletes it once the local take has
 * its own copy.
 */
import { createWriteStream, statSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ImportError } from "./errors.js";

/** Where the embed endpoint lives. A test points this at a local server. */
export const DEFAULT_SYNDICATION_ORIGIN = "https://cdn.syndication.twimg.com";
/** The only host a real post's video is downloaded from. */
const MEDIA_HOST = "video.twimg.com";
/** The only host a real post's photos are downloaded from. */
const PHOTO_HOST = "pbs.twimg.com";
const MAX_X_PHOTO_BYTES = 40_000_000;
const PHOTO_TIMEOUT_MS = 60_000;
/** Past this the file is not "a post's video" any more. */
export const MAX_X_VIDEO_BYTES = 1_500_000_000;
const DOWNLOAD_TIMEOUT_MS = 20 * 60 * 1000;
const META_TIMEOUT_MS = 30_000;
/** Short side of the rendition we prefer: enough for frames, small to fetch. */
const PREFERRED_MAX_SHORT_SIDE = 720;

const X_HOSTS = new Set(["x.com", "twitter.com"]);
/** Link "fixers" people paste to get a rich preview; the path is X's own. */
const X_MIRROR_HOSTS = new Set(["fxtwitter.com", "vxtwitter.com", "fixupx.com", "fixvx.com", "girlcockx.com"]);
const SHORT_LINK_HOST = "t.co";

function bareHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, "").replace(/^(www|mobile|m|d)\./, "");
}

/** x.com, twitter.com and their www/mobile forms, plus the link fixers and t.co. */
export function isXHost(host: string): boolean {
  const h = bareHost(host);
  return X_HOSTS.has(h) || X_MIRROR_HOSTS.has(h) || h === SHORT_LINK_HOST;
}

export function isXShortLink(host: string): boolean {
  return bareHost(host) === SHORT_LINK_HOST;
}

/** `x.com/user/status/1` as people paste it from an address bar: no scheme. */
const SCHEMELESS_X = /^(?:(?:www|mobile|m)\.)?(?:x\.com|twitter\.com|t\.co)\//i;

function toUrl(raw: string): URL | null {
  // Shell-escaped input (`status\?s\=20`) still has to parse.
  let unescaped = raw.trim().replace(/\\/g, "");
  if (SCHEMELESS_X.test(unescaped)) unescaped = `https://${unescaped}`;
  try {
    const url = new URL(unescaped);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** The input as an absolute URL string (adds https:// to a pasted scheme-less X link). */
export function normalizeXInput(raw: string): string {
  return toUrl(raw)?.toString() ?? raw.trim();
}

/** True for anything this module should handle, including links it will refuse. */
export function isXUrl(raw: string): boolean {
  const url = toUrl(raw);
  return url !== null && isXHost(url.hostname);
}

export interface XStatusRef {
  postId: string;
  /** 1-based, from a `/video/<n>` link; null means "the first one". */
  videoIndex: number | null;
}

/**
 * The post id from any status URL shape X has used:
 * `/<user>/status/<id>`, `/i/status/<id>`, `/i/web/status/<id>`,
 * `/<user>/statuses/<id>`, `/statuses/<id>`, with an optional
 * `/video/<n>` or `/photo/<n>` and any query string. An X Article opened from
 * its post is `/<user>/article/<the post's id>`, so it names the post too;
 * `/i/article/<n>` holds the article's own number, which leads to no post.
 */
export function parseXStatus(raw: string): XStatusRef | null {
  const url = toUrl(raw);
  if (!url || !isXHost(url.hostname) || isXShortLink(url.hostname)) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const m =
    /^\/(?:[A-Za-z0-9_]{1,50}|i|i\/web)\/status(?:es)?\/(\d{1,20})(?:\/(video|photo)\/(\d{1,2}))?(?:\/.*)?$/.exec(path) ??
    /^\/statuses\/(\d{1,20})(?:\/(video|photo)\/(\d{1,2}))?(?:\/.*)?$/.exec(path) ??
    /^\/(?!i\/)[A-Za-z0-9_]{1,50}\/article\/(\d{1,20})(?:\/.*)?$/.exec(path);
  if (!m) return null;
  const index = m[2] === "video" && m[3] ? Number(m[3]) : null;
  return { postId: m[1], videoIndex: index && index > 0 ? index : null };
}

/** Why a non-status X URL cannot be read, phrased for the error line. */
export function describeUnsupportedXUrl(raw: string): string {
  const url = toUrl(raw);
  const path = url?.pathname ?? "";
  if (/^\/i\/spaces\//.test(path)) return "X Spaces are live audio rooms, not a post";
  if (/^\/i\/broadcasts\//.test(path)) return "X live broadcasts are not supported";
  if (/\/article\//.test(path)) {
    return "it has the number of the X Article, not of the post that published it. Use the link of that post: it ends in /status/ and a number";
  }
  if (/^\/(search|hashtag|explore|home|notifications|messages|i\/lists|i\/communities)\b/.test(path)) {
    return "that is a feed or search page, not a single post";
  }
  return "it is not a link to a single post";
}

export function canonicalXUrl(postId: string, screenName?: string): string {
  return screenName ? `https://x.com/${screenName}/status/${postId}` : `https://x.com/i/status/${postId}`;
}

/**
 * The token the embed widget sends with every lookup. The endpoint accepts
 * almost anything today, but sending the real one keeps a stricter check from
 * breaking imports.
 */
export function syndicationToken(postId: string): string {
  return ((Number(postId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

export interface XVideoVariant {
  url: string;
  bitrate: number;
  width: number | null;
  height: number | null;
}

export interface XVideo {
  kind: "video" | "gif";
  durationMs: number;
  variants: XVideoVariant[];
}

export interface XPhoto {
  /** 1-based, among all the post's media: the number in X's own /photo/<n>. */
  number: number;
  /** The photo as it was posted. Absent when X gave no address on its photo host. */
  url?: string;
  /** The author's description of the picture. */
  alt?: string;
}

/** What X's embed shows of the Article a post opens. Its body is not there. */
export interface XArticlePreview {
  url?: string;
  title?: string;
  preview?: string;
  coverUrl?: string;
}

export interface XPostCore {
  postId: string;
  /** Every media item in post order. X numbers /photo/<n> and /video/<n> by this position. */
  media: Array<"photo" | XVideo>;
  screenName: string;
  authorName: string;
  text: string;
  createdAt: string | null;
  videos: XVideo[];
  photoCount: number;
  photos: XPhoto[];
  /** X said the post goes on and did not send the rest. */
  textCut: boolean;
  /** The text is about as long as X sends, so it may go on. */
  textMaybeCut: boolean;
  article: XArticlePreview | null;
  poll: XPollOption[] | null;
  /** Videos that X lists without a file that can be downloaded. */
  videosWithoutFile: number;
}

export interface XPollOption {
  label: string;
  votes?: number;
}

export interface XPost extends XPostCore {
  quoted: XPostCore | null;
  /** It quotes a post that X does not show: deleted, protected or age-restricted. */
  quotedWithheld: boolean;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function parseVariants(raw: unknown): XVideoVariant[] {
  if (!Array.isArray(raw)) return [];
  const out: XVideoVariant[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const v = item as Record<string, unknown>;
    const url = str(v.url);
    const type = str(v.content_type) || str(v.type);
    if (!url || type !== "video/mp4") continue;
    const size = /\/(\d{2,5})x(\d{2,5})\//.exec(url);
    out.push({
      url,
      bitrate: Number(v.bitrate) || 0,
      width: size ? Number(size[1]) : null,
      height: size ? Number(size[2]) : null,
    });
  }
  return out;
}

/** X writes these three in its texts as HTML does. */
const plain = (text: string): string =>
  text.replace(/&(amp|lt|gt);/g, (_, name: string) => (({ amp: "&", lt: "<", gt: ">" }) as Record<string, string>)[name] ?? "");

/** `/i/article/<the article's own number>`, or `/<name>/article/<the post's number>`. */
const ARTICLE_LINK = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,50}\/article\/\d{1,20}/;

/** Where the post's t.co links lead, as X itself lists them. */
function linksIn(t: Record<string, unknown>): Array<{ short: string; full: string }> {
  const entities = (t.entities && typeof t.entities === "object" ? t.entities : {}) as Record<string, unknown>;
  if (!Array.isArray(entities.urls)) return [];
  return entities.urls.flatMap((raw) => {
    const link = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const short = str(link.url);
    const full = str(link.expanded_url);
    return /^https:\/\/t\.co\/\w+$/.test(short) && /^https?:\/\/\S+$/.test(full) ? [{ short, full }] : [];
  });
}

/**
 * X counts a Chinese, Japanese or Korean character and an emoji as two, and
 * the embed stops a long post at 280.
 */
function weight(text: string): number {
  let n = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    // Curly quotes and dashes count as one, like letters.
    n += code <= 0x10ff || (code >= 0x2000 && code <= 0x2037) ? 1 : 2;
  }
  return n;
}
const NEARLY_CUT = 270;

/** The post text a reader saw: a long post's full text, minus the trailing media link. */
function postText(t: Record<string, unknown>): { text: string; cut: boolean; maybeCut: boolean } {
  const links = linksIn(t);
  const readable = (raw: string) => plain(links.reduce((text, link) => text.split(link.short).join(link.full), raw)).trim();
  const note = t.note_tweet && typeof t.note_tweet === "object" ? (t.note_tweet as Record<string, unknown>) : null;
  const whole = (note as { note_tweet_results?: { result?: { text?: unknown } } } | null)?.note_tweet_results?.result?.text;
  if (typeof whole === "string" && whole.trim()) return { text: readable(whole), cut: false, maybeCut: false };
  let text = str(t.text);
  const range = t.display_text_range;
  if (Array.isArray(range) && range.length === 2 && Number.isFinite(range[1])) {
    // Code points, not UTF-16 units: emoji count once.
    text = Array.from(text).slice(0, Number(range[1])).join("");
  }
  text = text.trim();
  return { text: readable(text), cut: note !== null, maybeCut: note === null && weight(text) >= NEARLY_CUT };
}

/** The address of a photo as it was posted, on X's own photo host, or nothing. Other hosts are never opened. */
export function xPhotoUrl(raw: unknown): string | undefined {
  const text = str(raw);
  if (!text) return undefined;
  if (isTestOrigin(text)) return text;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.hostname !== PHOTO_HOST || url.port) return undefined;
    // Without a size X sends a middling one, too small to read a screenshot.
    const file = /^\/media\/([\w-]+)(?:\.(jpg|jpeg|png|webp))?(?::\w+)?$/.exec(url.pathname);
    if (!file) return url.href;
    const format = file[2] ?? url.searchParams.get("format") ?? "";
    return `https://${PHOTO_HOST}/media/${file[1]}?format=${/^(png|webp)$/.test(format) ? format : "jpg"}&name=orig`;
  } catch {
    return undefined;
  }
}

function parseArticle(t: Record<string, unknown>): XArticlePreview | null {
  const url = linksIn(t).map((l) => ARTICLE_LINK.exec(l.full)?.[0]).find(Boolean);
  const raw = t.article && typeof t.article === "object" ? (t.article as Record<string, unknown>) : null;
  if (!url && !raw) return null;
  const id = str(raw?.rest_id);
  const cover = (raw?.cover_media as { media_info?: { original_img_url?: unknown } } | undefined)?.media_info?.original_img_url;
  const title = plain(str(raw?.title)).trim();
  const preview = plain(str(raw?.preview_text)).trim();
  const coverUrl = xPhotoUrl(cover);
  const link = url ?? (/^\d{1,20}$/.test(id) ? `https://x.com/i/article/${id}` : undefined);
  return {
    ...(link ? { url: link } : {}),
    ...(title ? { title } : {}),
    ...(preview ? { preview } : {}),
    ...(coverUrl ? { coverUrl } : {}),
  };
}

/** The choices of a poll, null without one, and empty when X names a poll and not its choices. */
function parsePoll(t: Record<string, unknown>): XPollOption[] | null {
  const card = (t.card && typeof t.card === "object" ? t.card : {}) as Record<string, unknown>;
  if (!/^(?:\d+:)?poll\d/.test(str(card.name))) return null;
  const values = (card.binding_values && typeof card.binding_values === "object" ? card.binding_values : {}) as Record<string, unknown>;
  const value = (key: string) => str((values[key] as { string_value?: unknown } | undefined)?.string_value);
  const out: XPollOption[] = [];
  for (let n = 1; n <= 4; n++) {
    const label = plain(value(`choice${n}_label`)).trim();
    const votes = value(`choice${n}_count`);
    if (label) out.push({ label, ...(/^\d+$/.test(votes) ? { votes: Number(votes) } : {}) });
  }
  return out;
}

function parseCore(t: Record<string, unknown>, fallbackId: string): XPostCore {
  const user = (t.user && typeof t.user === "object" ? t.user : {}) as Record<string, unknown>;
  const videos: XVideo[] = [];
  const ordered: Array<"photo" | XVideo> = [];
  const photos: XPhoto[] = [];
  let videosWithoutFile = 0;
  const media = Array.isArray(t.mediaDetails) ? t.mediaDetails : [];
  for (const item of media) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const type = str(m.type);
    if (type === "photo") {
      ordered.push("photo");
      const url = [m.media_url_https, m.media_url].map(xPhotoUrl).find(Boolean);
      const alt = plain(str(m.ext_alt_text) || str(m.alt_text)).trim();
      photos.push({ number: ordered.length, ...(url ? { url } : {}), ...(alt ? { alt } : {}) });
      continue;
    }
    if (type !== "video" && type !== "animated_gif") continue;
    const info = (m.video_info && typeof m.video_info === "object" ? m.video_info : {}) as Record<string, unknown>;
    const variants = parseVariants(info.variants);
    if (variants.length === 0) {
      videosWithoutFile++;
      continue;
    }
    const video: XVideo = {
      kind: type === "animated_gif" ? "gif" : "video",
      durationMs: Number(info.duration_millis) || 0,
      variants,
    };
    videos.push(video);
    ordered.push(video);
  }
  const { text, cut, maybeCut } = postText(t);
  return {
    postId: str(t.id_str) || fallbackId,
    media: ordered,
    screenName: str(user.screen_name),
    authorName: str(user.name),
    text,
    createdAt: str(t.created_at) || null,
    videos,
    photoCount: photos.length,
    photos,
    textCut: cut,
    textMaybeCut: maybeCut,
    article: parseArticle(t),
    poll: parsePoll(t),
    videosWithoutFile,
  };
}

/** Pure: the endpoint's JSON to an XPost, or the reason it cannot be read. */
export function parseSyndication(body: unknown, postId: string): XPost {
  if (!body || typeof body !== "object" || Object.keys(body).length === 0) {
    throw new ImportError(
      "source_private",
      `X did not share post ${postId}. It may be from a protected account, deleted, or age-restricted.`,
      "Open the link in a private browser window to check it is public. Clipy does not sign in to X.",
    );
  }
  const t = body as Record<string, unknown>;
  if (t.__typename === "TweetTombstone") {
    const reason = str((t.tombstone as { text?: { text?: unknown } } | undefined)?.text?.text);
    throw new ImportError(
      "source_private",
      `X will not show post ${postId} without signing in${reason ? `: ${reason}` : ""}.`,
      "Only public posts can be read. Clipy does not sign in to X.",
    );
  }
  const quotedRaw = t.quoted_tweet && typeof t.quoted_tweet === "object" ? (t.quoted_tweet as Record<string, unknown>) : null;
  const withheld = quotedRaw !== null && (quotedRaw.__typename === "TweetTombstone" || !str(quotedRaw.id_str));
  return { ...parseCore(t, postId), quoted: quotedRaw && !withheld ? parseCore(quotedRaw, "") : null, quotedWithheld: withheld };
}

/**
 * The rendition to download: the largest MP4 whose short side is at most 720,
 * else the smallest one there is. Never the HLS playlist.
 */
export function pickVariant(variants: XVideoVariant[]): XVideoVariant {
  const shortSide = (v: XVideoVariant) => (v.width && v.height ? Math.min(v.width, v.height) : null);
  const fitting = variants.filter((v) => {
    const s = shortSide(v);
    return s !== null && s <= PREFERRED_MAX_SHORT_SIDE;
  });
  const bySize = (a: XVideoVariant, b: XVideoVariant) => (shortSide(a) ?? 0) - (shortSide(b) ?? 0) || a.bitrate - b.bitrate;
  if (fitting.length > 0) return [...fitting].sort(bySize).pop()!;
  return [...variants].sort((a, b) => a.bitrate - b.bitrate || bySize(a, b))[0];
}

export interface XVideoChoice {
  video: XVideo;
  /** 1-based position in the post it came from. */
  index: number;
  /** How many videos that post has. */
  of: number;
  /** The video is the quoted post's, because the post itself has none. */
  fromQuoted: boolean;
}

/** Whether the post, or the one it quotes, has a video. */
export function hasVideo(post: XPost): boolean {
  return post.videos.length > 0 || (post.quoted?.videos.length ?? 0) > 0;
}

/** The video a link points at, or why there is none. */
export function chooseVideo(post: XPost, ref: XStatusRef): XVideoChoice {
  const own = post.videos;
  const source = own.length > 0 ? own : post.quoted?.videos ?? [];
  const fromQuoted = own.length === 0 && source.length > 0;
  if (source.length === 0 && post.videosWithoutFile > 0) {
    throw new ImportError(
      "no_video",
      `X post ${post.postId} has a video, and there is no file of it to download.`,
      "Pass the post's own link, without /video/ and without --transcript, to read its text and photos. Open the post in a browser to see the video.",
    );
  }
  if (source.length === 0) {
    const what = post.photoCount > 0 ? `${post.photoCount} photo${post.photoCount === 1 ? "" : "s"} and no video` : "no video";
    throw new ImportError(
      "no_video",
      `X post ${post.postId} has ${what}, so there is nothing to watch.`,
      "Pass the post's own link, without /video/ and without --transcript, to read its text and photos.",
    );
  }
  if (ref.videoIndex === null || fromQuoted) {
    return { video: source[0], index: 1, of: source.length, fromQuoted };
  }
  // X numbers /video/<n> by the item's position among ALL the post's media
  // (a photo then a video is /video/2), so look there first; a link counted
  // over videos alone still works when that position is not a video.
  const n = ref.videoIndex;
  const atPosition = post.media[n - 1];
  const video = atPosition && atPosition !== "photo" ? atPosition : source[n - 1];
  if (!video) {
    throw new ImportError(
      "invalid_url",
      `the link asks for video ${n}, but post ${post.postId} has ${source.length === 1 ? "one video" : `${source.length} videos`}${
        post.photoCount ? ` and ${post.photoCount} photo${post.photoCount === 1 ? "" : "s"}` : ""
      }.`,
      "Use the post link without /video/ for its first video.",
    );
  }
  return { video, index: source.indexOf(video) + 1, of: source.length, fromQuoted };
}

function syndicationOrigin(): string {
  return (process.env.CLIPY_X_SYNDICATION_ORIGIN ?? DEFAULT_SYNDICATION_ORIGIN).replace(/\/+$/, "");
}

const USER_AGENT = "Mozilla/5.0 (compatible; clipy-cli; +https://clipy.online)";

async function timedFetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function unreachable(detail: string): ImportError {
  return new ImportError(
    "x_unreachable",
    `X's public embed service did not answer usefully: ${detail}`,
    "This is usually transient. Re-run the same command in a minute. If it persists, check your network or proxy: Clipy reaches cdn.syndication.twimg.com and video.twimg.com directly.",
  );
}

/** Reads one post from the public embed endpoint. X turns many of these away (HTTP 403) since December 2026; see readXPost in xGather.ts. */
export async function fetchXPost(postId: string): Promise<XPost> {
  const url = `${syndicationOrigin()}/tweet-result?id=${postId}&token=${syndicationToken(postId)}&lang=en`;
  let res: Response;
  try {
    res = await timedFetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } }, META_TIMEOUT_MS);
  } catch (e) {
    throw unreachable((e as Error).message);
  }
  if (res.status === 404) {
    throw new ImportError(
      "invalid_url",
      `X has no public post ${postId}. It may have been deleted, or the link is mistyped.`,
      "Open the link in a browser to check it plays, then re-run with the URL it lands on.",
    );
  }
  if (!res.ok) throw unreachable(`HTTP ${res.status}`);
  const text = await res.text();
  if (!text.trim()) return parseSyndication({}, postId);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw unreachable("the answer was not JSON");
  }
  return parseSyndication(body, postId);
}

/** The local server standing in for X in a test. */
function isTestOrigin(raw: string): boolean {
  if (!process.env.CLIPY_X_SYNDICATION_ORIGIN) return false;
  try {
    return new URL(raw).origin === new URL(process.env.CLIPY_X_SYNDICATION_ORIGIN).origin;
  } catch {
    return false;
  }
}

function isOnHost(raw: string, host: string): boolean {
  if (isTestOrigin(raw)) return true;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === host;
  } catch {
    return false;
  }
}

/** Only X's own video host, or the test server standing in for X. */
export function isAllowedMediaUrl(raw: string): boolean {
  return isOnHost(raw, MEDIA_HOST);
}

const PICTURE_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** One photo and its file ending. Throws a plain Error: a missing photo is a warning, never a failed import. */
export async function downloadXPhoto(url: string): Promise<{ data: Buffer; ext: string }> {
  if (!isOnHost(url, PHOTO_HOST)) throw new Error("it is not on X's photo host");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PHOTO_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "image/*" }, signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    // fetch follows redirects: the host it ended on must pass the same rule.
    const ext = PICTURE_TYPES[(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()];
    if ((res.url && !isOnHost(res.url, PHOTO_HOST)) || !ext) {
      await res.body.cancel().catch(() => {});
      throw new Error(ext ? "X redirected it to another host" : "X did not answer with a picture");
    }
    const chunks: Uint8Array[] = [];
    let seen = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      seen += chunk.length;
      if (seen > MAX_X_PHOTO_BYTES) throw new Error(`it is over ${MAX_X_PHOTO_BYTES / 1e6} MB`);
      chunks.push(chunk);
    }
    if (seen === 0) throw new Error("the download was empty");
    return { data: Buffer.concat(chunks), ext };
  } finally {
    clearTimeout(timer);
  }
}

/** Downloads one rendition into `dest`, bounded in bytes and time. */
export async function downloadXVideo(variant: XVideoVariant, dest: string): Promise<{ bytes: number }> {
  if (!isAllowedMediaUrl(variant.url)) {
    throw unreachable(`the video is on an unexpected host (${(() => {
      try {
        return new URL(variant.url).hostname;
      } catch {
        return "unparseable URL";
      }
    })()}), so it was not downloaded`);
  }
  let res: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    try {
      res = await fetch(variant.url, { headers: { "User-Agent": USER_AGENT }, signal: controller.signal });
    } catch (e) {
      throw unreachable(`downloading the video failed: ${(e as Error).message}`);
    }
    if (!res.ok || !res.body) throw unreachable(`downloading the video failed: HTTP ${res.status}`);
    // fetch follows redirects: the host it ended on must pass the same rule.
    if (res.url && !isAllowedMediaUrl(res.url)) {
      await res.body.cancel().catch(() => {});
      throw unreachable("the video download was redirected off X's video host, so it was stopped");
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_X_VIDEO_BYTES) {
      throw new ImportError(
        "source_unreadable",
        `the video is ${Math.round(declared / 1e6)} MB, over Clipy's ${MAX_X_VIDEO_BYTES / 1e9} GB limit for a post's video.`,
        "Download it yourself and import the file: clipy context import ./<file> --local",
      );
    }
    let seen = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, done) {
        seen += chunk.length;
        if (seen > MAX_X_VIDEO_BYTES) done(new Error(`the video passed the ${MAX_X_VIDEO_BYTES / 1e9} GB limit`));
        else done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), cap, createWriteStream(dest));
    } catch (e) {
      throw unreachable(`downloading the video failed: ${(e as Error).message}`);
    }
  } finally {
    clearTimeout(timer);
  }
  const bytes = statSync(dest).size;
  if (bytes === 0) throw unreachable("the video download was empty");
  return { bytes };
}

/**
 * Follows a t.co short link to the post it names. Only an X status URL is
 * accepted at the end: t.co can point anywhere, and this command does not
 * fetch arbitrary pages.
 */
export async function resolveXShortLink(raw: string): Promise<string> {
  let current = raw.trim().replace(/\\/g, "");
  for (let hop = 0; hop < 3; hop++) {
    const url = toUrl(current);
    if (!url) break;
    if (!isXShortLink(url.hostname)) break;
    let res: Response;
    try {
      res = await timedFetch(current, { method: "GET", redirect: "manual", headers: { "User-Agent": "curl/8" } }, META_TIMEOUT_MS);
    } catch (e) {
      throw unreachable(`could not follow the t.co link: ${(e as Error).message}`);
    }
    const location = res.headers.get("location");
    if (!location || res.status < 300 || res.status >= 400) break;
    current = new URL(location, current).toString();
  }
  if (!parseXStatus(current)) {
    throw new ImportError(
      "invalid_url",
      `the short link ${raw} does not lead to an X post${current !== raw ? ` (it leads to ${current})` : ""}.`,
      "Pass the post's own link, e.g. https://x.com/<user>/status/<id>.",
    );
  }
  return current;
}
