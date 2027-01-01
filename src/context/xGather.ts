/**
 * Everything an X post holds besides its video, ready for a document: the
 * whole text, the photos as files, and the Article it opens.
 *
 * Photos come from X's own photo host. A long post's full text and an
 * Article's body are not in X's public embed service, so for those two (and a
 * post that X sends nothing of) a signed-in CLI asks Clipy's server
 * (xWhole.ts). Whatever cannot
 * be had is a warning that says so; it never fails the import.
 */
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArecPostArticle, ArecPostPhoto } from "../local/arec.js";
import { ImportError, isImportError } from "./errors.js";
import { articlePictures, readArticlePicture, readWholeXPost, readXPostFromClipy, type ClipyServer, type WholeXPost } from "./xWhole.js";
import { canonicalXUrl, downloadXPhoto, fetchXPost, type XPost } from "./xPost.js";

export const PHOTOS_DIR = "photos";
/** An Article can hold hundreds. The rest stay named in its text. */
const MAX_ARTICLE_PICTURES = 40;
/** How Clipy's server marks a place in an Article that it could not read (MISSING in lib/server/watch/xArticle.ts). */
const HOLE = "[Something in the article did not come through";

export interface GatheredPost {
  text: string;
  quotedText: string;
  photos: ArecPostPhoto[];
  article?: ArecPostArticle;
  /** The post's link was sent to Clipy's server. */
  askedClipy: boolean;
  /** What is missing and what to do about it, a sentence or two each. */
  warnings: string[];
  /** Worth knowing, without anything known to be missing. */
  notes: string[];
}

interface ReadOptions {
  /** Null when this machine is not signed in to Clipy. */
  server: ClipyServer | null;
  /** --local: nothing may be asked of Clipy. */
  localOnly: boolean;
}

export interface GatherOptions extends ReadOptions {
  /** Clipy's server has read the post already, because X turned this machine away. */
  whole?: WholeXPost;
  /** Files are written to `photos/` in here. */
  workDir: string;
  say: (line: string) => void;
}

