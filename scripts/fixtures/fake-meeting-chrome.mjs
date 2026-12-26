#!/usr/bin/env node
// Stands in for Chrome with a Jitsi call open, for machines without Chrome:
// enough DevTools protocol for `clipy meet join`, a chat, one person who talks
// (a real tone into the bot's PulseAudio) and types what FAKE_MEETING says.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pageOp } from "../../dist/meetingBot.js";

const plan = JSON.parse(process.env.FAKE_MEETING);
const log = (entry) => appendFileSync(plan.log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const profile = process.argv.find((a) => a.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);

const lines = [];
let me = "";
let typed = "";
let focused = "";
let joined = false;
let ended = false;
const say = (from, text) => {
  lines.push({ key: `${lines.length}|${from}|${text}`, from, text });
  log({ type: "chat", from, text });
};

function posted(text) {
  say(me, text);
  if (/I'm Clipy Notetaker/.test(text)) {
    const tone = spawn("ffmpeg", ["-loglevel", "error", "-re", "-f", "lavfi", "-i", `sine=frequency=440:duration=${plan.talkSeconds}`, "-af", "volume=8", "-f", "pulse", "tone"], { stdio: "ignore" });
    tone.on("error", () => {});
    log({ type: "talking" });
    setTimeout(() => say("Alice", plan.question), plan.askAfterMs);
  } else if (/^To Alice/.test(text)) {
    setTimeout(() => (plan.then ? say("Alice", plan.then) : (ended = true)), 500);
  }
}

const POINTS = [["#premeeting-name-input", 1], ['[aria-label="Join meeting"]', 2], ["#chat-input-messagebox", 3], ['[aria-label="Leave the meeting"]', 4]];
function op(a) {
  if (a.op === "probe") return { inMeeting: joined && !ended, lobby: false, denied: false, removed: false, ended, blocked: false, others: 1, names: ["Alice"] };
  if (a.op === "chat") return lines;
  if (a.op === "speaker") return joined ? "Alice" : null;
  if (a.op === "point") {
    const x = POINTS.find(([css]) => css === a.spec.css)?.[1];
    return x && (joined ? x > 2 : x < 3) ? { x, y: 1, label: "" } : null;
  }
  if (a.op === "focus") {
    focused = a.spec.css;
    return true;
  }
  return null;
}

function handle({ method, params = {} }) {
  if (method === "Target.getTargets") return { targetInfos: [{ targetId: "t", type: "page" }] };
  if (method === "Target.attachToTarget") return { sessionId: "s" };
  if (method === "Runtime.evaluate") return { result: { value: op(JSON.parse(params.expression.slice(pageOp.toString().length + 3, -1))) } };
  if (method === "Input.insertText") typed = params.text;
  if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
    if (params.x === 2) {
      joined = true;
      me = typed;
      log({ type: "join", name: me });
    }
    if (params.x === 4) log({ type: "leave" });
  }
  if (method === "Input.dispatchKeyEvent" && params.type === "keyDown" && focused === "#chat-input-messagebox" && typed) {
    const text = typed;
    typed = "";
    posted(text);
  }
  return {};
}

const server = createServer((_req, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/x` })));
server.on("upgrade", (req, socket) => {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on("error", () => {});
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { len = buf.length >= 4 ? buf.readUInt16BE(2) : Infinity; off = 4; }
      else if (len === 127) { len = buf.length >= 10 ? Number(buf.readBigUInt64BE(2)) : Infinity; off = 10; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i % 4];
      const opcode = buf[0] & 0x0f;
      buf = buf.subarray(off + 4 + len);
      if (opcode === 8) return socket.end();
      if (opcode !== 1) continue;
      const message = JSON.parse(data.toString("utf8"));
      const out = Buffer.from(JSON.stringify({ id: message.id, result: handle(message), ...(message.sessionId ? { sessionId: message.sessionId } : {}) }));
      const head = out.length < 126 ? Buffer.from([0x81, out.length]) : Buffer.from([0x81, 126, out.length >> 8, out.length & 0xff]);
      socket.write(Buffer.concat([head, out]));
    }
  });
});
server.listen(0, "127.0.0.1", () => writeFileSync(join(profile, "DevToolsActivePort"), `${server.address().port}\n/x`));
