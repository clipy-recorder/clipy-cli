/**
 * One tab of a Clipy browser session, over raw CDP: its frames (cross-origin
 * ones live in sessions of their own), its elements, its dialogs, and real
 * input events sent to the page. Nothing here touches the operating system's
 * pointer or keyboard, and nothing brings the window forward.
 *
 * This file only knows how to find and touch things. Whether something may be
 * touched is decided in session.ts, before any of the methods that act.
 */

import { CUT_WORDS } from "./cutWords.js";
import type { CdpConnection, CdpEvent } from "../cdpClient.js";
import {
  ACTIVE, CHANGES, CONTROL_OF, DEFAULT_BUTTON, DESCRIBE, FIELD_VALUE, FOCUS_AND_SELECT, HAND_ELEMENTS, OPTIONS, QUERY_ALL, READ,
  RECEIVES, SELECT_OPTIONS, SET_VALUE, SIGNIN_FIELDS,
} from "./inject.js";
import { classify, type ActTarget } from "../act/safety.js";
import { toTarget } from "./gate.js";
import type { KeyEvent } from "./keys.js";
import {
  axName, axProp, axRole, axState, flat, renderSnapshot, type AxNode, type FrameTree, type Rendered, type RenderOptions,
} from "./snapshot.js";

type Json = Record<string, unknown>;

