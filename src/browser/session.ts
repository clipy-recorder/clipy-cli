/**
 * A Clipy browser session: the tabs one agent works in, what it may do there,
 * and the recording and step log of what it did. Everything that acts goes
 * through `act`, which is the only caller of the input methods in tab.ts:
 *
 *   mode -> read the element -> same as when it was seen? -> safety gate ->
 *   the person's yes, when one is needed -> find the point that really hits
 *   it -> read it once more -> act -> look at what happened -> log the step
 *
 * The daemon (daemon.ts) and the MCP server (mcp.ts) each hold one of these.
 * They differ only in how they ask the person.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { oneLine, Run, type RunStep, type StepConfirmed, type StepVerdict } from "../act/run.js";
import {
  classify, DEFAULT_LIMITS, enforceMode, isActMode, looksLikeSecret, parseKeys, type ActAction, type ActMode, type ActTarget,
} from "../act/safety.js";
import { CdpConnection } from "../cdpClient.js";
import {
  browserSessionFile, chromeForClipyDir, chromeHome, guardAgentTabs, instanceName, raiseTabForPerson, startChrome, type ChromeHome,
} from "../chromeForClipy.js";
import { resolveFf } from "../context/ffmpeg.js";
import { processExists } from "../processProbe.js";
import type { Ask, Question } from "./confirm.js";
import { clickParts, judge, normalizeUrl, pageAllowed, sameTarget, toTarget, type Judged } from "./gate.js";
import { keyEvent } from "./keys.js";
import { ScreencastRecorder, type RecordingResult } from "./recorder.js";
import { firstLines, flat, pageChanges, type Rendered } from "./snapshot.js";
import { checkWords, describeWhere, byName, type Replay, type Where } from "../qa/script.js";
import { BrowserError, CLICKABLE, Tab, type Described, type Found, type Screen } from "./tab.js";

export { BrowserError } from "./tab.js";

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** A session nobody has used for this long is saved and ended. */
const IDLE_MS = 15 * 60_000;
/** How long the video shows the outline around the target before the click. */
const SHOW_TARGET_MS = 350;
/** Thrown before anything is done to the page. */
const NOT_YET = new Set(["target_changed", "covered", "not_visible", "disabled"]);
const DIALOG_ANSWER = "answer it with `clipy browser dialog accept` or `dismiss`";

export interface OpenOptions {
  home?: string;
  instance?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  mode?: ActMode;
  task?: string;
  title?: string;
  agent?: string | null;
  record?: boolean;
  keepText?: boolean;
  maxActions?: number;
  maxMs?: number;
  ask: Ask;
  notify?: (message: string) => void;
  /** For a QA script, which made everything in its tabs itself: they close when it ends. */
  closeTabs?: boolean;
  /** The size of the page. Without it, a laptop's. */
  screen?: Screen;
  /** Set by the daemon: written into the session file so the CLI can reach it. */
  endpoint?: { port: number; token: string };
}

export type Args = Record<string, unknown>;
export type Reply = Record<string, unknown>;

interface Ref {
  found: Found;
  tab: Tab;
  role: string;
  name: string;
  state: string;
}

interface Target {
  found: Found;
  /** What the snapshot said, when a ref was used. */
  seen: { role: string; name: string; state: string } | null;
  /** The selector, when one was used. */
  css?: string;
}

export class BrowserSession {
  private readonly tabs: Tab[] = [];
  private active!: Tab;
  private nextTab = 1;
  private readonly refs = new Map<string, Ref>();
  private readonly refIds = new Map<string, string>();
  private nextRef = 1;
  private actions = 0;
  /** Time spent waiting for the person, which does not count against the limit. */
  private waitedMs = 0;
  private readonly startedAt = Date.now();
  private recorder: ScreencastRecorder | null = null;
  private recordingResult: RecordingResult | null = null;
  private recordingProblem: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private adopting: Promise<unknown> = Promise.resolve();
  private personHasIt = false;
  private expired = false;
  private ended = false;
  private gone: string | null = null;
  private focusGuard: { tabOpened(): void; stop(): void } = { tabOpened: () => {}, stop: () => {} };

  private constructor(
    private readonly opts: OpenOptions,
    private readonly where: ChromeHome,
    private readonly conn: CdpConnection,
    private readonly chrome: { pid: number; port: number },
    readonly run: Run,
    private readonly mode: ActMode,
    private readonly limits: { actions: number; ms: number },
  ) {}

  /** Starts (or joins) the instance, opens a tab of its own behind the others, and starts recording. */
  static async open(opts: OpenOptions): Promise<BrowserSession> {
    const env = opts.env ?? process.env;
    const platform = opts.platform ?? process.platform;
    const mode = opts.mode ?? "background";
    if (!isActMode(mode) || (mode !== "background" && mode !== "preview")) {
      throw new BrowserError("bad_mode", "clipy browser works in background or preview mode; it never takes the mouse, so there is no drive or guide mode here");
    }
    const where = chromeHome(opts.home ?? homedir(), opts.instance);
    const release = claimSession(where, opts.endpoint);
    let conn: CdpConnection | null = null;
    let session: BrowserSession | null = null;
    try {
      const ffmpeg = opts.record === false ? null : await resolveFf("ffmpeg", opts.notify ?? (() => {})).catch(() => {
        throw new BrowserError("ffmpeg_missing", "recording needs ffmpeg, which is not installed. Install it, or open with --no-record");
      });
      const asked = Date.now();
      const started = await startChrome(where, env, platform, null);
      if (!started.ok) throw new BrowserError("chrome_unavailable", started.error);
      conn = await CdpConnection.connect(started.state.port);
      const run = Run.create({
        kind: "browser",
        mode,
        task: opts.task ?? "",
        title: opts.title ?? opts.task ?? "Clipy browser run",
        agent: opts.agent ?? null,
        keepText: opts.keepText,
      });
      const cap = (value: number | undefined, fallback: number, max: number) =>
        value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
      session = new BrowserSession(opts, where, conn, started.state, run, mode, {
        actions: cap(opts.maxActions, DEFAULT_LIMITS.maxActions, 200),
        ms: cap(opts.maxMs, DEFAULT_LIMITS.maxMs, 30 * 60_000),
      });
      session.release = release;
      await session.begin(ffmpeg, platform, Date.parse(started.state.startedAt) >= asked);
      return session;
    } catch (error) {
      session?.run.finish("failed", error instanceof Error ? error.message : String(error));
      conn?.close();
      release();
      throw error;
    }
  }

  private release: () => void = () => {};

  private async begin(ffmpeg: string | null, platform: NodeJS.Platform, freshChrome: boolean): Promise<void> {
    this.conn.onClose((reason) => {
      this.gone = `Chrome for Clipy closed (${reason})`;
    });
    this.focusGuard = guardAgentTabs(this.chrome.pid, platform);
    const targetId = await this.newTarget();
    this.conn.onEvent((event) => {
      if (event.method !== "Target.targetCreated" || event.sessionId) return;
      const info = event.params.targetInfo as { targetId: string; type: string; openerId?: string; url: string };
      if (info.type === "page" && info.openerId && this.tabs.some((t) => t.targetId === info.openerId)) this.adopt(info.targetId);
    });
    this.active = await this.addTab(targetId);
    // Outside macOS a Chrome that has just started came up in front.
    if (freshChrome && platform !== "darwin") await this.stepBack(targetId).catch(() => {});
    await this.conn.send("Target.setDiscoverTargets", { discover: true });
    if (ffmpeg) {
      const path = this.run.videoPath("webm");
      this.recorder = new ScreencastRecorder(this.conn, ffmpeg, path);
      this.run.markVideoStart(this.videoStart = Date.now());
      this.run.setVideo(path);
      await this.recorder.follow(this.active.sessionId);
    }
    this.watchClock();
  }

  /**
   * A tab behind the one that is showing. Pressing the mouse in a window's
   * selected tab, or a dialog there, brings the whole window forward; in a tab
   * behind it neither does. The page keeps drawing and believes it is in use
   * (focus emulation), so nothing is lost by never showing it.
   */
  private async newTarget(): Promise<string> {
    const { targetId } = await this.conn.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", background: true });
    return targetId;
  }