/** Runs a few at a time, in order of arrival. */
async function inTurns<T>(items: readonly T[], work: (item: T) => Promise<void>, atOnce = 4): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(atOnce, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

/**
 * The post itself. X's embed service is asked first, with no account. Since
 * December 2026 it turns most such reads away, so a signed-in CLI then asks
 * Clipy's server, which reads the post whole (`whole`).
 */
export async function readXPost(postId: string, { server, localOnly, say }: ReadOptions & Pick<GatherOptions, "say">): Promise<{ post: XPost; whole?: WholeXPost }> {
  try {
    return { post: await fetchXPost(postId) };
  } catch (e) {
    if (!isImportError(e) || e.code !== "x_unreachable") throw e;
    const url = canonicalXUrl(postId);
    if (localOnly || !server) {
      const what = "and Clipy reads the post on its server (only the post's link is sent)";
      throw new ImportError(
        "x_unreachable",
        `X did not show post ${postId} without an account. ${e.message}`,
        localOnly
          ? `Run this again without --local, signed in to Clipy (clipy login), ${what}. Or open the post in a browser: ${url}`
          : `Sign in with clipy login and run this again, ${what}. Or open the post in a browser: ${url}`,
      );
    }
    say("X did not show the post, so Clipy reads it on its server…");
    try {
      return await readXPostFromClipy(server, postId);
    } catch (failed) {
      throw new ImportError(
        "x_unreachable",
        `X did not show post ${postId} without an account, and Clipy could not read it: ${(failed as Error).message}.`,
        `If that does not say what to do, run this again in a few minutes. Or open the post in a browser: ${url}`,
      );
    }
  }
}

export async function gatherXPost(post: XPost, opts: GatherOptions): Promise<GatheredPost> {
  const { say, workDir } = opts;
  const warnings: string[] = [];
  const notes: string[] = [];
  for (const [name, one] of [["The post", post], ["The quoted post", post.quoted]] as const) {
    const n = one?.videosWithoutFile ?? 0;
    if (n > 0) warnings.push(`${name} has ${n === 1 ? "a video" : `${n} videos`} that X gives no file of, so Clipy did not watch ${n === 1 ? "it" : "them"}. Open the post in a browser to see ${n === 1 ? "it" : "them"}.`);
  }
  if (post.quotedWithheld) warnings.push("The post quotes another one that X does not show: it is deleted, protected or age-restricted.");
  if (post.poll?.length === 0) warnings.push("The post has a poll, and X did not send its choices.");
  const quoted = post.quoted;
  const url = canonicalXUrl(post.postId, post.screenName || undefined);
  const preview = post.article ?? quoted?.article ?? null;
  const cut = post.textCut || quoted?.textCut === true;
  // X sent neither words nor media: whatever the post is, this service does not show it.
  const bare = !post.text && post.media.length === 0 && !quoted && !post.poll && post.videosWithoutFile === 0;
  const unsure = post.textMaybeCut || quoted?.textMaybeCut === true || bare;
  const server = opts.localOnly ? null : opts.server;

  let whole: WholeXPost = opts.whole ?? {};
  let failed: string | null = null;
  const ask = !opts.whole && (cut || unsure || preview !== null);
  if (ask && server) {
    say(preview ? "Reading the whole Article through Clipy…" : "Reading the whole text through Clipy…");
    try {
      whole = await readWholeXPost(server, url);
    } catch (e) {
      failed = (e as Error).message;
    }
  }

  // A shorter answer would be a worse one: keep the longer of the two.
  const longer = (own: string, other: string | undefined) => (other && other.length > own.length ? other : own);
  const text = longer(post.text, whole.text);
  const quotedText = longer(quoted?.text ?? "", whole.quotedText);

  const how = opts.localOnly
    ? "Run this again without --local, signed in to Clipy, and Clipy reads it on its server (only the post's link is sent). Or open the post in a browser"
    : "Sign in with clipy login and run this again, and Clipy reads it on its server (only the post's link is sent). Or open the post in a browser";
  const why = failed
    ? `Clipy was asked for the rest: ${failed}.`
    : server
      ? `Clipy was asked for the rest and did not have it. Open the post in a browser: ${url}`
      : `${how}: ${url}`;
  // The same cut text again is no answer.
  const goesOn = (own: string, other: string | undefined) => other !== undefined && other.length > own.length;
  const ownCut = post.textCut && !goesOn(post.text, whole.text);
  const quotedCut = quoted?.textCut === true && !goesOn(quoted.text, whole.quotedText);
  if (ownCut || quotedCut) {
    const which = ownCut && quotedCut ? "The texts of the post and of the one it quotes are" : ownCut ? "The text of the post is" : "The text of the quoted post is";
    warnings.push(`${which} cut off: X shows only the first 280 characters or so without an account. ${why}`);
  }

  if (bare && !whole.text && !whole.article && !preview) {
    warnings.push(`X sent neither text nor media for this post. ${why}`);
  }
  if ((post.textMaybeCut && !whole.text) || (quoted?.textMaybeCut && !whole.quotedText)) {
    notes.push("A text here is about as long as X sends without an account (280 characters), so it may go on in the post itself.");
  }

  mkdirSync(join(workDir, PHOTOS_DIR), { recursive: true });
  const save = (name: string, data: Buffer): string => {
    const file = `${PHOTOS_DIR}/${name}`;
    writeFileSync(join(workDir, PHOTOS_DIR, name), data);
    return file;
  };

  const photos: ArecPostPhoto[] = [
    ...post.photos.map((p) => ({ ...p, files: [] as string[] })),
    ...(quoted?.photos ?? []).map((p) => ({ ...p, files: [] as string[], quoted: true as const })),
  ];
  if (photos.length > 0) say(`Saving ${photos.length} photo${photos.length === 1 ? "" : "s"}…`);
  await inTurns(photos, async (photo) => {
    const name = `${photo.quoted ? "quoted-" : ""}${photo.number}`;
    try {
      if (!photo.url) throw new Error("X gave no address for it");
      const { data, ext } = await downloadXPhoto(photo.url);
      photo.files.push(save(`${name}.${ext}`, data));
    } catch (e) {
      warnings.push(`Photo ${photo.number}${photo.quoted ? " of the quoted post" : ""} could not be saved: ${(e as Error).message}.${photo.url ? ` It is at ${photo.url}` : ""}`);
    }
  });

  if (post.article && quoted?.article) {
    warnings.push(
      `The quoted post opens an X Article too${quoted.article.title ? `, "${quoted.article.title}"` : ""}, which was not read. Import it by its own link: ${canonicalXUrl(quoted.postId, quoted.screenName || undefined)}`,
    );
  }
  const article = await gatherArticle();
  return { text, quotedText, photos, ...(article ? { article } : {}), askedClipy: opts.whole !== undefined || (ask && server !== null), warnings, notes };

  async function gatherArticle(): Promise<ArecPostArticle | undefined> {
    const found = whole.article;
    if (!found && !preview) return undefined;
    const isQuoted = !post.article && Boolean(quoted?.article);
    const common = {
      ...(preview?.url ? { url: preview.url } : {}),
      ...(preview?.title ? { title: preview.title } : {}),
      ...(isQuoted ? { quoted: true as const } : {}),
    };
    if (!found) {
      const unread = whole.articleUnavailable ? whole.articleUnavailable : why;
      warnings.push(
        `The post opens an X Article, and only ${preview?.preview ? "its first lines are" : preview?.title ? "its title is" : "its link is"} here: X does not show the rest without an account. ${unread}`,
      );
      return { ...common, ...(preview?.preview ? { preview: preview.preview } : {}) };
    }
    if (found.missing) warnings.push(found.missing);
    const holes = found.text.split("\n").filter((line) => line.startsWith(HOLE)).length;
    if (holes > 0) warnings.push(`In ${holes} place${holes === 1 ? "" : "s"} of the Article something did not come through, such as an embedded post or a link card. The text says where.`);
    if (found.text.split("\n").some((line) => /^\[Picture \d+, a still of a video\]$/.test(line))) {
      notes.push("A video inside the Article is here as a still picture and was not watched.");
    }
    const numbers = articlePictures(found.text);
    const pictures = numbers.slice(0, MAX_ARTICLE_PICTURES).map((number): ArecPostPhoto => ({ number, files: [] }));
    if (numbers.length > pictures.length) {
      warnings.push(`The Article has ${numbers.length} pictures; the first ${pictures.length} were saved.`);
    }
    if (pictures.length > 0) say(`Saving ${pictures.length} picture${pictures.length === 1 ? "" : "s"} of the Article…`);
    await inTurns(
      pictures,
      async (picture) => {
        try {
          const { parts, cut } = await readArticlePicture(server!, url, picture.number);
          if (cut) warnings.push(`Picture ${picture.number} of the Article is very tall, and only its first ${parts.length} parts were saved. The rest is in the Article itself.`);
          picture.files = parts.map(({ data, ext }, i) => save(`article-${picture.number}${parts.length > 1 ? `-part-${i + 1}` : ""}.${ext}`, data));
        } catch (e) {
          warnings.push(`Picture ${picture.number} of the Article could not be saved: ${(e as Error).message}.`);
        }
      },
      2,
    );
    return {
      ...common,
      ...(found.url ? { url: found.url } : {}),
      ...(found.title ? { title: found.title } : {}),
      ...(found.author ? { author: found.author } : {}),
      ...(found.publishedAt ? { publishedAt: found.publishedAt } : {}),
      text: found.text,
      ...(found.missing ? { cutShort: true as const } : {}),
      pictures,
    };
  }
}

/** The Article was read to its end. */
export function isWhole(article: ArecPostArticle | undefined): boolean {
  return Boolean(article?.text) && !article?.cutShort;
}

/** Puts the saved photos into the import's own folder. */
export function placePhotos(workDir: string, dir: string, gathered: GatheredPost): void {
  const any = [...gathered.photos, ...(gathered.article?.pictures ?? [])].some((p) => p.files.length > 0);
  const from = join(workDir, PHOTOS_DIR);
  if (any && existsSync(from)) cpSync(from, join(dir, PHOTOS_DIR), { recursive: true });
}

/** The part of a `--json` result that says what was read besides the video. */
export function gatheredJson(gathered: GatheredPost): Record<string, unknown> {
  const { photos, article } = gathered;
  return {
    photos: photos.map(({ number, files, alt, quoted }) => ({ number, files, ...(alt ? { alt } : {}), ...(quoted ? { quoted } : {}) })),
    ...(article
      ? {
          article: {
            ...(article.title ? { title: article.title } : {}),
            ...(article.author ? { author: article.author } : {}),
            ...(article.url ? { url: article.url } : {}),
            whole: isWhole(article),
            pictures: (article.pictures ?? []).filter((p) => p.files.length > 0).length,
          },
        }
      : {}),
  };
}