/** A failure the agent can do something about. `code` is stable. */
export class BrowserError extends Error {
  /** The page was not ready for it: nothing was done and nobody was asked, so it can be tried again. */
  notYet = false;

  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface Frame {
  id: string;
  loaderId: string;
  url: string;
  /** The CDP session its elements are reached through. */
  sessionId: string;
  parent: Frame | null;
}

/** An element found in a frame. backendNodeId stays valid while the document does. */
export interface Found {
  frame: Frame;
  backendNodeId: number;
}

/** What DESCRIBE returns, plus the accessibility role and name. */
export interface Described {
  role: string;
  name: string;
  /** Which way a checkbox, switch or toggle button is set, or empty. */
  state: string;
  tag: string;
  type: string;
  names: string[];
  password: boolean;
  secret: boolean;
  editable: boolean;
  multiline: boolean;
  control: boolean;
  pointer: boolean;
  disabled: boolean;
  readOnly: boolean;
  visible: boolean;
  href: string;
  download: boolean;
  submits: boolean;
  inForm: boolean;
  dialog: string;
  connected: boolean;
  url: string;
  title: string;
}

export interface PageDialog {
  type: string;
  message: string;
  url: string;
}

interface DomNode {
  backendNodeId: number;
  pseudoType?: string;
  pseudoElements?: DomNode[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

/** The role QA scripts give a plain element that acts on a click. */
export const CLICKABLE = "clickable";
const WORLD = "clipy-browser";
/** How big the page is, and whether it believes it is on a phone or tablet. */
export interface Screen {
  width: number;
  height: number;
  mobile?: boolean;
}
const VIEWPORT: Screen = { width: 1280, height: 720 };
/** The least a command waits after it, so what it sets off has started. */
const LEAD_MS = 80;
/** This long without a change, and the page has settled. */
const QUIET_MS = 80;
/** A page that moves all the time is not waited out. */
const MOST_RESTLESS_MS = 600;
/** Data that takes longer than this is held open on purpose, or too slow to wait for. */
const LONGEST_ANSWER_MS = 2_500;
/** The same for data from another website, which is mostly counters and advertising. */
const LONGEST_OTHER_ANSWER_MS = 500;
/** The longest wait once the page can be read, whatever it still does. */
const MOST_AFTER_READABLE_MS = 5_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Tab {
  private readonly frameSessions = new Set<string>();
  private readonly worlds = new Map<string, Promise<number>>();
  /** Frames whose pictures, scripts or frames are still coming. */
  private readonly loading = new Set<string>();
  /** The page's own document is here and can be read, whatever else is still coming. */
  private readable = true;
  private mainFrame: string;
  /** Data the page asked for and has not got yet, and when it asked. */
  private readonly asking = new Map<string, { at: number; what: string; patience: number }>();
  /** Requests that took too long, by id. While one is open (a chat, a ticker), more of the same are not waited for. */
  private readonly heldOpen = new Map<string, string>();
  private readonly off: () => void;
  dialog: PageDialog | null = null;
  /** Alerts have one answer, so they are closed at once and reported here. */
  readonly alerts: string[] = [];
  fileChooser = false;
  closed = false;
  crashed = false;
  onDialog: (() => void) | null = null;

  private constructor(
    private readonly conn: CdpConnection,
    readonly id: string,
    readonly targetId: string,
    readonly sessionId: string,
    private readonly screen: Screen,
  ) {
    this.mainFrame = targetId;
    this.off = conn.onEvent((event) => this.onEvent(event));
  }

  static async attach(conn: CdpConnection, id: string, targetId: string, screen: Screen = VIEWPORT): Promise<Tab> {
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const tab = new Tab(conn, id, targetId, sessionId, screen);
    try {
      await tab.prepare(sessionId, true);
    } catch (error) {
      // A tab that opened with a dialog on top answers nothing until it is closed.
      if (!tab.dialog) throw error;
    }
    return tab;
  }

  /** The page is always this size for the agent and the video; the person gets
   *  it at the size of their window. */
  async fitWindow(fit: boolean): Promise<void> {
    await (fit
      ? this.conn.send("Emulation.clearDeviceMetricsOverride", {}, this.sessionId, 5_000)
      : this.conn.send(
          "Emulation.setDeviceMetricsOverride",
          // Twice the points on a phone, or its small picture cannot be read in the video.
          { width: this.screen.width, height: this.screen.height, deviceScaleFactor: this.screen.mobile ? 2 : 0, mobile: this.screen.mobile === true },
          this.sessionId,
          5_000,
        )
    ).catch(() => {});
  }

  /**
   * Tells the site it is on a phone, the way a phone does: touch, no hover and
   * a phone's user agent. It is still Chrome on this computer, not a device.
   */
  private async actMobile(): Promise<void> {
    const { product } = await this.conn.send<{ product: string }>("Browser.getVersion", {}, undefined, 5_000);
    const major = /\/(\d+)/u.exec(product)?.[1] ?? "120";
    const brands = [{ brand: "Chromium", version: major }, { brand: "Google Chrome", version: major }];
    await this.conn.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, this.sessionId, 5_000);
    await this.conn.send(
      "Emulation.setUserAgentOverride",
      {
        userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0${this.screen.width < 600 ? " Mobile" : ""} Safari/537.36`,
        userAgentMetadata: { brands, platform: "Android", platformVersion: "14.0.0", architecture: "", model: "", mobile: this.screen.width < 600 },
      },
      this.sessionId,
      5_000,
    );
  }

  private async prepare(sessionId: string, top: boolean): Promise<void> {
    const send = (method: string, params: Json = {}) => this.conn.send(method, params, sessionId, 10_000);
    await send("Page.enable");
    await send("DOM.enable");
    // Cross-origin frames come as sessions of their own.
    await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    // The page keeps drawing and thinks it is focused while its window is not.
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    // A file picker is a window of the operating system. It never opens.
    await send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});
    if (!top) return;
    await send("Overlay.enable").catch(() => {});
    // Only to know when data an action asked for has come. Nothing of it is kept.
    await send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }).catch(() => {});
    if (this.screen.mobile) await this.actMobile();
    await this.fitWindow(false);
  }

  private onEvent(event: CdpEvent): void {
    const mine = event.sessionId === this.sessionId || (event.sessionId !== undefined && this.frameSessions.has(event.sessionId));
    if (event.method === "Target.targetDestroyed" && event.params.targetId === this.targetId) this.closed = true;
    if (event.method === "Target.targetCrashed" && event.params.targetId === this.targetId) this.crashed = true;
    if (!mine) return;
    const params = event.params as Json;
    switch (event.method) {
      case "Target.attachedToTarget": {
        const info = params.targetInfo as { type?: string } | undefined;
        const child = params.sessionId as string;
        if (info?.type !== "iframe") return;
        this.frameSessions.add(child);
        void this.prepare(child, false).catch(() => {});
        return;
      }
      case "Target.detachedFromTarget":
        this.frameSessions.delete(params.sessionId as string);
        return;
      case "Page.frameStartedLoading":
        this.loading.add(params.frameId as string);
        if (params.frameId === this.mainFrame) this.readable = false;
        return;
      case "Page.frameStoppedLoading":
      case "Page.frameDetached":
        this.loading.delete(params.frameId as string);
        if (params.frameId === this.mainFrame) this.readable = true;
        return;
      case "Page.frameNavigated": {
        const frame = params.frame as { id: string; parentId?: string };
        if (frame.parentId !== undefined || event.sessionId !== this.sessionId) return;
        this.mainFrame = frame.id;
        // What the page before it asked for is nobody's any more.
        this.asking.clear();
        this.heldOpen.clear();
        return;
      }
      case "Page.domContentEventFired":
        if (event.sessionId === this.sessionId) this.readable = true;
        return;
      case "Network.requestWillBeSent": {
        if (params.type !== "XHR" && params.type !== "Fetch") return;
        const what = String((params.request as { url?: string } | undefined)?.url ?? "").replace(/[?#].*$/u, "");
        const own = siteOf(what) === siteOf(String(params.documentURL ?? ""));
        this.asking.set(params.requestId as string, { at: Date.now(), what, patience: own ? LONGEST_ANSWER_MS : LONGEST_OTHER_ANSWER_MS });
        return;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed":
        this.asking.delete(params.requestId as string);
        this.heldOpen.delete(params.requestId as string);
        return;
      case "Page.javascriptDialogOpening": {
        const dialog = { type: String(params.type), message: String(params.message ?? ""), url: String(params.url ?? "") };
        if (dialog.type === "alert") {
          this.alerts.push(flat(dialog.message, 400));
          void this.conn.send("Page.handleJavaScriptDialog", { accept: true }, event.sessionId, 5_000).catch(() => {});
          return;
        }
        this.dialog = dialog;
        this.dialogSession = event.sessionId ?? this.sessionId;
        this.onDialog?.();
        return;
      }
      case "Page.javascriptDialogClosed":
        this.dialog = null;
        return;
      case "Page.fileChooserOpened":
        this.fileChooser = true;
        return;
    }
  }

  private dialogSession = "";

  detach(): void {
    this.off();
  }

  /** Runs `work`, but does not wait past a dialog: the page is frozen behind it. */
  async untilDialog<T>(work: Promise<T>): Promise<T | undefined> {
    if (this.dialog) return undefined;
    let done: () => void = () => {};
    const opened = new Promise<undefined>((resolve) => {
      done = () => resolve(undefined);
    });
    this.onDialog = done;
    work.catch(() => {});
    try {
      return await Promise.race([work, opened]);
    } finally {
      this.onDialog = null;
    }
  }

  async answerDialog(accept: boolean, text?: string): Promise<void> {
    await this.conn.send(
      "Page.handleJavaScriptDialog",
      { accept, ...(text !== undefined ? { promptText: text } : {}) },
      this.dialogSession || this.sessionId,
      10_000,
    );
    this.dialog = null;
  }

  // -------------------------------------------------------------------------
  // Frames and script
  // -------------------------------------------------------------------------

  async frames(): Promise<Frame[]> {
    interface Tree { frame: { id: string; loaderId: string; url: string; urlFragment?: string }; childFrames?: Tree[] }
    const out: Frame[] = [];
    const walk = (tree: Tree, sessionId: string, parent: Frame | null) => {
      const frame: Frame = {
        id: tree.frame.id,
        loaderId: tree.frame.loaderId,
        url: tree.frame.url + (tree.frame.urlFragment ?? ""),
        sessionId,
        parent,
      };
      out.push(frame);
      for (const child of tree.childFrames ?? []) walk(child, sessionId, frame);
    };
    const { frameTree } = await this.conn.send<{ frameTree: Tree }>("Page.getFrameTree", {}, this.sessionId, 10_000);
    walk(frameTree, this.sessionId, null);
    const rest = await Promise.all(
      [...this.frameSessions].map(async (sessionId) => {
        try {
          const res = await this.conn.send<{ frameTree: Tree }>("Page.getFrameTree", {}, sessionId, 5_000);
          return { sessionId, tree: res.frameTree };
        } catch {
          return null; // gone since
        }
      }),
    );
    for (const one of rest) if (one && !out.some((f) => f.id === one.tree.frame.id)) walk(one.tree, one.sessionId, null);
    // A frame session does not say which frame holds it; its owner element does.
    for (const frame of out) {
      if (frame.parent || frame === out[0]) continue;
      frame.parent = (await this.owner(frame, out))?.frame ?? null;
    }
    return out;
  }

  /** The iframe element that holds `frame`, in the frame around it. */
  private async owner(frame: Frame, all: Frame[]): Promise<Found | null> {
    if (frame === all[0]) return null;
    const candidates = frame.parent ? [frame.parent] : all.filter((f) => f !== frame);
    for (const parent of candidates) {
      try {
        const res = await this.conn.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: frame.id }, parent.sessionId, 5_000);
        // The owner is somewhere in this session; find which of its frames.
        const inSession = all.filter((f) => f.sessionId === parent.sessionId && f !== frame);
        for (const holder of frame.parent ? [frame.parent] : inSession) {
          if (await this.belongs(res.backendNodeId, holder)) return { frame: holder, backendNodeId: res.backendNodeId };
        }
      } catch {
        // not in this session
      }
    }
    return null;
  }

  private async belongs(backendNodeId: number, frame: Frame): Promise<boolean> {
    try {
      const objectId = await this.objectFor({ frame, backendNodeId });
      const ok = await this.callOn<boolean>(objectId, frame.sessionId, "function() { return this.ownerDocument === document; }");
      return ok === true;
    } catch {
      return false;
    }
  }

  private world(frame: Frame): Promise<number> {
    const key = `${frame.sessionId}:${frame.id}:${frame.loaderId}`;
    let world = this.worlds.get(key);
    if (!world) {
      world = this.conn
        .send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frame.id, worldName: WORLD }, frame.sessionId, 10_000)
        .then((res) => res.executionContextId);
      this.worlds.set(key, world);
      world.catch(() => this.worlds.delete(key));
    }
    return world;
  }

  private unwrap<T>(res: { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } }): T {
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "the page refused");
    return res.result?.value as T;
  }

  /** Calls a function (as source) in the frame's isolated world. */
  async inFrame<T>(frame: Frame, fn: string, args: unknown[] = []): Promise<T> {
    const res = await this.conn.send<Parameters<Tab["unwrap"]>[0]>(
      "Runtime.callFunctionOn",
      { functionDeclaration: fn, executionContextId: await this.world(frame), arguments: args.map((value) => ({ value })), returnByValue: true },
      frame.sessionId,
      15_000,
    );
    return this.unwrap<T>(res);
  }

  /** The same, for functions that return an element or a list of them. */
  private async elementsFrom(frame: Frame, fn: string, args: unknown[] = []): Promise<number[]> {
    const res = await this.conn.send<{ result: { objectId?: string; subtype?: string }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
      "Runtime.callFunctionOn",
      { functionDeclaration: fn, executionContextId: await this.world(frame), arguments: args.map((value) => ({ value })) },
      frame.sessionId,
      15_000,
    );
    if (res.exceptionDetails) this.unwrap({ exceptionDetails: res.exceptionDetails });
    if (!res.result.objectId) return [];
    if (res.result.subtype === "node") return [await this.backendOf(res.result.objectId, frame.sessionId)];
    const props = await this.conn.send<{ result: Array<{ name: string; value?: { objectId?: string; subtype?: string } }> }>(
      "Runtime.getProperties",
      { objectId: res.result.objectId, ownProperties: true },
      frame.sessionId,
      15_000,
    );
    const nodes = props.result.filter((p) => /^\d+$/.test(p.name) && p.value?.subtype === "node" && p.value.objectId);
    return Promise.all(nodes.map((p) => this.backendOf(p.value!.objectId!, frame.sessionId)));
  }

  private async backendOf(objectId: string, sessionId: string): Promise<number> {
    const { node } = await this.conn.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId }, sessionId, 10_000);
    return node.backendNodeId;
  }

  private async objectFor(found: Found): Promise<string> {
    const { object } = await this.conn.send<{ object: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId: found.backendNodeId, executionContextId: await this.world(found.frame) },
      found.frame.sessionId,
      10_000,
    );
    if (!object.objectId) throw new Error("the element is gone");
    return object.objectId;
  }

  private async callOn<T>(objectId: string, sessionId: string, fn: string, args: Array<{ value?: unknown; objectId?: string }> = []): Promise<T> {
    const res = await this.conn.send<Parameters<Tab["unwrap"]>[0]>(
      "Runtime.callFunctionOn",
      { functionDeclaration: fn, objectId, arguments: args, returnByValue: true },
      sessionId,
      15_000,
    );
    return this.unwrap<T>(res);
  }

  private async call<T>(found: Found, fn: string, ...args: unknown[]): Promise<T> {
    return this.callOn<T>(await this.objectFor(found), found.frame.sessionId, fn, args.map((value) => ({ value })));
  }

  // -------------------------------------------------------------------------
  // Finding and reading
  // -------------------------------------------------------------------------

  async url(): Promise<string> {
    const { targetInfo } = await this.conn.send<{ targetInfo: { url: string } }>("Target.getTargetInfo", { targetId: this.targetId }, undefined, 5_000);
    return targetInfo.url;
  }

  async title(): Promise<string> {
    const { targetInfo } = await this.conn.send<{ targetInfo: { title: string } }>("Target.getTargetInfo", { targetId: this.targetId }, undefined, 5_000);
    return flat(targetInfo.title, 200);
  }

  async snapshot(options: RenderOptions, ref: (found: Found, role: string, name: string, state: string) => string): Promise<Rendered> {
    const frames = await this.frames();
    const trees = new Map<string, FrameTree>();
    await Promise.all(
      frames.map(async (frame) => {
        try {
          const [{ nodes }, handIds] = await Promise.all([
            this.conn.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: frame.id }, frame.sessionId, 20_000),
            this.elementsFrom(frame, HAND_ELEMENTS, [200]).catch(() => [] as number[]),
          ]);
          const hands = new Map<number, string>();
          const secrets = new Set<number>();
          const fields = new Map<number, ActTarget>();
          const writing = new Set(nodes.filter((node) => axProp(node, "editable")).map((node) => node.nodeId));
          await Promise.all([
            ...handIds.map(async (backendNodeId) => {
              const info = await this.call<{ names: string[] }>({ frame, backendNodeId }, DESCRIBE).catch(() => null);
              hands.set(backendNodeId, info?.names[0] ?? "");
            }),
            ...nodes
              .filter((node) => node.backendDOMNodeId !== undefined && (["textbox", "searchbox", "spinbutton", "combobox"].includes(axRole(node)) || (writing.has(node.nodeId) && !writing.has(node.parentId ?? ""))))
              .map(async (node) => {
                const id = node.backendDOMNodeId!;
                const info = await this.call<Omit<Described, "role" | "name" | "state">>({ frame, backendNodeId: id }, DESCRIBE).catch(() => null);
                // Judged by every name it has, like `get value`. Unreadable counts as secret.
                const field = info && toTarget({ ...info, role: axRole(node), name: axName(node), state: "" });
                if (!field || classify({ type: "read" }, field).risk === "refuse") secrets.add(id);
                else fields.set(id, field);
              }),
          ]);
          trees.set(frame.id, {
            nodes, hands, secrets, fields, url: frame.url, children: new Map(),
            ref: (backendNodeId, role, name, state) => ref({ frame, backendNodeId }, role, name, state),
          });
        } catch (error) {
          if (frame === frames[0]) throw error;
        }
      }),
    );
    for (const frame of frames) {
      const tree = trees.get(frame.id);
      if (!tree || !frame.parent) continue;
      const owner = await this.owner(frame, frames);
      if (owner) trees.get(owner.frame.id)?.children.set(owner.backendNodeId, tree);
    }
    return renderSnapshot(trees.get(frames[0].id)!, options);
  }

  /** Elements a CSS selector matches, in every frame, main one first. */
  async query(selector: string, limit = 5, whole = false): Promise<Found[]> {
    const out: Found[] = [];
    for (const frame of await this.frames()) {
      let ids: number[];
      try {
        ids = await this.elementsFrom(frame, QUERY_ALL, [selector, limit]);
      } catch (error) {
        if (/not a valid selector/i.test(message(error))) throw new BrowserError("bad_selector", `not a valid CSS selector: ${flat(selector, 120)}`);
        if (!frame.parent || whole) throw error;
        continue;
      }
      for (const backendNodeId of ids) if (out.length < limit) out.push({ frame, backendNodeId });
    }
    return out;
  }

  /** The control an element belongs to: the button around a label's text. */
  /**
   * Everything of one role on the page, in reading order, with its accessible
   * name. "clickable" is a plain element that acts on a click, named by its text.
   */
  async byRole(role: string, whole = false): Promise<Array<{ found: Found; name: string }>> {
    const out: Array<{ found: Found; name: string }> = [];
    for (const frame of await this.frames()) {
      try {
        if (role === CLICKABLE) {
          const ids = await this.elementsFrom(frame, HAND_ELEMENTS, [500]);
          if (whole && ids.length >= 500) throw new BrowserError("not_readable", "the page has too many clickable parts to read them all");
          for (const backendNodeId of ids) {
            const found = { frame, backendNodeId };
            out.push({ found, name: (await this.call<{ names: string[] }>(found, DESCRIBE)).names[0] ?? "" });
          }
          continue;
        }
        const { nodes } = await this.conn.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: frame.id }, frame.sessionId, 20_000);
        for (const node of inOrder(nodes)) {
          if (!node.ignored && node.backendDOMNodeId !== undefined && axRole(node) === role) {
            out.push({ found: { frame, backendNodeId: node.backendDOMNodeId }, name: axName(node) });
          }
        }
      } catch (error) {
        if (!frame.parent || whole) throw error;
      }
    }
    return out;
  }

  async controlOf(found: Found): Promise<Found> {
    const objectId = await this.objectFor(found);
    const res = await this.conn.send<{ result: { objectId?: string } }>(
      "Runtime.callFunctionOn",
      { functionDeclaration: CONTROL_OF, objectId },
      found.frame.sessionId,
      10_000,
    );
    if (!res.result.objectId) return found;
    return { frame: found.frame, backendNodeId: await this.backendOf(res.result.objectId, found.frame.sessionId) };
  }

  async defaultButton(found: Found): Promise<Found | null> {
    const res = await this.conn.send<{ result: { objectId?: string } }>(
      "Runtime.callFunctionOn",
      { functionDeclaration: DEFAULT_BUTTON, objectId: await this.objectFor(found) },
      found.frame.sessionId,
      10_000,
    );
    if (!res.result.objectId) return null;
    return { frame: found.frame, backendNodeId: await this.backendOf(res.result.objectId, found.frame.sessionId) };
  }

  /** Reads the element as it is right now. Throws when it is gone. */
  async describe(found: Found): Promise<Described> {
    const current = (await this.frames()).find((f) => f.id === found.frame.id);
    if (!current || current.loaderId !== found.frame.loaderId) throw new BrowserError("stale_ref", "the page has moved on since the snapshot; take a new one");
    let info: Omit<Described, "role" | "name" | "state">;
    let ax: AxNode | undefined;
    try {
      info = await this.call(found, DESCRIBE);
      const { nodes } = await this.conn.send<{ nodes: AxNode[] }>(
        "Accessibility.getPartialAXTree",
        { backendNodeId: found.backendNodeId, fetchRelatives: false },
        found.frame.sessionId,
        10_000,
      );
      ax = nodes.find((n) => n.backendDOMNodeId === found.backendNodeId) ?? nodes[0];
    } catch (error) {
      throw new BrowserError("stale_ref", `that element is gone; take a new snapshot (${flat(message(error), 100)})`);
    }
    if (!info.connected) throw new BrowserError("stale_ref", "that element is gone; take a new snapshot");
    const seen = ax && !ax.ignored ? ax : null;
    return { ...info, role: seen ? axRole(seen) : "", name: seen ? axName(seen) : "", state: seen ? axState(seen) : "" };
  }

  /** The focused element, wherever it is: other frames, open or closed shadow roots. */
  async focused(): Promise<Found | null> {
    const frames = await this.frames();
    const look = async (frame: Frame): Promise<Found | null> => {
      const [backendNodeId] = await this.elementsFrom(frame, ACTIVE).catch(() => [] as number[]);
      if (backendNodeId === undefined) return null;
      const { node } = await this.conn.send<{ node: { nodeName: string; frameId?: string; shadowRoots?: Array<{ shadowRootType?: string }> } }>(
        "DOM.describeNode", { backendNodeId, depth: 0 }, frame.sessionId, 5_000,
      );
      if (/^I?FRAME$/.test(node.nodeName)) {
        const child = frames.find((f) => f.id === node.frameId);
        return child ? ((await look(child)) ?? { frame, backendNodeId }) : { frame, backendNodeId };
      }
      if (node.shadowRoots?.some((root) => root.shadowRootType === "closed")) {
        const { nodes } = await this.conn.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: frame.id }, frame.sessionId, 20_000);
        const inner = nodes.filter((n) => axProp(n, "focused") === true && axRole(n) !== "RootWebArea" && n.backendDOMNodeId !== undefined).pop();
        if (inner) return { frame, backendNodeId: inner.backendDOMNodeId! };
      }
      return { frame, backendNodeId };
    };
    return frames[0] ? look(frames[0]) : null;
  }

  async read(found: Found, what: string, name = ""): Promise<unknown> {
    const boxes = what === "text" || what === "html" || what === "value" ? await this.secretBoxes() : [];
    const here = boxes.filter((box) => box.frame.id === found.frame.id);
    const [target, ...objects] = await Promise.all([found, ...here].map((each) => this.objectFor(each)));
    const value = await this.callOn<unknown>(target, found.frame.sessionId, READ, [
      { value: what }, { value: name }, ...objects.map((objectId) => ({ objectId })),
    ]);
    return what === "text" && typeof value === "string" ? this.withoutSecrets(value) : value;
  }

  async bodyText(whole = false): Promise<string> {
    const parts: string[] = [];
    for (const frame of await this.frames()) {
      const text = await this.inFrame<string | null>(frame, "() => document.body ? document.body.innerText : document.readyState === 'loading' ? null : ''").catch(() => null);
      // Text that could not be read is not text that is missing.
      if (text === null && whole) throw new BrowserError("not_readable", "part of the page could not be read");
      if (!text) continue;
      if (text.trim()) parts.push(frame.parent ? `[iframe ${flat(frame.url, 120)}]\n${text}` : text);
    }
    return this.withoutSecrets(parts.join("\n\n"));
  }

  /**
   * The words on the page the way a screen reader gets them. Unlike `bodyText`
   * this has what web components show, and not what is typed in a field.
   */
  async spokenText(whole = false): Promise<string> {
    const parts: string[] = [];
    for (const frame of await this.frames()) {
      try {
        const { nodes } = await this.conn.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId: frame.id }, frame.sessionId, 20_000);
        const byId = new Map(nodes.map((node) => [node.nodeId, node]));
        const inField = (node: AxNode | undefined): boolean => node !== undefined && (["textbox", "searchbox", "spinbutton"].includes(axRole(node)) || inField(byId.get(node.parentId ?? "")));
        for (const node of inOrder(nodes)) if (!node.ignored && axRole(node) === "StaticText" && !inField(node)) parts.push(axName(node));
      } catch (error) {
        if (!frame.parent || whole) throw error;
      }
    }
    return this.withoutSecrets(parts.join(" "));
  }

  /** Editable boxes that hold a password, by the gate's rule. One that cannot be read counts. */
  private async secretBoxes(): Promise<Found[]> {
    const boxes = await this.query("[contenteditable]", 1000);
    const secret = await Promise.all(
      boxes.map((found) => this.describe(found).then((d) => classify({ type: "read" }, toTarget(d)).risk === "refuse", () => true)),
    );
    return boxes.filter((_, i) => secret[i]);
  }

  /** What such a box holds is part of the page's text, so its lines are taken out. */
  private async withoutSecrets(text: string): Promise<string> {
    let out = text;
    for (const found of await this.secretBoxes()) {
      const held = await this.call<string | undefined>(found, "function () { return this.innerText; }").catch(() => "");
      for (const line of (held ?? "").split("\n").map((l) => l.trim()).filter(Boolean)) out = out.split(line).join("(hidden)");
    }
    return out;
  }

  /** How many password or one-time-code fields are on screen, in any frame. */
  async signinFields(): Promise<number> {
    let count = 0;
    for (const frame of await this.frames()) count += await this.inFrame<number>(frame, SIGNIN_FIELDS).catch(() => 0);
    return count;
  }

  // -------------------------------------------------------------------------
  // Where to click
  // -------------------------------------------------------------------------

  /** Offset of a frame's viewport inside the tab's. */
  private async frameOffset(frame: Frame, all: Frame[]): Promise<{ x: number; y: number }> {
    const root = all[0];
    let x = 0;
    let y = 0;
    // Frames of one session share its coordinates; only a session change adds an offset.
    let at: Frame | null = all.find((f) => f.id === frame.id) ?? null;
    while (at && at.sessionId !== root.sessionId) {
      const top: Frame = all.find((f) => f.sessionId === at!.sessionId)!;
      const owner = await this.owner(top, all);
      if (!owner) throw new BrowserError("not_clickable", "Clipy cannot tell where that frame is on the page");
      const { model } = await this.conn.send<{ model: { content: number[] } }>(
        "DOM.getBoxModel", { backendNodeId: owner.backendNodeId }, owner.frame.sessionId, 10_000,
      );
      x += model.content[0];
      y += model.content[1];
      at = owner.frame;
    }
    return { x, y };
  }

  private async nodeAt(sessionId: string, x: number, y: number): Promise<{ backendNodeId: number; frameId?: string } | null> {
    try {
      // This call takes document coordinates, input events take viewport ones.
      const { cssVisualViewport: view } = await this.conn.send<{ cssVisualViewport: { pageX: number; pageY: number } }>("Page.getLayoutMetrics", {}, sessionId, 5_000);
      return await this.conn.send<{ backendNodeId: number; frameId?: string }>(
        "DOM.getNodeForLocation",
        // `false` leaves out what lets the pointer through, as a real click does.
        // Most sites keep such a layer over the whole page for their messages.
        { x: Math.round(x + view.pageX), y: Math.round(y + view.pageY), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false },
        sessionId,
        5_000,
      );
    } catch {
      return null;
    }
  }

  /**
   * Scrolls the element into view and returns the point that really hits it, in
   * the tab's coordinates. Refuses when something covers it, or when that point
   * belongs to another control inside it.
   */
  async clickPoint(found: Found): Promise<{ x: number; y: number; width: number; height: number }> {
    const { sessionId } = found.frame;
    await this.conn.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: found.backendNodeId }, sessionId, 10_000).catch(() => {});
    let quads = await this.quads(found);
    let at = found;
    if (!quads.length) {
      // A checkbox drawn by its label has no box of its own.
      const [label] = await this.elementsOf(found, "function() { return this.labels && this.labels[0] || null; }");
      if (label === undefined) throw new BrowserError("not_visible", "that element is not visible on the page");
      at = { frame: found.frame, backendNodeId: label };
      await this.conn.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: label }, sessionId, 10_000).catch(() => {});
      quads = await this.quads(at);
      if (!quads.length) throw new BrowserError("not_visible", "that element is not visible on the page");
    }
    const all = await this.frames();
    const offset = await this.frameOffset(found.frame, all);
    const objectId = await this.objectFor(found);
    let why = "";
    for (const quad of quads) {
      const xs = [quad[0], quad[2], quad[4], quad[6]];
      const ys = [quad[1], quad[3], quad[5], quad[7]];
      const left = Math.min(...xs);
      const top = Math.min(...ys);
      const width = Math.max(...xs) - left;
      const height = Math.max(...ys) - top;
      const x = left + width / 2;
      const y = top + height / 2;
      const hit = await this.nodeAt(sessionId, x, y);
      if (!hit) {
        why = "it is outside the visible page";
        continue;
      }
      let verdict: { ok: boolean; by?: string; inner?: boolean };
      try {
        const top = await this.behindDecoration(hit.backendNodeId, found);
        const hitObject = top === null ? null : await this.objectFor({ frame: found.frame, backendNodeId: top });
        verdict = hitObject === null ? { ok: false, by: "something drawn on top of it" } : await this.callOn(objectId, sessionId, RECEIVES, [{ objectId: hitObject }]);
      } catch {
        verdict = { ok: false, by: "another frame" };
      }
      if (!verdict.ok) {
        why = verdict.inner
          ? `its middle is another control, ${flat(verdict.by ?? "", 90)}; use the ref of the one you mean`
          : `it is covered by ${flat(verdict.by ?? "something", 90)}`;
        continue;
      }
      // For a cross-origin frame, nothing in the pages around it may be on top either.
      if (sessionId !== this.sessionId) {
        const outer = await this.nodeAt(this.sessionId, x + offset.x, y + offset.y);
        const chain = new Set<number>();
        for (let f: Frame | null = all.find((one) => one.id === found.frame.id) ?? null; f; f = f.parent) {
          const owner = await this.owner(f, all);
          if (owner && owner.frame.sessionId === this.sessionId) chain.add(owner.backendNodeId);
        }
        if (!outer || !chain.has(outer.backendNodeId)) {
          why = "its frame is covered by something in the page around it";
          continue;
        }
      }
      return { x: x + offset.x, y: y + offset.y, width, height };
    }
    throw new BrowserError("covered", `not clicked: ${why || "it cannot be reached"}`);
  }

  /** Why a person could not press it, or "" when they could. Scrolls to it, as they would. */
  async outOfReach(found: Found): Promise<string> {
    try {
      const point = await this.clickPoint(found);
      const { cssVisualViewport: seen } = await this.conn.send<{ cssVisualViewport: { pageX: number } }>("Page.getLayoutMetrics", {}, this.sessionId, 5_000);
      if (point.x + seen.pageX > (await this.widths()).screen) return "it is past the edge of the screen";
    } catch (error) {
      if (error instanceof BrowserError) return error.message.replace(/^not clicked: /u, "");
      throw error;
    }
    if (await this.call<boolean>(found, "function() { return this.matches(':disabled, [aria-disabled=\"true\"]'); }")) return "it is disabled";
    const seeThrough = await this.call<boolean>(found, "function() { let o = 1; for (let e = this; e; e = e.parentElement || (e.getRootNode && e.getRootNode().host)) o *= Number(getComputedStyle(e).opacity); return o < 0.1; }");
    return seeThrough ? "it cannot be seen" : "";
  }

  /** By how many pixels the page is wider than the screen. */
  async tooWide(): Promise<number> {
    const { page, screen } = await this.widths();
    return Math.max(0, page - screen);
  }

  /** Text that runs over the edge of a page that does not scroll sideways. */
  async cutOff(): Promise<string[]> {
    const { screen } = await this.widths();
    const [frame] = await this.frames();
    return this.inFrame<string[]>(frame, `function() { return (${CUT_WORDS})(${screen}); }`);
  }

  /** A phone zooms out until a wide page is all in sight, so its own size is what counts there. */
  private async widths(): Promise<{ page: number; screen: number }> {
    const [frame] = await this.frames();
    const { page, view } = await this.inFrame<{ page: number; view: number }>(frame, "function() { const e = document.documentElement; return { page: Math.max(e.scrollWidth, e.clientWidth), view: e.clientWidth }; }");
    return { page, screen: this.screen.mobile ? Math.min(view, this.screen.width) : view };
  }

  /**
   * Chrome names a ::before or ::after itself as what is on top, and a script
   * cannot tell whose it is. GOV.UK draws one over every button. Gives the
   * element it belongs to when that is the target, something in it or its
   * label; null when it is someone else's.
   */
  private async behindDecoration(hit: number, found: Found): Promise<number | null> {
    const { sessionId } = found.frame;
    const describe = async (backendNodeId: number, depth: number) =>
      (await this.conn.send<{ node: DomNode }>("DOM.describeNode", { backendNodeId, depth, pierce: depth !== 0 }, sessionId, 10_000)).node;
    if (!(await describe(hit, 0)).pseudoType) return hit;
    const owner = (node: DomNode): number | null => {
      if (node.pseudoElements?.some((p) => p.backendNodeId === hit)) return node.backendNodeId;
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
        const inside = owner(child);
        if (inside !== null) return inside;
      }
      return null;
    };
    const labels = await this.elementsOf(found, "function() { return this.labels && this.labels[0] || null; }");
    for (const root of [found.backendNodeId, ...labels]) {
      const mine = owner(await describe(root, -1));
      if (mine !== null) return mine;
    }
    return null;
  }

  private async quads(found: Found): Promise<number[][]> {
    const res = await this.conn
      .send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId: found.backendNodeId }, found.frame.sessionId, 10_000)
      .catch(() => ({ quads: [] as number[][] }));
    return res.quads.filter((q) => Math.abs(q[0] - q[4]) > 1 && Math.abs(q[1] - q[5]) > 1);
  }

  private async elementsOf(found: Found, fn: string): Promise<number[]> {
    const res = await this.conn.send<{ result: { objectId?: string } }>(
      "Runtime.callFunctionOn",
      { functionDeclaration: fn, objectId: await this.objectFor(found) },
      found.frame.sessionId,
      10_000,
    );
    return res.result.objectId ? [await this.backendOf(res.result.objectId, found.frame.sessionId)] : [];
  }

  // -------------------------------------------------------------------------
  // Acting. Callers have already asked the gate.
  // -------------------------------------------------------------------------

  /** Draws a box where the next click lands, for the video. Chrome's own
   *  overlay: the page cannot see it. */
  async showTarget(point: { x: number; y: number; width: number; height: number }): Promise<void> {
    await this.conn.send("Overlay.highlightRect", {
      x: Math.round(point.x - point.width / 2) - 3,
      y: Math.round(point.y - point.height / 2) - 3,
      width: Math.round(point.width) + 6,
      height: Math.round(point.height) + 6,
      color: { r: 255, g: 96, b: 32, a: 0.18 },
      outlineColor: { r: 255, g: 96, b: 32, a: 1 },
    }, this.sessionId, 3_000).catch(() => {});
  }

  async hideTarget(): Promise<void> {
    if (this.dialog) return;
    await this.conn.send("Overlay.hideHighlight", {}, this.sessionId, 3_000).catch(() => {});
  }

  private mouse(type: string, x: number, y: number, extra: Json = {}): Promise<Json> {
    return this.conn.send("Input.dispatchMouseEvent", { type, x, y, ...extra }, this.sessionId, 10_000);
  }

  async hoverAt(x: number, y: number): Promise<void> {
    await this.untilDialog(this.mouse("mouseMoved", x, y));
  }

  async clickAt(x: number, y: number, button: "left" | "right" | "middle", count: number): Promise<void> {
    const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;
    for (let n = 1; n <= count && !this.dialog; n++) {
      await this.untilDialog(this.mouse("mousePressed", x, y, { button, buttons, clickCount: n }));
      await this.untilDialog(this.mouse("mouseReleased", x, y, { button, clickCount: n }));
    }
  }

  async scrollAt(x: number, y: number, dx: number, dy: number): Promise<void> {
    await this.untilDialog(this.mouse("mouseWheel", x, y, { deltaX: dx, deltaY: dy }));
  }

  async viewport(): Promise<{ width: number; height: number }> {
    const { cssLayoutViewport: v } = await this.conn.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics", {}, this.sessionId, 5_000);
    return { width: v.clientWidth, height: v.clientHeight };
  }

  async focus(found: Found, selectAll: boolean): Promise<void> {
    await this.untilDialog(this.call(found, FOCUS_AND_SELECT, selectAll));
  }

  /** Types as text, in the session that owns the field. No key events for the
   *  characters, so a line break never presses Return. */
  async insertText(found: Found, text: string): Promise<void> {
    await this.untilDialog(this.conn.send("Input.insertText", { text }, found.frame.sessionId, 30_000));
  }

  async key(event: KeyEvent, sessionId = this.sessionId): Promise<void> {
    const base = {
      key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, nativeVirtualKeyCode: event.keyCode, modifiers: event.modifiers,
    };
    await this.untilDialog(
      this.conn.send("Input.dispatchKeyEvent", { type: event.text ? "keyDown" : "rawKeyDown", ...base, ...(event.text ? { text: event.text } : {}) }, sessionId, 10_000),
    );
    await this.untilDialog(this.conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sessionId, 10_000));
  }

  setValue(found: Found, value: string): Promise<string | undefined> {
    return this.untilDialog(this.call<string>(found, SET_VALUE, value));
  }

  fieldValue(found: Found): Promise<string | undefined> {
    return this.untilDialog(this.call<string>(found, FIELD_VALUE));
  }

  options(found: Found): Promise<Array<{ value: string; label: string; disabled: boolean }> | null> {
    return this.call(found, OPTIONS);
  }

  selectOptions(found: Found, indexes: number[]): Promise<string[] | undefined> {
    return this.untilDialog(this.call<string[]>(found, SELECT_OPTIONS, indexes));
  }

  async navigate(url: string): Promise<void> {
    const res = await this.untilDialog(
      this.conn.send<{ errorText?: string }>("Page.navigate", { url }, this.sessionId, 45_000),
    );
    if (res?.errorText && res.errorText !== "net::ERR_ABORTED") throw new BrowserError("navigation_failed", `the page did not open: ${res.errorText}`);
  }

  async reload(): Promise<void> {
    await this.untilDialog(this.conn.send("Page.reload", {}, this.sessionId, 30_000));
  }

  /** The address `delta` steps away in the history, or null. */
  async historyEntry(delta: number): Promise<{ id: number; url: string } | null> {
    const res = await this.conn.send<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>("Page.getNavigationHistory", {}, this.sessionId, 5_000);
    return res.entries[res.currentIndex + delta] ?? null;
  }

  async goToHistory(entryId: number): Promise<void> {
    await this.untilDialog(this.conn.send("Page.navigateToHistoryEntry", { entryId }, this.sessionId, 30_000));
  }

  /** Waits until nothing at all is loading: pictures, counters and frames too. */
  async loadedFully(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (let quiet = 0; Date.now() < deadline; ) {
      if (this.dialog || this.closed || this.crashed) return false;
      quiet = this.loading.size === 0 ? quiet + 1 : 0;
      if (quiet >= 3) return true;
      await sleep(60);
    }
    return false;
  }

  /** Is something still coming that the page can be read without? */
  get stillLoading(): boolean {
    return this.loading.size > 0;
  }

  /**
   * Waits until the page can be used: its document is here, the data asked for
   * since `since` has come, and it has stopped changing for a moment. Pictures,
   * counters and advertising are not waited for, and neither is a page that
   * never stops moving. Every action looks at its target again right before it
   * is done, so a page that changes after this is still safe to use.
   * `waiting`: data was asked for and has not come in the time it was given.
   */
  async settle(timeoutMs = 10_000, since = Date.now()): Promise<{ loaded: boolean; waiting?: boolean }> {
    const deadline = Date.now() + timeoutMs;
    // A click needs a moment before the page it leads to starts to load.
    const earliest = Date.now() + LEAD_MS;
    let from: number | null = null;
    let quietFrom = Date.now();
    let changes = -1;
    let waiting = false;
    for (;;) {
      if (this.dialog || this.closed || this.crashed) return { loaded: false };
      const now = Date.now();
      if (now >= deadline) return { loaded: this.readable };
      if (!this.readable) {
        from = null;
        changes = -1;
        await sleep(20);
        continue;
      }
      from ??= now;
      if (now - from < MOST_AFTER_READABLE_MS) {
        const seen = await this.watchChanges();
        // null: between two documents, or the page is busy.
        if (seen === null || seen.changes !== changes) {
          changes = seen?.changes ?? -1;
          if (now - from < MOST_RESTLESS_MS || seen === null) quietFrom = Date.now();
        }
        const empty = seen !== null && !seen.words && this.loading.size > 0;
        const { any, late } = this.awaited(since);
        waiting ||= late;
        if (any || empty) quietFrom = Date.now();
      }
      if (Date.now() - quietFrom >= QUIET_MS && Date.now() >= earliest) return { loaded: true, waiting };
      await sleep(20);
    }
  }

  /** Is there data on its way that was asked for since then, and may still come soon? `late`: some of the site's own took too long. */
  private awaited(since: number): { any: boolean; late: boolean } {
    let any = false;
    let late = false;
    const held = new Set(this.heldOpen.values());
    for (const [id, { at, what, patience }] of this.asking) {
      if (at < since || held.has(what)) continue;
      if (Date.now() - at < patience) any = true;
      else {
        this.heldOpen.set(id, what);
        this.asking.delete(id);
        late ||= patience === LONGEST_ANSWER_MS;
      }
    }
    return { any, late };
  }

  /** How often the page has changed since Clipy first asked, and whether it says anything yet. */
  private async watchChanges(): Promise<{ changes: number; words: boolean } | null> {
    try {
      const { frameTree } = await this.conn.send<{ frameTree: { frame: { id: string; loaderId: string; url: string } } }>("Page.getFrameTree", {}, this.sessionId, 2_000);
      return await this.inFrame<{ changes: number; words: boolean }>({ ...frameTree.frame, sessionId: this.sessionId, parent: null }, CHANGES);
    } catch {
      return null;
    }
  }

  async screenshot(options: { format: "png" | "jpeg"; full?: boolean; unrecorded?: boolean }): Promise<Buffer> {
    if (this.dialog) throw new BrowserError("dialog_open", "a page dialog is open; answer it first with `clipy browser dialog accept|dismiss`");
    let clip: Json = {};
    if (options.full) {
      const { cssContentSize: size } = await this.conn.send<{ cssContentSize: { width: number; height: number } }>("Page.getLayoutMetrics", {}, this.sessionId, 5_000);
      clip = { captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.min(size.width, 4000), height: Math.min(size.height, 16_000), scale: 1 } };
    }
    // A tab behind another one only draws while something watches it. A
    // recording does; without one, watch for as long as the picture takes.
    if (options.unrecorded) await this.conn.send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 }, this.sessionId, 5_000).catch(() => {});
    try {
      const { data } = await this.conn.send<{ data: string }>(
        "Page.captureScreenshot",
        { format: options.format, ...(options.format === "jpeg" ? { quality: 80 } : {}), ...clip },
        this.sessionId,
        15_000,
      );
      return Buffer.from(data, "base64");
    } finally {
      if (options.unrecorded) await this.conn.send("Page.stopScreencast", {}, this.sessionId, 5_000).catch(() => {});
    }
  }

  /** The document something was last done to. */
  private usedDocument: string | null = null;

  /** Changes when another page is loaded into the tab. */
  async document(): Promise<string> {
    const { frameTree } = await this.conn.send<{ frameTree: { frame: { loaderId: string } } }>("Page.getFrameTree", {}, this.sessionId, 3_000);
    return frameTree.frame.loaderId;
  }

  /** From here on the page may hold work that is not saved. */
  async use(): Promise<void> {
    const before = this.usedDocument ?? "unknown";
    // A page that is asking something answers nothing else.
    this.usedDocument = this.dialog ? before : await this.document().catch(() => before);
  }

  /**
   * Closes the tab only when nothing can be lost: nobody did anything to the
   * page it shows, and the page does not ask to stay. False: it is still open.
   */
  async leave(): Promise<boolean> {
    if (this.closed) return true;
    if (this.dialog || this.crashed || this.usedDocument === "unknown") return false;
    try {
      if ((await this.document()) === this.usedDocument) return false;
      const top = (await this.frames())[0];
      // Set by any click or key in the page or its frames, the person's too.
      if (await this.inFrame<boolean>(top, "function () { return navigator.userActivation.hasBeenActive; }")) return false;
      // Unlike closing the target, this lets the page object.
      await this.untilDialog(this.conn.send("Page.close", {}, this.sessionId, 5_000));
      for (let n = 0; n < 60 && !this.closed && !this.dialog; n++) await sleep(50);
      if (this.dialog) await this.answerDialog(false);
    } catch {
      // It did not answer: leave it as it is.
    }
    return this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.conn.send("Target.closeTarget", { targetId: this.targetId }, undefined, 5_000).catch(() => {});
    this.detach();
  }
}

/** Roughly the website an address belongs to: the last two parts of its name. */
function siteOf(url: string): string {
  try {
    const { hostname } = new URL(url);
    return /^[\d.]+$|:/u.test(hostname) ? hostname : hostname.split(".").slice(-2).join(".");
  } catch {
    return "";
  }
}

/** The nodes the way a reader meets them: a parent before its children, children in turn. */
function inOrder(nodes: AxNode[]): AxNode[] {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const out: AxNode[] = [];
  const seen = new Set<string>();
  const stack = nodes.filter((node) => node.parentId === undefined || !byId.has(node.parentId)).reverse();
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (seen.has(node.nodeId)) continue;
    seen.add(node.nodeId);
    out.push(node);
    for (const id of [...(node.childIds ?? [])].reverse()) {
      const child = byId.get(id);
      if (child) stack.push(child);
    }
  }
  return out;
}