  /**
   * A tab a page opens comes to the front and takes the window with it. Puts
   * one that is not the agent's back on top, so later clicks raise nothing, and
   * hands the screen back: macOS returns to the app the person was in (the
   * focus guard), elsewhere the window is minimised.
   */
  private async stepBack(targetId: string): Promise<void> {
    const own = new Set(this.tabs.map((tab) => tab.targetId));
    const windowOf = async (id: string) =>
      (await this.conn.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId: id }, undefined, 3_000)).windowId;
    const windowId = await windowOf(targetId);
    const { targetInfos } = await this.conn.send<{ targetInfos: Array<{ targetId: string; type: string }> }>("Target.getTargets", {}, undefined, 3_000);
    for (const info of targetInfos) {
      if (info.type !== "page" || own.has(info.targetId) || (await windowOf(info.targetId).catch(() => -1)) !== windowId) continue;
      this.focusGuard.tabOpened();
      await this.conn.send("Target.activateTarget", { targetId: info.targetId }, undefined, 3_000);
      break;
    }
    if ((this.opts.platform ?? process.platform) !== "darwin") {
      await this.conn.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } }, undefined, 3_000);
    }
  }

  private videoStart = Date.now();

  /** The moment, for the run log, on the video's clock. */
  private at(): number {
    return this.recorder ? this.videoStart + this.recorder.clockMs() : Date.now();
  }

  private async addTab(targetId: string): Promise<Tab> {
    const tab = await Tab.attach(this.conn, `t${this.nextTab++}`, targetId, this.opts.screen);
    this.tabs.push(tab);
    return tab;
  }

  /** A tab the page opened by itself or through a click. */
  private adopt(targetId: string): void {
    this.focusGuard.tabOpened();
    this.adopting = this.adopting.then(async () => {
      if (this.ended || this.tabs.some((t) => t.targetId === targetId)) return;
      try {
        await this.addTab(targetId);
        await this.stepBack(targetId);
      } catch {
        // closed again before it could be looked at
      }
    });
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  /** Runs one command. One at a time, in the order they arrive. */
  execute(command: string, args: Args = {}): Promise<Reply> {
    if (command === "close") this.interrupt();
    else if (this.personHasIt && command !== "status") {
      return Promise.reject(new BrowserError("person_signing_in", "the person is using this window to sign in; wait for `clipy browser signin` to return"));
    }
    if (command === "status" && this.personHasIt) return this.status();
    this.waiting++;
    const work = this.queue
      .then(() => this.runCommand(command, args))
      .finally(() => {
        this.waiting--;
        this.lastUsed = Date.now();
      });
    this.queue = work.catch(() => {});
    return work;
  }

  /** Gives up on whatever waits for the person: a question counts as no. */
  private interrupt(): void {
    this.interrupted.abort();
  }

  /** Ends without uploading: the client went away, or this process is stopping. */
  async shutdown(): Promise<void> {
    if (!this.ended) await this.execute("close").catch(() => {});
  }

  /** Ends the recording at the time limit, and the session when nobody uses it. */
  private watchClock(): void {
    this.clock = setInterval(() => {
      if (this.waiting || this.ended) return;
      if (Date.now() - this.lastUsed > IDLE_MS) void this.shutdown();
      else if (!this.expired && this.remainingMs() <= 0) this.queue = this.queue.then(() => this.expire()).catch(() => {});
    }, 2_000);
    this.clock.unref();
  }

  private readonly interrupted = new AbortController();
  private waiting = 0;
  private lastUsed = Date.now();
  private clock: NodeJS.Timeout | null = null;
  /** Called once when the session is over, whoever ended it. */
  onEnd: () => void = () => {};

  /** The caller tries again while the page is not ready, so that is not a step yet. */
  private trying = false;

  private async runCommand(command: string, args: Args): Promise<Reply> {
    this.trying = args.trying === true;
    if (this.ended) throw new BrowserError("no_session", "this session has ended; start one with `clipy browser open <url>`");
    if (command === "finish" || command === "close") return this.end(command === "finish" ? "done" : "stopped", text(args.summary));
    if (command === "note") return this.note(text(args.text));
    if (command === "status") return this.status();
    if (this.gone) throw new BrowserError("browser_gone", `${this.gone}. What was recorded is kept: \`clipy browser finish\` saves it`);
    await this.adopting;
    await this.checkActive();
    await this.checkLimits();
    if (this.active.dialog && !["dialog", "tabs", "check"].includes(command)) {
      throw new BrowserError("dialog_open", `the page is asking: ${JSON.stringify(flat(this.active.dialog.message, 300))} (${this.active.dialog.type}); ${DIALOG_ANSWER}`);
    }
    switch (command) {
      case "open": return this.goto(text(args.url), args.newTab === true);
      case "back": return this.history(-1);
      case "forward": return this.history(1);
      case "reload": return this.reload();
      case "tabs": return this.tabCommand(args);
      case "dialog": return this.answerDialog(args);
      case "signin": return this.signin(args);
      case "check": return this.check(args);
    }
    // From here on the page itself is read or used.
    const url = await this.active.url();
    if (!pageAllowed(url)) throw new BrowserError("page_not_allowed", "this tab is not on a web page; open an http or https address");
    switch (command) {
      case "snapshot": return this.snapshot(args);
      case "look": return this.look();
      case "get": return this.get(args);
      case "screenshot": return this.screenshot(args);
      case "wait": return this.wait(args);
      case "locate": return this.locate(args.on as Where, Number(args.timeoutMs) || 0, true);
      case "click": return this.click(args);
      case "hover": return this.hover(args);
      case "fill": return this.type(args, true);
      case "type": return this.type(args, false);
      case "press": return this.press(args);
      case "select": return this.select(args);
      case "scroll": return this.scroll(args);
      default: throw new BrowserError("unknown_command", `unknown browser command: ${flat(command, 40)}`);
    }
  }

  private async checkActive(): Promise<void> {
    for (const tab of [...this.tabs]) {
      if (!tab.closed) continue;
      tab.detach();
      this.tabs.splice(this.tabs.indexOf(tab), 1);
    }
    if (!this.tabs.length) {
      await this.addTab(await this.newTarget());
    }
    if (!this.tabs.includes(this.active)) await this.switchTo(this.tabs[this.tabs.length - 1]);
    if (this.active.crashed) throw new BrowserError("tab_crashed", "this tab crashed; `clipy browser reload` or open another");
  }

  private async switchTo(tab: Tab): Promise<void> {
    this.active = tab;
    await this.recorder?.follow(tab.sessionId).catch(() => {});
  }

  private async checkLimits(): Promise<void> {
    if (!this.expired && Date.now() - this.startedAt - this.waitedMs > this.limits.ms) await this.expire();
    if (this.expired) {
      throw new BrowserError("limit_reached", `this run reached its limit of ${Math.round(this.limits.ms / 60_000)} minutes. Save it with \`clipy browser finish\`, tell the person where it stands, and open a new run if they want to go on`);
    }
  }

  /** Time is up: the recording stops, the run can still be finished. */
  private async expire(): Promise<void> {
    if (this.expired || this.ended) return;
    this.expired = true;
    this.run.note("The run reached its time limit.", this.at());
    await this.stopRecording();
  }

  private remainingMs(): number {
    return this.limits.ms - (Date.now() - this.startedAt - this.waitedMs);
  }

  // -------------------------------------------------------------------------
  // The one path to the page
  // -------------------------------------------------------------------------

  private async act(job: {
    action: ActAction;
    /** Plain words for the person and the log: "Click". */
    verb: string;
    target?: Target;
    /** Used instead of an element, for what has none (an address, a dialog). */
    place?: ActTarget | null;
    /** Everything the command would do, for the gate. Defaults to the action on the element. */
    parts?: (d: Described) => Promise<Judged[]> | Judged[];
    /** Stops a target this command cannot use, before anyone is asked. */
    check?: (d: Described) => void;
    /** Needs a point on the page that really hits the element. */
    pointer?: boolean;
    /** `verdict` in the answer goes to the log: "confirmed" only when Clipy looked and it took. */
    perform: (d: Described | null, point: { x: number; y: number } | null) => Promise<(Reply & { verdict?: StepVerdict; settled?: { loaded: boolean; waiting?: boolean } }) | void>;
    log?: string;
    /** How `clipy qa` does this again. The element is added here. */
    replay?: Replay;
  }): Promise<Reply> {
    const passive = job.action.type === "hover";
    if (!passive && this.actions >= this.limits.actions) {
      throw new BrowserError("limit_reached", `this run reached its limit of ${this.limits.actions} actions. Save it with \`clipy browser finish\` and tell the person where it stands`);
    }
    let d = job.target ? await this.active.describe(job.target.found) : null;
    if (d && job.target?.seen && (d.role !== job.target.seen.role || d.name !== job.target.seen.name)) {
      throw this.changed(`${job.target.seen.role} "${flat(job.target.seen.name, 60)}"`, `${d.role} "${flat(d.name, 60)}"`);
    }
    // A click would turn back what was turned since.
    if (d && job.target?.seen && job.action.type === "click" && d.state !== job.target.seen.state) {
      const set = (state: string) => `${d!.role} "${flat(d!.name, 60)}" (${state === "true" ? "on" : state === "false" ? "off" : state || "not a switch"})`;
      throw this.changed(set(job.target.seen.state), set(d.state));
    }
    if (d) job.check?.(d);
    const place = d ? toTarget(d) : job.place ?? null;
    const parts = d && job.parts ? await job.parts(d) : [{ action: job.action, target: place }];
    const verdict = judge(parts);
    const what = `${job.verb}${place ? ` ${this.words(place, d)}` : ""}`;
    // Read now: after the action the page can be another one.
    const on = d && job.replay ? await this.whereIs(job.target!, d).catch(() => null) : undefined;
    // A key goes to what has the focus, and a page scrolls, without a name for it.
    const named = on !== null || job.replay?.do === "press" || job.replay?.do === "scroll";
    const replay = job.replay && named ? { ...job.replay, ...(on ? { on } : {}) } : undefined;
    const log = (ok: boolean, how: StepVerdict, confirmed: StepConfirmed, note?: string, at = this.at()): RunStep =>
      this.run.step({
        action: job.action, target: place, ok, verdict: how, confirmed, risk: verdict.kind,
        note: note ?? job.log, at, replay,
      });

    if (verdict.risk === "refuse") {
      log(false, "refused", "not_needed", verdict.why);
      throw new BrowserError("refused", `${verdict.why}${d?.password ? " Run `clipy browser signin` so the person can sign in themselves." : ""}`);
    }
    // Preview reads pages, so it has to be able to open the ones it is given.
    const allowed = job.action.type === "navigate" ? { allow: true as const } : enforceMode(this.mode, job.action);
    if (!allowed.allow) {
      const step = log(true, "preview", "not_needed");
      return { done: false, preview: true, would: what, asksFirst: verdict.risk === "confirm" ? verdict.kind : null, why: verdict.why || allowed.why, step: step.n };
    }

    let confirmed: StepConfirmed = "not_needed";
    if (verdict.risk === "confirm") {
      const url = await this.active.url();
      confirmed = await this.askPerson({ what, why: verdict.why, where: flat(url, 200), agent: this.opts.agent ?? null });
      if (confirmed !== "yes") {
        log(false, "refused", confirmed, verdict.why);
        throw new BrowserError(
          confirmed === "no" ? "declined" : "nobody_to_ask",
          confirmed === "no"
            ? `not done: the person did not say yes to "${what}". Do not try another way around it; ask them what they want`
            : `not done: "${what}" needs the person's yes (${verdict.kind}), and there is no way to ask them here. Tell them, and let them do this step`,
        );
      }
    }
    const asSeen = d;
    const readAgain = async () => {
      if (!asSeen || !job.target) return;
      d = await this.active.describe(job.target.found);
      if (!sameTarget(asSeen, d)) throw this.changed(describeShort(asSeen), describeShort(d));
      // The rest of what was approved too: the button Return would press.
      if (job.parts && JSON.stringify(await job.parts(d)) !== JSON.stringify(parts)) {
        throw new BrowserError("target_changed", "stopped: what this would do changed since it was checked. Take a new snapshot");
      }
    };

    if (!passive) this.actions++;
    const before = new Set(this.tabs);
    let step: RunStep;
    let extra: Reply;
    let done = Date.now();
    let already: Awaited<ReturnType<Tab["settle"]>> | undefined;
    try {
      let point: Awaited<ReturnType<Tab["clickPoint"]>> | null = null;
      if (job.target && job.pointer) {
        if (d?.disabled) throw new BrowserError("disabled", "that element is disabled");
        point = await this.active.clickPoint(job.target.found);
        if (this.recorder && !passive) {
          await this.active.showTarget(point);
          await this.recorder.hold(SHOW_TARGET_MS);
          await this.active.hideTarget();
        }
        if (!passive) {
          // Pages change under the pointer (menus, buttons that turn up on
          // hover), so point first, then find the place again.
          await this.active.hoverAt(point.x, point.y);
          // What still moves would not be where the click lands.
          for (let left = 10, was = point; left > 0; left--, was = point) {
            await sleep(60);
            point = await this.active.clickPoint(job.target.found);
            if (Math.hypot(point.x - was.x, point.y - was.y) < 2) break;
          }
        }
      }
      await readAgain();
      // Closed while this was getting ready: nothing more is done to the page.
      if (this.interrupted.signal.aborted && !passive) throw new BrowserError("no_session", "this session is ending, so nothing was done");
      if (!UNTOUCHING.has(job.action.type)) await this.active.use();
      const at = this.at();
      done = Date.now();
      const { verdict: seen = "unverifiable", settled, ...rest } = (await job.perform(d, point)) ?? {};
      // The page took something else than it was given.
      extra = seen === "partial" ? { ...rest, partial: true } : rest;
      already = settled;
      step = log(true, seen, confirmed, undefined, at);
    } catch (error) {
      const notYet = error instanceof BrowserError && NOT_YET.has(error.code) && confirmed === "not_needed";
      if (error instanceof BrowserError) error.notYet = notYet;
      if (notYet) this.actions -= passive ? 0 : 1;
      if (!notYet || !this.trying) log(false, "failed", confirmed, flat(error instanceof Error ? error.message : String(error), 300));
      throw error;
    }
    return { done: true, step: step.n, ...extra, ...(await this.aftermath(step, before, done, already)) };
  }

  /** What the command led to: a loaded page, a new tab, a question from the page. */
  private async aftermath(step: RunStep, before: Set<Tab>, since: number, settled?: Awaited<ReturnType<Tab["settle"]>>): Promise<Reply> {
    const from = this.active;
    const { loaded, waiting } = settled ?? (await this.active.settle(10_000, since));
    await this.adopting;
    const out: Reply = {};
    const opened = this.tabs.filter((tab) => !before.has(tab) && !tab.closed);
    if (opened.length) {
      const tab = opened[opened.length - 1];
      await this.switchTo(tab);
      // A tab a page opens is empty for a moment.
      for (let n = 0; n < 20 && !tab.closed && (await tab.url().catch(() => "")) === "about:blank"; n++) await sleep(50);
      await tab.settle();
      out.newTab = tab.id;
    } else if (this.active.closed) {
      await this.checkActive();
      out.closedTab = from.id;
    }
    const tab = this.active;
    if (tab.fileChooser) {
      tab.fileChooser = false;
      out.fileChooser = "the page asked for a file; Clipy browser does not choose files, so nothing was picked";
    }
    if (from.alerts.length) out.alerts = from.alerts.splice(0);
    if (tab.dialog) {
      out.dialog = { type: tab.dialog.type, message: flat(tab.dialog.message, 400), next: DIALOG_ANSWER };
      this.savePicture(step.n, this.recorder?.latestFrame() ?? null);
    } else {
      if (!loaded || waiting) out.stillLoading = true;
      if (this.recorder) {
        this.savePicture(step.n, await tab.screenshot({ format: "jpeg" }).catch(() => this.recorder?.latestFrame() ?? null));
        if (tab.stillLoading) void this.betterPicture(step.n, tab);
      }
    }
    out.page = await this.page();
    return out;
  }

  /** Takes a step's picture again once the page's own pictures are there, if nothing else was done meanwhile. */
  private async betterPicture(n: number, tab: Tab): Promise<void> {
    const actions = this.actions;
    const same = () => !this.ended && !this.personHasIt && this.actions === actions && this.active === tab;
    if (!(await tab.loadedFully(8_000)) || !same()) return;
    const jpeg = await tab.screenshot({ format: "jpeg" }).catch(() => null);
    if (same()) this.savePicture(n, jpeg);
  }

  private savePicture(n: number, jpeg: Buffer | null): void {
    if (jpeg) writeFileSync(join(this.run.framesDir, `step-${String(n).padStart(3, "0")}.jpg`), jpeg, { mode: 0o600 });
  }

  private async askPerson(question: Question): Promise<Exclude<StepConfirmed, "not_needed">> {
    const from = Date.now();
    // Waiting for an answer is not worth watching.
    await this.recorder?.pause();
    try {
      return await this.opts.ask(question, this.interrupted.signal);
    } catch {
      return "no";
    } finally {
      this.waitedMs += Date.now() - from;
      await this.recorder?.resume();
    }
  }

  private changed(was: string, now: string): BrowserError {
    const error = new BrowserError("target_changed", `stopped: that element changed since you looked. It was ${was}, now it is ${now}. Take a new snapshot`);
    error.notYet = true;
    return error;
  }

  private words(target: ActTarget, d: Described | null): string {
    if (d?.password) return "a password field";
    const name = target.name ?? target.altNames?.[0];
    const role = (target.role ?? "").toLowerCase() || "element";
    return `${role === "textarea" ? "text field" : role === "textbox" ? "field" : role}${name ? ` "${oneLine(name, 100)}"` : " without a name"}`;
  }

  private async page(): Promise<Reply> {
    if (this.active.dialog) return { tab: this.active.id };
    return { tab: this.active.id, url: await this.active.url().catch(() => ""), title: await this.active.title().catch(() => "") };
  }

  // -------------------------------------------------------------------------
  // Finding the target of a command
  // -------------------------------------------------------------------------

  private refFor(found: Found, role: string, name: string, state: string): string {
    const { frame } = found;
    const key = `${this.active.id}:${frame.id}:${frame.loaderId}:${found.backendNodeId}`;
    let id = this.refIds.get(key);
    if (!id) {
      id = `e${this.nextRef++}`;
      this.refIds.set(key, id);
    }
    this.refs.set(id, { found, tab: this.active, role, name, state });
    return `@${id}`;
  }

  /** `@e12`, or a CSS selector that means exactly one visible element. */
  private async find(raw: string, toControl = true): Promise<Target> {
    const wanted = raw.trim();
    if (!wanted) throw new BrowserError("usage", "name an element: a ref from the last snapshot (@e1) or a CSS selector");
    const asRef = /^(?:@|ref=)?(e\d+)$/.exec(wanted);
    if (asRef) {
      const ref = this.refs.get(asRef[1]);
      if (!ref) throw new BrowserError("stale_ref", `there is no ${wanted}; take a new snapshot`);
      if (ref.tab !== this.active) throw new BrowserError("other_tab", `${wanted} is on tab ${ref.tab.id}; switch with \`clipy browser tabs switch ${ref.tab.id}\``);
      return { found: ref.found, seen: { role: ref.role, name: ref.name, state: ref.state } };
    }
    const named = byLine(wanted);
    if (named) {
      // It may still have to turn up.
      const { ref } = await this.locate(named, TURN_UP_MS, toControl);
      const one = this.refs.get(text(ref).slice(1))!;
      return { found: one.found, seen: { role: one.role, name: one.name, state: one.state } };
    }
    const matches = await this.active.query(wanted, 20);
    const visible: Found[] = [];
    for (const found of matches) if ((await this.active.describe(found)).visible) visible.push(found);
    const usable = visible.length ? visible : matches;
    if (!usable.length) throw new BrowserError("not_found", `nothing on the page matches ${JSON.stringify(flat(wanted, 120))}`);
    if (usable.length > 1) {
      throw new BrowserError("ambiguous", `${usable.length === 20 ? "20 or more" : usable.length} elements match ${JSON.stringify(flat(wanted, 120))}; use a ref from \`clipy browser snapshot\``);
    }
    return { found: toControl ? await this.active.controlOf(usable[0]) : usable[0], seen: null, css: wanted };
  }

  /** The element in the words of a QA script, or null when it has none. */
  private async whereIs({ found, css }: Target, d: Described): Promise<Where | null> {
    const plain = !d.name && ["", "generic", "none", "presentation"].includes(d.role);
    const role = plain && d.pointer ? CLICKABLE : d.role;
    const name = role === CLICKABLE ? d.names[0] ?? "" : d.name;
    if (css && !name) return { css };
    if (!role || (plain && role !== CLICKABLE)) return null;
    const alike = (await this.active.byRole(role)).filter((one) => one.name === name);
    const at = alike.findIndex((one) => one.found.backendNodeId === found.backendNodeId && one.found.frame.id === found.frame.id);
    if (at < 0) return null;
    return { role, name, ...(alike.length > 1 ? { nth: at + 1 } : {}) };
  }

  /** Waits for the element a QA script names, and gives it a ref for the command that uses it. */
  private async locate(on: Where, timeoutMs: number, toControl: boolean, whole = false): Promise<Reply> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const matches = await this.matching(on, whole).catch((error) => {
        // A page that is still changing cannot be read for a moment.
        if ((error instanceof BrowserError && error.code === "bad_selector") || Date.now() >= until) throw error;
        return [];
      });
      let found: Found | undefined = on.nth ? matches[on.nth - 1] : matches[0];
      if (found && (on.nth || matches.length === 1)) {
        if (on.css && toControl) found = await this.active.controlOf(found);
        const d = await this.active.describe(found).catch(() => null);
        if (d) return { ref: this.refFor(found, d.role, d.name, d.state) };
        if (Date.now() >= until) throw new BrowserError("stale_ref", `${describeWhere(on)} changed while it was being read`);
      }
      if (this.active.dialog) throw new BrowserError("dialog_open", `the page is asking: ${JSON.stringify(flat(this.active.dialog.message, 300))}`);
      if (Date.now() >= until) {
        if (matches.length > 1) throw new BrowserError("ambiguous", `${matches.length} controls match ${describeWhere(on)}; add "nth" to say which`);
        throw new BrowserError("not_found", `there is no ${describeWhere(on)} on the page`);
      }
      await sleep(200);
    }
  }

  private async matching(on: Where, whole = false): Promise<Found[]> {
    if (on.css) {
      const visible: Found[] = [];
      const all = await this.active.query(on.css, MOST_MATCHES, whole);
      for (const found of all) if ((await this.active.describe(found)).visible) visible.push(found);
      if (whole && !visible.length && all.length >= MOST_MATCHES) throw new BrowserError("not_readable", `more than ${MOST_MATCHES} elements match ${on.css}, too many to check them all`);
      return visible;
    }
    const all = on.role ? await this.active.byRole(on.role, whole) : (await Promise.all(NAMED_ROLES.map((role) => this.active.byRole(role, whole)))).flat();
    return byName(all, on.name).map((one) => one.found);
  }

  // -------------------------------------------------------------------------
  // Going places
  // -------------------------------------------------------------------------

  private async goto(raw: string, newTab: boolean): Promise<Reply> {
    const url = normalizeUrl(raw);
    if (!url) throw new BrowserError("bad_url", "give an http or https address, or about:blank; other addresses are not opened");
    const action: ActAction = { type: "navigate", url };
    return this.act({
      action,
      verb: newTab ? "Open in a new tab" : "Open",
      place: { url, title: new URL(url).host || url },
      replay: { do: "open", url, ...(newTab ? { newTab } : {}) },
      perform: async () => {
        if (newTab) {
          await this.switchTo(await this.addTab(await this.newTarget()));
        }
        const from = Date.now();
        await this.active.navigate(url);
        const settled = await this.active.settle(20_000, from);
        return { verdict: settled.loaded ? "confirmed" : "unverifiable", settled };
      },
    }).then((reply) => {
      delete reply.newTab;
      return newTab ? { ...reply, openedTab: this.active.id } : reply;
    });
  }

  private async history(delta: number): Promise<Reply> {
    const entry = await this.active.historyEntry(delta);
    if (!entry || !pageAllowed(entry.url)) throw new BrowserError("no_history", `there is no page to go ${delta < 0 ? "back" : "forward"} to`);
    return this.act({
      action: { type: "navigate", url: entry.url },
      verb: delta < 0 ? "Go back to" : "Go forward to",
      place: { url: entry.url, title: new URL(entry.url).host || entry.url },
      replay: { do: delta < 0 ? "back" : "forward" },
      perform: () => this.active.goToHistory(entry.id),
    });
  }

  private async reload(): Promise<Reply> {
    const url = await this.active.url();
    if (!pageAllowed(url)) throw new BrowserError("page_not_allowed", "this tab is not on a web page");
    return this.act({
      action: { type: "navigate", url },
      verb: "Reload",
      place: { url, title: await this.active.title() },
      replay: { do: "reload" },
      perform: () => this.active.reload(),
    });
  }

  private async tabCommand(args: Args): Promise<Reply> {
    const what = text(args.action) || "list";
    if (what === "new") return this.goto(text(args.url) || "about:blank", true);
    if (what !== "list") {
      const id = text(args.tab);
      const tab = this.tabs.find((t) => t.id === (id || this.active.id));
      if (!tab) throw new BrowserError("no_tab", `there is no tab ${flat(id, 20)}; see \`clipy browser tabs\``);
      if (what === "switch") {
        await this.switchTo(tab);
        this.run.step({ action: { type: "look" }, target: null, ok: true, verdict: "confirmed", note: `Switched to tab ${tab.id}`, at: this.at(), replay: { do: "tab", tab: tab.id } });
      } else if (what === "close") {
        if (tab.dialog) throw new BrowserError("dialog_open", `that tab is asking something; ${DIALOG_ANSWER}`);
        const url = await tab.url().catch(() => "");
        return this.act({
          action: { type: "close" },
          verb: "Close",
          place: { role: "tab", name: (await tab.title().catch(() => "")) || url || tab.id, url },
          replay: { do: "closetab", tab: tab.id },
          perform: async () => {
            await tab.close();
            await this.checkActive();
          },
        });
      } else {
        throw new BrowserError("usage", "usage: clipy browser tabs [list | new <url> | switch <tab> | close [tab]]");
      }
    }
    const tabs = [];
    for (const tab of this.tabs) {
      tabs.push({
        tab: tab.id,
        active: tab === this.active,
        url: await tab.url().catch(() => ""),
        title: await tab.title().catch(() => ""),
        ...(tab.dialog ? { dialog: { type: tab.dialog.type, message: flat(tab.dialog.message, 300) } } : {}),
      });
    }
    return { tabs };
  }

  private async answerDialog(args: Args): Promise<Reply> {
    const { dialog } = this.active;
    if (!dialog) throw new BrowserError("no_dialog", "the page is not asking anything");
    const accept = args.accept === true;
    const leaving = dialog.type === "beforeunload";
    const typed = accept && dialog.type === "prompt" && args.text !== undefined ? text(args.text) : undefined;
    const asked = flat(dialog.message, 400) || (leaving ? "Leave this page? Changes may be lost." : "");
    const action: ActAction = leaving && accept ? { type: "close" } : { type: "dialog", accept };
    // The gate sees the question as the page's own words; a prompt's text is typing.
    const place: ActTarget = { role: "dialog", dialog: asked, name: asked };
    if (typed !== undefined) {
      const c = classify({ type: "type", text: typed }, { role: "textbox", name: asked });
      if (c.risk === "refuse") throw new BrowserError("refused", c.why);
    }
    return this.act({
      action,
      verb: accept ? "Say yes to" : "Say no to",
      place,
      perform: async () => {
        if (this.active.dialog !== dialog) throw new BrowserError("target_changed", "stopped: the page is not asking that any more");
        await this.active.answerDialog(accept, typed);
      },
      log: `${accept ? "Accepted" : "Dismissed"}: ${asked}`,
      replay: { do: "dialog", accept, ...(typed !== undefined ? { text: typed } : {}) },
    });
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  private hideValue = (field: ActTarget, value: string): boolean => {
    if (classify({ type: "read" }, field).risk === "refuse" || looksLikeSecret(value)) return true;
    // What only the person may have typed: keys, tokens, card numbers. A
    // command is asked about too, and is no secret.
    const typed = classify({ type: "type", text: value }, field);
    return typed.risk !== "none" && typed.kind !== "run";
  };

  private async snapshot(args: Args): Promise<Reply> {
    const maxChars = Math.min(200_000, Math.max(500, Number(args.maxChars) || 24_000));
    const rendered = await this.render(args.interactive === true, maxChars);
    if (args.interactive !== true) this.shown = rendered.truncated ? null : { page: await this.pageKey(), lines: rendered.text.split("\n") };
    return { page: await this.page(), snapshot: rendered.text, refs: rendered.refs, truncated: rendered.truncated };
  }

  private render(interactive: boolean, maxChars: number): Promise<Rendered> {
    return this.active.snapshot({ interactive, maxChars, hideValue: this.hideValue }, (found, role, name, state) => this.refFor(found, role, name, state));
  }

  /** What the agent was last shown in full, line by line. */
  private shown: { page: string; lines: string[] } | null = null;

  private async pageKey(): Promise<string> {
    return `${this.active.id}:${await this.active.document()}`;
  }

  /**
   * The page after an action, so the agent does not have to ask: all of it when
   * it is another page, else only the lines that are new or gone.
   */
  private async look(): Promise<Reply> {
    const { text: all } = await this.render(false, MOST_LOOKED_AT);
    const now = { page: await this.pageKey(), lines: all.split("\n") };
    const before = this.shown;
    this.shown = now;
    const changes = before?.page === now.page ? pageChanges(before.lines, now.lines) : null;
    if (!changes) {
      const part = firstLines(now.lines, LOOK_CHARS);
      return { snapshot: part.text, truncated: !part.all };
    }
    const added = firstLines(changes.added.map((line) => line.trim()), LOOK_CHARS);
    const gone = firstLines(changes.gone.slice(0, 12).map((line) => line.trim()), 1_500);
    return { added: added.text, truncated: !added.all, gone: gone.text, moreGone: Math.max(0, changes.gone.length - 12) };
  }

  private async get(args: Args): Promise<Reply> {
    const what = text(args.what);
    const selector = text(args.target);
    if (what === "url") return { value: await this.active.url() };
    if (what === "title") return { value: await this.active.title() };
    const named = byLine(selector);
    if (what === "count") return { value: (named ? await this.matching(named) : await this.active.query(selector, 1000)).length };
    const limit = Math.min(200_000, Math.max(100, Number(args.maxChars) || 24_000));
    const cut = (value: unknown): Reply => {
      if (typeof value !== "string") return { value };
      return value.length > limit ? { value: value.slice(0, limit), truncated: true } : { value };
    };
    if (what === "text" && !selector) return cut(await this.active.bodyText());
    if (!["text", "html", "value", "attr", "box"].includes(what)) {
      throw new BrowserError("usage", "usage: clipy browser get <text|html|value|attr|box|count|url|title> [@ref|selector] [attribute]");
    }
    const { found } = await this.find(selector, false);
    const d = await this.active.describe(found);
    const holdsText = d.editable && (what === "text" || what === "html");
    if (what === "value" || holdsText || (what === "attr" && text(args.name).toLowerCase() === "value")) {
      if (d.secret || classify({ type: "read" }, toTarget(d)).risk === "refuse") {
        throw new BrowserError("refused", "Clipy never reads a password or one-time-code field");
      }
    }
    if (what === "attr" && !text(args.name)) throw new BrowserError("usage", "usage: clipy browser get attr <@ref|selector> <attribute>");
    return cut(await this.active.read(found, what, text(args.name)));
  }

  private async screenshot(args: Args): Promise<Reply> {
    // Whoever asks for a picture wants the page's pictures in it.
    await this.active.loadedFully(5_000);
    const png = await this.active.screenshot({ format: "png", full: args.full === true, unrecorded: !this.recorder || Boolean(this.recordingResult || this.recordingProblem) });
    const given = text(args.path);
    const path = given ? resolve(text(args.cwd) || process.cwd(), given) : join(this.run.framesDir, `screenshot-${Date.now()}.png`);
    if (given && !/\.png$/i.test(path)) throw new BrowserError("usage", "screenshots are PNG files; give a path that ends in .png");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, png, { mode: 0o600 });
    return { path, sizeBytes: png.length, page: await this.page() };
  }

  private async wait(args: Args): Promise<Reply> {
    const timeout = Math.min(60_000, Math.max(100, Number(args.timeoutMs) || 15_000));
    const ms = Number(args.ms);
    if (Number.isFinite(ms) && args.ms !== undefined) {
      await sleep(Math.min(ms, 60_000));
      return { waitedMs: Math.min(ms, 60_000), page: await this.page() };
    }
    const selector = text(args.target);
    const words = text(args.text);
    const glob = text(args.url);
    const gone = args.gone === true;
    if (!selector && !words && !glob) {
      const loaded = await this.active.loadedFully(timeout);
      return { loaded, page: await this.page() };
    }
    const pattern = glob ? globToRegExp(glob) : null;
    const from = Date.now();
    for (;;) {
      let met = false;
      if (this.active.dialog) return { met: false, dialog: { type: this.active.dialog.type, message: flat(this.active.dialog.message, 300), next: DIALOG_ANSWER } };
      try {
        if (pattern) met = pattern.test(await this.active.url());
        else if (words) met = (await this.active.bodyText(gone)).toLowerCase().includes(words.toLowerCase());
        else {
          const ref = /^@?(e\d+)$/.exec(selector);
          const named = byLine(selector);
          const list = ref ? [(await this.find(selector)).found] : named ? await this.matching(named, gone) : await this.active.query(selector, gone ? MOST_MATCHES : 5);
          for (const found of list) if ((await this.active.describe(found)).visible) met = true;
        }
      } catch (error) {
        if (error instanceof BrowserError && ["bad_selector", "usage", "other_tab"].includes(error.code)) throw error;
        // Text that could not be read just now is not gone.
        met = gone && Boolean(words);
      }
      if (met !== gone) return { met: true, waitedMs: Date.now() - from, page: await this.page() };
      if (Date.now() - from >= timeout) {
        throw new BrowserError("timeout", `waited ${Math.round(timeout / 1000)} seconds and ${gone ? "it was still there" : "it did not appear"}`);
      }
      await sleep(200);
    }
  }

  /**
   * Looks for something that has to be true, waits a little for it, and writes
   * pass or fail into the run. `clipy qa` checks the same thing again.
   */
  private async check(args: Args): Promise<Reply> {
    const words = text(args.text);
    const url = text(args.url);
    const raw = text(args.target);
    const value = typeof args.value === "string" ? args.value : undefined;
    const gone = args.gone === true;
    const usable = args.usable === true;
    const fits = args.fits === true;
    if ([words, url, raw || args.on, fits].filter(Boolean).length !== 1 || ((value !== undefined || usable) && !raw && !args.on) || (gone && (usable || fits))) {
      throw new BrowserError("usage", "usage: clipy browser check <--text <words> | --url <pattern with *> | @ref|css [--value <text>] [--usable] | --fits> [--gone]");
    }
    if (this.active.dialog && !words) throw new BrowserError("dialog_open", `the page is asking: ${JSON.stringify(flat(this.active.dialog.message, 300))}; ${DIALOG_ANSWER}`);
    if (!this.active.dialog && !pageAllowed(await this.active.url())) throw new BrowserError("page_not_allowed", "this tab is not on a web page; open an http or https address");
    let on = args.on as Where | undefined;
    if (raw.startsWith("@")) {
      // A ref is what the agent saw; the script needs its role and name.
      const target = await this.find(raw);
      const ref = this.refs.get(raw.slice(1))!;
      on = (await this.active.describe(target.found).then((d) => this.whereIs(target, d)).catch(() => null)) ?? { role: ref.role, name: ref.name };
    } else if (byLine(raw)) {
      on = byLine(raw)!;
    } else if (raw) {
      on = { css: raw };
      const target = await this.find(raw, false).catch(() => null);
      if (target) on = (await this.active.describe(target.found).then((d) => this.whereIs(target, d)).catch(() => null)) ?? on;
    }
    const timeoutMs = Math.min(60_000, Math.max(100, Number(args.timeoutMs) || 5_000));
    const until = Date.now() + timeoutMs;
    const pattern = url ? globToRegExp(url) : null;
    let failure = "";
    for (;;) {
      // null: could not be read just now, which is neither there nor gone.
      let met: boolean | null = null;
      failure = "";
      try {
        if (this.active.dialog) {
          met = this.active.dialog.message.toLowerCase().includes(words.toLowerCase());
          if (!met) failure = `the page is asking: ${JSON.stringify(flat(this.active.dialog.message, 200))}`;
        } else if (pattern) {
          const now = await this.active.url();
          met = pattern.test(now);
          failure = `the address is ${flat(now.replace(/[?#].*$/u, ""), 200)}`;
        } else if (fits) {
          const over = await this.active.tooWide();
          const cut = over <= 1 ? await this.active.cutOff() : [];
          met = over <= 1 && !cut.length;
          failure = cut.length ? `this runs over the edge: ${JSON.stringify(flat(cut[0], 80))}` : `it is ${over} pixels wider`;
        } else if (words) {
          met = oneSpace(await this.active.bodyText(gone)).includes(oneSpace(words)) || oneSpace(await this.active.spokenText(gone)).includes(oneSpace(words));
        } else {
          const { found } = this.refs.get(text((await this.locate(on!, 0, false, gone)).ref).slice(1))!;
          const d = await this.active.describe(found);
          met = d.visible;
          if (met && value !== undefined) {
            if (d.secret || classify({ type: "read" }, toTarget(d)).risk === "refuse") throw new BrowserError("refused", "Clipy never reads a password or one-time-code field");
            met = (await this.active.fieldValue(found))?.trim() === value.trim();
            if (!met) failure = "it holds something else";
          }
          if (met && usable) {
            failure = await this.active.outOfReach(found);
            met = !failure;
          }
        }
      } catch (error) {
        const code = error instanceof BrowserError ? error.code : "";
        if (["bad_selector", "refused"].includes(code)) throw error;
        if (code === "not_found") met = false;
        else failure = error instanceof Error ? flat(error.message, 200) : "the page could not be read";
      }
      const passed = met !== null && met !== gone;
      if (passed || Date.now() >= until) {
        const what = checkWords({ text: words, url, on, value, gone, usable, fits });
        const step = this.run.step({
          action: { type: "check" }, target: null, ok: passed, verdict: passed ? "confirmed" : "failed",
          note: passed ? what : `expected that ${what}${failure ? `, but ${failure}` : ""}`, at: this.at(),
          replay: { do: "check", ...(words ? { text: words } : url ? { url } : fits ? { fits } : { on, ...(usable ? { usable } : {}) }), ...(value !== undefined ? { value } : {}), ...(gone ? { gone } : {}) },
        });
        if (this.recorder && !this.active.dialog) this.savePicture(step.n, await this.active.screenshot({ format: "jpeg" }).catch(() => null));
        if (!passed) throw new BrowserError("check_failed", `check failed: expected that ${what}${failure ? `, but ${failure}` : ""}`);
        return { passed: true, checked: what, step: step.n, page: await this.page() };
      }
      await sleep(200);
    }
  }

  // -------------------------------------------------------------------------
  // Using the page
  // -------------------------------------------------------------------------

  private async click(args: Args): Promise<Reply> {
    const button = args.button === "right" || args.button === "middle" ? args.button : "left";
    const count = args.double === true ? 2 : 1;
    const target = await this.find(text(args.target));
    return this.act({
      action: { type: "click", button, count },
      verb: button === "right" ? "Right-click" : count === 2 ? "Double-click" : "Click",
      target,
      pointer: true,
      replay: { do: "click", ...(button === "left" ? {} : { button }), ...(count === 2 ? { double: true } : {}) },
      parts: (d) => clickParts(d, button, count),
      check: (d) => {
        if (d.tag === "option") throw new BrowserError("wrong_command", "choose an option with `clipy browser select <the list> <option>`");
        if (d.tag === "iframe" || d.tag === "frame") throw new BrowserError("wrong_command", "that is a frame; click something inside it by its ref");
      },
      perform: async (_d, point) => this.active.clickAt(point!.x, point!.y, button, count),
    });
  }

  private async hover(args: Args): Promise<Reply> {
    const target = await this.find(text(args.target));
    return this.act({
      action: { type: "hover" }, verb: "Point at", target, pointer: true, replay: { do: "hover" },
      perform: async (_d, point) => this.active.hoverAt(point!.x, point!.y),
    });
  }

  private async type(args: Args, replace: boolean): Promise<Reply> {
    const value = typeof args.text === "string" ? args.text : "";
    if (!value && !replace) throw new BrowserError("usage", "usage: clipy browser type <@ref|selector> <text>");
    const target = await this.find(text(args.target));
    const action: ActAction = { type: "type", text: value };
    return this.act({
      action,
      verb: `Type ${[...value].length} character${[...value].length === 1 ? "" : "s"} into`,
      target,
      replay: { do: replace ? "fill" : "type", text: value },
      parts: (d) => {
        // Text goes in as text, so a line break in a field that takes them
        // makes a new line and never presses Return.
        const judged: ActAction = d.multiline ? { type: "type", text: value.replace(/\r?\n/g, " ") } : action;
        return [{ action: judged, target: toTarget(d) }];
      },
      check: (d) => {
        const settable = d.tag === "input" && !["checkbox", "radio", "file", "button", "submit", "reset", "image", "hidden"].includes(d.type);
        if (!d.editable && !settable) throw new BrowserError("wrong_command", "that is not a field; use click or select");
        if (d.disabled || d.readOnly) throw new BrowserError("disabled", "that field cannot be changed");
        if (!d.multiline && /[\r\n]/.test(value)) throw new BrowserError("usage", "that field takes one line; send Return with `clipy browser press Enter`");
      },
      perform: async (d) => {
        const special = d!.tag === "input" && ["date", "time", "datetime-local", "month", "week", "color", "range"].includes(d!.type);
        if (special) {
          await this.active.setValue(target.found, value);
        } else {
          await this.active.focus(target.found, replace);
          // An app can move the focus on its own; text must not land elsewhere.
          const now = await this.active.focused();
          if (!now || now.backendNodeId !== target.found.backendNodeId) {
            throw new BrowserError("focus_moved", "the page moved the cursor to another field, so nothing was typed");
          }
          if (value) await this.active.insertText(target.found, value);
          else if (replace) await this.active.key(keyEvent({ mods: [], key: "delete" })!, target.found.frame.sessionId);
        }
        const holds = await this.active.fieldValue(target.found).catch(() => undefined);
        // Formatted fields (phone numbers) differ on purpose, so this is a hint, not a failure.
        if (typeof holds !== "string") return;
        const took = replace ? holds.trim() === value.trim() : holds.includes(value);
        if (took) return { verdict: "confirmed" };
        return { verdict: "partial", fieldNow: this.hideValue(toTarget(d!), holds) ? "(hidden)" : flat(holds, 200) };
      },
    });
  }

  private async press(args: Args): Promise<Reply> {
    const asked = text(args.key);
    // A chord is read without regard to case, so a capital says so itself.
    const raw = /^\p{Lu}$/u.test(asked.trim()) ? `Shift+${asked.trim()}` : asked;
    const chord = parseKeys(raw);
    const event = chord ? keyEvent(chord) : null;
    if (!chord || !event) throw new BrowserError("usage", `unknown key ${JSON.stringify(flat(raw, 30))}; try Enter, Tab, Escape, ArrowDown, PageDown, Control+a`);
    // The clipboard is the person's. What is on it is not the agent's to use.
    if ((chord.key === "v" && chord.mods.some((m) => m === "ctrl" || m === "cmd" || m === "super")) || (chord.key === "insert" && chord.mods.includes("shift"))) {
      throw new BrowserError("refused", "Clipy browser does not paste the person's clipboard; type the text with `clipy browser fill`");
    }
    let target: Target | undefined;
    if (text(args.target)) {
      target = await this.find(text(args.target));
      await this.active.focus(target.found, false);
    }
    const focused = await this.active.focused();
    if (target && focused?.backendNodeId !== target.found.backendNodeId) throw new BrowserError("focus_moved", "that element does not take the keyboard");
    target ??= focused ? { found: focused, seen: null } : undefined;
    const action: ActAction = { type: "key", keys: raw };
    return this.act({
      action,
      verb: `Press ${oneLine(raw, 30)} on`,
      target,
      place: null,
      replay: { do: "press", key: raw },
      parts: async (d) => {
        const parts: Judged[] = [{ action, target: toTarget(d) }];
        // Return in a form field presses the form's button.
        if (chord.key === "enter" && !chord.mods.length && d.inForm && d.editable && !d.multiline) {
          const button = await this.active.defaultButton(target!.found);
          if (button) parts.push(...clickParts(await this.active.describe(button), "left", 1));
        }
        return parts;
      },
      perform: async () => {
        if (target) {
          const now = await this.active.focused();
          if (now?.backendNodeId !== target.found.backendNodeId) throw new BrowserError("focus_moved", "the page moved the cursor, so the key was not pressed");
        }
        await this.active.key(event, target?.found.frame.sessionId);
      },
    });
  }

  private async select(args: Args): Promise<Reply> {
    const wanted = (Array.isArray(args.values) ? args.values : [args.values]).map((v) => text(v)).filter(Boolean);
    if (!wanted.length) throw new BrowserError("usage", "usage: clipy browser select <@ref|selector> <option> [option ...]");
    const target = await this.find(text(args.target));
    const options = await this.active.options(target.found).catch(() => null);
    if (!options) throw new BrowserError("wrong_command", "that is not a plain list; open it with click and click the option");
    const optionFor = (want: string) => {
      const byValue = options.findIndex((o) => o.value === want);
      return byValue >= 0 ? byValue : options.findIndex((o) => o.label.trim().toLowerCase() === want.trim().toLowerCase());
    };
    const indexes = wanted.map((want) => {
      const at = optionFor(want);
      if (at < 0) throw new BrowserError("no_option", `there is no option ${JSON.stringify(flat(want, 60))}; it has: ${options.slice(0, 30).map((o) => flat(o.label, 40)).join(", ")}`);
      if (options[at].disabled) throw new BrowserError("disabled", `the option ${JSON.stringify(flat(want, 60))} is disabled`);
      return at;
    });
    const labels = indexes.map((i) => options[i].label);
    const action: ActAction = { type: "select", value: labels.join(", ") };
    return this.act({
      action,
      verb: `Choose "${oneLine(labels.join(", "), 80)}" in`,
      target,
      check: (d) => {
        if (d.disabled) throw new BrowserError("disabled", "that list is disabled");
      },
      log: `Chose ${labels.join(", ")}`,
      // The label reads best; two options can share one, and then it is the value.
      replay: { do: "select", options: indexes.map((i) => (optionFor(options[i].label) === i ? options[i].label : options[i].value)) },
      perform: async () => {
        // The list can be rebuilt between the look and the choice.
        const now = await this.active.options(target.found);
        if (indexes.some((i) => now?.[i]?.label !== options[i].label)) throw this.changed("the list you saw", "a different list");
        const selected = await this.active.selectOptions(target.found, indexes);
        return { verdict: selected?.length === new Set(indexes).size ? "confirmed" : "partial", selected };
      },
    });
  }

  private async scroll(args: Args): Promise<Reply> {
    const direction = text(args.direction) || "down";
    const amount = Math.min(20_000, Math.max(1, Number(args.amount) || 600));
    const delta = { down: [0, amount], up: [0, -amount], right: [amount, 0], left: [-amount, 0] }[direction];
    if (!delta) throw new BrowserError("usage", "usage: clipy browser scroll [up|down|left|right] [pixels] [--in <@ref|selector>]");
    const target = text(args.target) ? await this.find(text(args.target), false) : undefined;
    const middle = await this.active.viewport().then((v) => ({ x: v.width / 2, y: v.height / 2 }));
    let at = middle;
    return this.act({
      action: { type: "scroll" },
      verb: `Scroll ${direction}`,
      target,
      place: { url: await this.active.url(), title: await this.active.title() },
      log: `${direction} ${amount} pixels`,
      replay: { do: "scroll", direction, amount },
      perform: async () => {
        if (target) at = await this.active.clickPoint(target.found).catch(() => middle);
        await this.active.scrollAt(at.x, at.y, delta[0], delta[1]);
        await sleep(200);
      },
    });
  }

  // -------------------------------------------------------------------------
  // The person signs in
  // -------------------------------------------------------------------------

  /**
   * Hands the window to the person. It comes forward (the one time it does),
   * recording and pictures stop, and the agent can do nothing until the sign-in
   * fields have gone, or the time is up.
   */
  private async signin(args: Args): Promise<Reply> {
    if (this.mode !== "background") throw new BrowserError("preview", "preview mode does not open sign-in pages");
    if (text(args.url)) await this.goto(text(args.url), false);
    if (args.ifNeeded === true) {
      // A repeated run: this Chrome may still be signed in from the last time.
      const until = Date.now() + 5_000;
      let fields = await this.active.signinFields();
      for (; !fields && Date.now() < until; fields = await this.active.signinFields().catch(() => 0)) await sleep(250);
      if (!fields) return { signedIn: true, already: true, page: await this.page() };
      if (args.unattended === true) throw new BrowserError("nobody_to_ask", "this step needs the person to sign in, and nobody is here to do it. Run it once with the person, in the same --instance: this Chrome stays signed in");
    }
    const timeout = Math.min(900_000, Math.max(5_000, Number(args.timeoutMs) || 300_000));
    const tab = this.active;
    const from = Date.now();
    this.personHasIt = true;
    await this.recorder?.pause();
    let sawField = false;
    let clearSince = 0;
    let done = false;
    try {
      await tab.fitWindow(true);
      await raiseTabForPerson(this.chrome.pid, this.chrome.port, tab.targetId, this.opts.platform ?? process.platform);
      while (Date.now() - from < timeout && !this.gone && !tab.closed && !this.interrupted.signal.aborted) {
        const fields = await tab.signinFields().catch(() => -1);
        if (fields > 0) {
          sawField = true;
          clearSince = 0;
        } else if (fields === 0 && sawField) {
          clearSince ||= Date.now();
          if (Date.now() - clearSince >= 3000) {
            done = true;
            break;
          }
        }
        await sleep(400);
      }
    } finally {
      this.waitedMs += Date.now() - from;
      this.personHasIt = false;
      if (!tab.closed && !this.gone) {
        await tab.fitWindow(false);
        await this.stepBack(tab.targetId).catch(() => {});
      }
      await this.recorder?.resume();
    }
    if (done) {
      this.run.step({ action: { type: "note" }, ok: true, verdict: "note", note: "The person signed in. That part was not recorded.", at: this.at(), replay: { do: "signin" } });
    } else this.run.note("The person was asked to sign in. That part was not recorded.", this.at());
    if (!done) {
      if (!tab.closed && !this.gone) await tab.use();
      throw new BrowserError(
        "signin_unfinished",
        sawField
          ? "the sign-in fields are still on the page. Ask the person whether they want to finish, then run `clipy browser signin` again"
          : "no password field appeared, so Clipy cannot tell whether the person signed in. Take a snapshot to see where the page is",
      );
    }
    return { signedIn: true, page: await this.page() };
  }

  // -------------------------------------------------------------------------
  // Notes and the end
  // -------------------------------------------------------------------------

  private note(words: string): Reply {
    if (!words) throw new BrowserError("usage", 'usage: clipy browser note "<what you saw>"');
    const step = this.run.note(words, this.at());
    return { step: step.n, atMs: step.tMs };
  }

  private async status(): Promise<Reply> {
    return {
      runId: this.run.id, runDir: this.run.dir, instance: instanceName(this.where), mode: this.mode,
      recording: Boolean(this.recorder) && !this.recordingResult && !this.recorder?.problem,
      ...(this.recorder?.problem ? { recordingProblem: this.recorder.problem } : {}),
      actionsLeft: this.limits.actions - this.actions, secondsLeft: Math.max(0, Math.round(this.remainingMs() / 1000)),
      ...(this.personHasIt ? { personSigningIn: true } : {}),
      ...(this.gone ? { gone: this.gone } : await this.page().then((page) => ({ page }))),
    };
  }

  private async stopRecording(): Promise<void> {
    if (!this.recorder || this.recordingResult || this.recordingProblem) return;
    this.recordingResult = await this.recorder.stop();
    this.recordingProblem = this.recordingResult ? null : this.recorder.problem;
    this.run.setVideo(this.recordingResult?.path ?? null);
  }

  /**
   * Stops the recording, closes this session's tabs that hold nothing to lose,
   * and writes the run down. Closing any other tab is the person's to allow, so
   * it stays open for them.
   */
  private async end(status: "done" | "stopped", summary: string): Promise<Reply> {
    await this.stopRecording();
    this.ended = true;
    this.focusGuard.stop();
    let leftOpen = 0;
    if (!this.gone) {
      await this.adopting;
      const closed = await Promise.all(this.tabs.map((tab) => (this.opts.closeTabs ? tab.close().then(() => true) : tab.leave())));
      leftOpen = this.gone ? 0 : closed.filter((yes) => !yes).length;
      for (const tab of this.tabs) tab.detach();
    }
    this.run.finish(this.gone && status === "done" ? "failed" : status, summary || undefined);
    if (this.clock) clearInterval(this.clock);
    this.conn.close();
    this.release();
    this.onEnd();
    return {
      runId: this.run.id,
      runDir: this.run.dir,
      title: this.run.file.title,
      steps: this.run.steps.length,
      tabsLeftOpen: leftOpen,
      recording: this.recordingResult
        ? { path: this.recordingResult.path, durationSeconds: Math.round(this.recordingResult.durationMs / 100) / 10, sizeBytes: this.recordingResult.sizeBytes }
        : null,
      ...(this.recordingResult ? {} : { noRecording: this.opts.record === false ? "recording was turned off" : this.recordingProblem ?? "nothing was recorded" }),
    };
  }

  get isEnded(): boolean {
    return this.ended;
  }
}

