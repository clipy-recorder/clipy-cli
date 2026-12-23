#!/usr/bin/env node
// Stands in for cua-driver: one mail window, kept in the JSON file FAKE_STATE so
// a test can change it under the agent. Every call is a line in FAKE_LOG.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const load = () => JSON.parse(readFileSync(process.env.FAKE_STATE, "utf8"));
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
let reads = 0;

const tools = {
  list_windows: () => ({ windows: load().windows }),
  list_apps: () => ({ apps: [{ name: "Notes", launch_path: "notes", bundle_id: "org.notes" }, { name: "kworker", launch_path: null, bundle_id: null }] }),
  get_window_state: (a) => {
    const s = load();
    const w = s.windows.find((x) => x.window_id === a.window_id);
    if (!w) return null;
    reads += 1;
    return {
      window_title: w.title, app_name: w.app_name, screenshot_width: w.width ?? 400, screenshot_height: w.height ?? 300, elements_complete: true,
      elements: s.elements.map((e, i) => ({ element_index: i, element_token: `s${reads}:${i}`, enabled: true, depth: 1, screenshot_frame: { x: 10, y: 10 + 40 * i, w: 200, h: 30 }, ...e })),
      observations: s.observations ?? [],
    };
  },
  type_text: (a) => {
    const s = load();
    // A field that never says it has the focus takes keys after a click only.
    if (a.element_token && s.shy) return { code: "target_focus_unconfirmed" };
    const e = s.elements[a.element_token ? Number(a.element_token.split(":")[1]) : 0];
    e.value = `${e.value ?? ""}${a.text}`;
    writeFileSync(process.env.FAKE_STATE, JSON.stringify(s));
    return { effect: "unverifiable" };
  },
  launch_app: () => {
    const s = load();
    if (s.opensNothing) return {};
    s.windows.push({ window_id: 8, pid: 80, app_name: "Notes", title: "Notes", x: 0, y: 0, width: 400, height: 300 });
    writeFileSync(process.env.FAKE_STATE, JSON.stringify(s));
    return {};
  },
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n`);
  if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } });
  const { name, arguments: args } = m.params;
  appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ name, args })}\n`);
  // A Mac's answer until the person turns both switches on, for this many calls.
  const state = load();
  if (state.pending > 0) {
    writeFileSync(process.env.FAKE_STATE, JSON.stringify({ ...state, pending: state.pending - 1 }));
    return reply({ isError: true, content: [{ type: "text", text: "permissions_pending: macOS Accessibility or Screen Recording permission is still pending; no action started" }] });
  }
  // Like the real one, which knows this only on the Mac.
  if (process.platform !== "darwin" && args.post_action_wait !== undefined) {
    return reply({ isError: true, content: [{ type: "text", text: "unknown argument post_action_wait" }] });
  }
  const data = (tools[name] ?? (() => ({ effect: "confirmed" })))(args);
  if (data === null) return reply({ isError: true, content: [{ type: "text", text: "window not found" }] });
  if (data.code) return reply({ isError: true, content: [{ type: "text", text: "refused" }], structuredContent: data });
  const content = [{ type: "text", text: "ok" }];
  if (name === "get_window_state" && args.include_screenshot) content.push({ type: "image", data: PIXEL, mimeType: "image/png" });
  reply({ content, structuredContent: data });
});