/** An address pattern, where * matches anything. */
function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

const oneSpace = (s: string) => s.replace(/\s+/gu, " ").trim().toLowerCase();

/** Looked through when a script names a control without its role. */
/** The most elements looked at for one CSS selector. */
const MOST_MATCHES = 500;
/** `button "Save"`: a control as a snapshot shows it, without its ref. */
const NAMED = /^([a-z]+) "([^"]*)"$/u;
const byLine = (raw: string): Where | null => {
  const line = NAMED.exec(raw.trim());
  return line && NAMED_ROLES.includes(line[1]) ? { role: line[1], name: line[2] } : null;
};
/** How long a control that was named ahead has to turn up. */
const TURN_UP_MS = 5_000;
/** An answer with the page in it stays this short; `snapshot` gives more. */
const LOOK_CHARS = 16_000;
const MOST_LOOKED_AT = 200_000;
const NAMED_ROLES = ["button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "tab", "menuitem", "option", "listbox", "spinbutton", "slider", "heading", CLICKABLE];

/** What leaves the page's own state alone. */
const UNTOUCHING = new Set<ActAction["type"]>(["hover", "scroll", "navigate", "close"]);

/** For the person, after a session ended. */
export function leftOpen(ended: Reply): string | null {
  const n = Number(ended.tabsLeftOpen) || 0;
  if (!n) return null;
  return `${n === 1 ? "1 tab is" : `${n} tabs are`} still open in Chrome for Clipy, because something was done there that may not be saved. Close ${n === 1 ? "it" : "them"} when you are ready.`;
}

function describeShort(d: Described): string {
  return `${d.role || d.tag} "${flat(d.name || d.names[0] || "", 60)}"${d.disabled ? " (disabled)" : ""}`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

export interface SessionFile {
  pid: number;
  startedAt: string;
  /** Absent when the MCP server holds the session: it cannot be reached from a shell. */
  port?: number;
  token?: string;
}

export function readSessionFile(where: ChromeHome): SessionFile | null {
  try {
    const parsed = JSON.parse(readFileSync(browserSessionFile(where), "utf8")) as SessionFile;
    return Number.isInteger(parsed.pid) && parsed.pid > 0 && processExists(parsed.pid) ? parsed : null;
  } catch {
    return null;
  }
}

/** One session per instance: two agents in one profile would share its sign-ins and its limits. */
function claimSession(where: ChromeHome, endpoint?: { port: number; token: string }): () => void {
  const path = browserSessionFile(where);
  mkdirSync(chromeForClipyDir(where), { recursive: true });
  const mine: SessionFile = { pid: process.pid, startedAt: new Date().toISOString(), ...endpoint };
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, JSON.stringify(mine), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (readSessionFile(where) || attempt > 2) {
        throw new BrowserError("busy", `a Clipy browser session is already running in the ${instanceName(where)} instance; finish it, or use --instance <name> for another one`);
      }
      rmSync(path, { force: true });
    }
  }
  return () => {
    if (readSessionFile(where)?.pid === process.pid) rmSync(path, { force: true });
  };
}
