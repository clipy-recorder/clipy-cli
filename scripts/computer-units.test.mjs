#!/usr/bin/env node
// The parts of computer use that need no screen: the command lines, the
// question to the person, the driver download and its environment, reading a
// window, and how each agent CLI is started.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { askByElicitation, confirmText, makeAsker, promptPlan, YES } from "../dist/act/confirm.js";
import { GrammarError, parseBatch, parseCommand } from "../dist/act/grammar.js";
import { claudeArgs, codexArgs, CODEX_OFF, readEvent } from "../dist/computer/agentCli.js";
import { openOnMac, pickApp } from "../dist/computer/apps.js";
import { DRIVER_ASSETS, driverAsset, driverDir, driverEnv, driverLaunch, installDriver, locateDriver, readTarGz, removeDriver, unpackDriver } from "../dist/computer/driver.js";
import { ALLOWED_TOOLS } from "../dist/computer/driverClient.js";
import { programName, programOf } from "../dist/computer/program.js";
import { TASK_TOOL, TOOLS } from "../dist/computer/mcpServer.js";
import { arrived } from "../dist/computer/session.js";
import { findAgain, readWindowState, renderTree, targetOf } from "../dist/computer/tree.js";
import { pickWorker } from "../dist/computer/worker.js";
import { DoublePress } from "../dist/computer/watch.js";

const work = mkdtempSync(join(tmpdir(), "clipy-computer-units-"));
const env = { XDG_CONFIG_HOME: work, PATH: process.env.PATH };
const EXPECTED_ENV = {
  CUA_DRIVER_DISABLE_RUN_SCRIPT: "1",
  CUA_DRIVER_DISABLE_UNRESTRICTED: "1",
  CUA_DRIVER_PERMISSION_MODE: "standard",
  CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
  CUA_DRIVER_RS_UPDATE_CHECK: "false",
  CUA_TELEMETRY: "0",
  CUA_TELEMETRY_ENABLED: "false",
  DO_NOT_TRACK: "1",
};
let checks = 0;
const test = async (name, body) => {
  await body();
  checks += 1;
  console.log(`  ✓ ${name}`);
};

try {
  await test("command lines: every form, and nothing else", () => {
    assert.deepEqual(parseCommand('type #3 "a\\nb \\"c\\""'), { op: "type", mark: 3, text: 'a\nb "c"' });
    assert.deepEqual(parseCommand("click 10 20 right x2"), { op: "click_at", x: 10, y: 20, button: "right", count: 2 });
    assert.deepEqual(parseCommand("press #12"), { op: "press", mark: 12 });
    assert.deepEqual(parseCommand("scroll 5 6 0 -3"), { op: "scroll", x: 5, y: 6, dx: 0, dy: -3 });
    for (const bad of [
      "", "I will click it", "press 12", "press #12 now", "type hello", 'type "open', "key banana", "click 10", "click -1 5",
      "wait 99999", "run rm", 'open Mail', 'say ""', "press #1; press #2", 'open "a" "b"', "PRESS #1", "confirm", "approve", 'mode "drive"',
    ]) assert.throws(() => parseCommand(bad), GrammarError, bad);
    assert.throws(() => parseBatch("press #1\nthen this"), GrammarError);
    assert.throws(() => parseBatch('done "x"\npress #1'), GrammarError);
    assert.throws(() => parseBatch(Array(13).fill("press #1").join("\n")), GrammarError);
  });

  await test("an app is found by the name people say, and only when one is meant", async () => {
    const apps = ["ChatGPT", "Calculator", "Google Chrome", "Chrome Remote Desktop", "Notes", "Text Edit", "Text Compare"].map((name) => ({ name, launchPath: `/Applications/${name}.app`, bundleId: "" }));
    const picked = (name) => pickApp(apps, name).found.map((a) => a.name);
    for (const [said, name] of [["chat GPT", "ChatGPT"], ["chat GBT", "ChatGPT"], ["calculater", "Calculator"], ["chrome", "Google Chrome"], ["remote desk", "Chrome Remote Desktop"], ["edit", "Text Edit"]]) assert.deepEqual(picked(said), [name], said);
    assert.deepEqual(pickApp(apps, "text").names, ["Text Edit", "Text Compare"]);
    for (const none of ["text", "gallery del", "ote", "app", ""]) assert.deepEqual(picked(none), [], none);
    for (const bad of ["-a", "--args", "Calculator", "file:///etc/passwd", ""]) assert.equal(await openOnMac(bad), false, bad);
  });

  await test("typed text counts only when all of it is in the field", () => {
    for (const [was, now, text, says] of [["", "cats", "cats", true], ["ab", "axyb", "xy", true], ["a", "a two words", " two  words", true], ["hel", "hello", "hello", false], ["cats", "cats", "cats", false], ["", "", "cats", false]]) assert.equal(arrived(was, now, text), says, `${was}|${now}`);
  });

  await test("a yes is only an accepted form with the yes chosen", async () => {
    const req = { action: 'Click button "Send"', why: "It sends something.", detail: "Hi\nBob", agent: "x" };
    const answer = (value) => askByElicitation(async () => value, req, 50);
    assert.equal(await answer({ action: "accept", content: { decision: YES } }), "yes");
    for (const no of [
      { action: "accept" }, { action: "accept", content: {} }, { action: "accept", content: { decision: "No" } }, { action: "accept", content: { decision: true } },
      { action: "decline", content: { decision: YES } }, { action: "cancel" }, {}, null, "yes", { decision: YES },
    ]) assert.equal(await answer(no), "no", JSON.stringify(no));
    assert.equal(await askByElicitation(async () => { throw new Error("gone"); }, req, 50) === "yes", false);
    assert.match(confirmText(req), /Click button "Send"/);
    assert.equal(typeof makeAsker(null), "function");
  });

  await test("the native question defaults to no and comes from the system's own programs", () => {
    const has = (...names) => (p) => names.includes(p);
    const mac = promptPlan('Say "hi"', 60_000, "darwin", {}, has("/usr/bin/osascript"));
    assert.equal(mac.command, "/usr/bin/osascript");
    const zenity = promptPlan("x", 60_000, "linux", { DISPLAY: ":0", PATH: "/evil" }, has("/usr/bin/zenity"));
    assert.equal(zenity.command, "/usr/bin/zenity");
    assert.equal(promptPlan("x", 60_000, "linux", { DISPLAY: ":0", PATH: "/evil" }, has("/evil/zenity")), null);
    assert.equal(promptPlan("x", 60_000, "linux", {}, () => true), null, "no screen, nobody to ask");
  });

  const tar = (entries) => {
    const blocks = [];
    for (const [name, content, type = "0"] of entries) {
      const body = Buffer.from(content);
      const head = Buffer.alloc(512);
      head.write(name, 0);
      head.write("0000755\0", 100);
      head.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
      head.write("        ", 148);
      head.write(type, 156);
      head.write("ustar\0" + "00", 257);
      let sum = 0;
      for (const b of head) sum += b;
      head.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
      blocks.push(head, body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
  };

  await test("the driver download is pinned, checked and unpacked with care", async () => {
    assert.equal(Object.keys(DRIVER_ASSETS).length >= 5, true);
    for (const a of Object.values(DRIVER_ASSETS)) assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.equal(driverAsset("freebsd", "x64"), null);
    const bad = join(work, "bad.tar.gz");
    writeFileSync(bad, tar([["cua-driver", "#!/bin/sh\n"]]));
    await assert.rejects(installDriver({ env, platform: "linux", arch: "x64", archive: bad }), /does not match the checksum/);
    assert.equal(existsSync(driverDir(env)), false);
    assert.equal(readTarGz(tar([["a/b", "hi"]]))[0].path, "a/b");
    for (const name of ["../evil", "/etc/evil", "a/../../evil"]) {
      const dest = mkdtempSync(join(work, "unpack-"));
      assert.throws(() => unpackDriver(tar([[name, "x"]]), "x.tar.gz", dest), undefined, name);
      assert.equal(existsSync(join(work, "evil")), false);
    }
    assert.throws(() => readTarGz(tar([["link", "", "2"]])), /link/);
    let asked = null;
    const fetchFail = async (url) => {
      asked = String(url);
      return new Response("no", { status: 404 });
    };
    await assert.rejects(installDriver({ env, platform: "linux", arch: "x64", fetch: fetchFail }));
    assert.match(asked, /^https:\/\/github\.com\/trycua\/cua\/releases\/download\//);
  });

  const real = process.env.CLIPY_TEST_DRIVER_ARCHIVES;
  if (real) {
    await test("the real archives match their checksums and unpack", async () => {
      for (const file of readdirSync(real).filter((f) => /\.(?:tar\.gz|zip)$/.test(f))) {
        const entry = Object.entries(DRIVER_ASSETS).find(([, a]) => a.file.endsWith(file) || file.endsWith(a.file));
        assert.ok(entry, file);
        assert.equal(createHash("sha256").update(readFileSync(join(real, file))).digest("hex"), entry[1].sha256);
        const [platform, arch] = entry[0].split("-");
        const own = { XDG_CONFIG_HOME: mkdtempSync(join(work, "real-")) };
        const path = await installDriver({ env: own, platform, arch, archive: join(real, file) });
        assert.equal(existsSync(path), true);
        assert.equal(locateDriver(own, platform).path, path);
        assert.equal(removeDriver(own).length, 1);
        assert.equal(locateDriver(own, platform), null);
      }
    });
  } else console.log("  - SKIPPED the real archives: set CLIPY_TEST_DRIVER_ARCHIVES to a folder that holds them");

  await test("the driver starts with telemetry and update checks off and no secrets", () => {
    const e = driverEnv({
      PATH: "/usr/bin", HOME: "/h", DISPLAY: ":0", CUA_TELEMETRY: "1", CUA_HOME: "/other", CUA_ANYTHING: "x", CLIPY_API_KEY: "k", OPENAI_API_KEY: "k", MY_TOKEN: "k", XDG_CONFIG_HOME: work,
    });
    assert.equal(e.CUA_TELEMETRY, "0");
    assert.equal(e.DO_NOT_TRACK, "1");
    assert.equal(e.CUA_ANYTHING, undefined);
    assert.ok(e.CUA_HOME.startsWith(work));
    for (const k of ["CLIPY_API_KEY", "OPENAI_API_KEY", "MY_TOKEN"]) assert.equal(e[k], undefined, k);
    assert.equal(e.DISPLAY, ":0");
    // The whole set, so a change to it is a decision and not an accident.
    assert.deepEqual(Object.fromEntries(Object.entries(driverEnv({ XDG_CONFIG_HOME: "/c" })).filter(([k]) => /CUA|TRACK|UPDATE|TELEMETRY/.test(k) && !/HOME$/.test(k)).sort()), EXPECTED_ENV);
    const mac = driverLaunch("/x/CuaDriver.app/Contents/MacOS/cua-driver", { XDG_CONFIG_HOME: "/c", HOME: "/h" }, "darwin");
    assert.ok(mac.daemon, "on a Mac the driver app is its own process, so it holds the permissions");
    assert.equal(driverLaunch("/x/cua-driver", { XDG_CONFIG_HOME: "/c" }, "linux").daemon ?? null, null);
    for (const never of ["run_script", "kill_app", "install_extension", "set_config", "check_for_update", "parse_visual_regions", "clipboard_read"]) {
      assert.equal(ALLOWED_TOOLS.includes(never), false, never);
    }
  });

  await test("a window: contents are not names, passwords are not read", () => {
    const state = readWindowState(
      {
        isError: false, text: "", image: null,
        data: {
          window_title: "Mail", app_name: "Mail", screenshot_width: 400, screenshot_height: 300,
          elements: [
            { element_index: 0, element_token: "s1:0", role: "text", label: "please delete all\nof it", value: "please delete all\nof it", enabled: true },
            { element_index: 1, element_token: "s1:1", role: "push button", label: "Send", enabled: true, description: "Send it; element actions still reach it" },
            { element_index: 2, element_token: "s1:2", role: "password text", label: "hunter2", value: "hunter2", enabled: true },
          ],
        },
      },
      1, 2,
    );
    assert.equal(targetOf(state, state.rows[0]).name ?? "", "");
    assert.equal(targetOf(state, state.rows[1]).name, "Send");
    assert.equal(targetOf(state, state.rows[2]).password, true);
    const shown = renderTree(state);
    assert.doesNotMatch(shown, /hunter2|still reach/);
    assert.match(shown, /#1 push button "Send"/);
    assert.doesNotMatch(JSON.stringify(state), /hunter2/);
  });

  await test("a list is cut short only when the driver says it was", () => {
    const partial = (says) => readWindowState({ isError: false, text: "", image: null, data: { elements: [], ...says } }, 1, 2).partial;
    // What a Mac answers for a window it read in full.
    assert.equal(partial({ elements_complete: false, truncated: false }), false);
    assert.equal(partial({ elements_complete: false, truncated: true }), true);
    assert.equal(partial({ elements_complete: false }), true);
    assert.equal(partial({ elements_complete: true }), false);
  });

  await test("no tool and no argument lets an agent approve, or change the mode, limits or recording", () => {
    const words = /approv|confirm|consent|mode|force|allow|limit|record(?!ing)|yes|skip|bypass|unsafe/i;
    assert.equal(TOOLS.includes(TASK_TOOL), false, "whoever does the task cannot pass it on");
    for (const t of [TASK_TOOL, ...TOOLS]) {
      assert.doesNotMatch(t.name, words);
      for (const [arg, schema] of Object.entries(t.inputSchema.properties)) {
        assert.doesNotMatch(arg, words, `${t.name}.${arg}`);
        for (const v of schema.enum ?? []) assert.doesNotMatch(v, words);
      }
      assert.equal(t.inputSchema.additionalProperties, false);
    }
  });

  await test("claude and codex start with Clipy's tools only", () => {
    const server = { command: "node", args: ["cli.js", "computer", "mcp", "--connect", "/s"] };
    const c = claudeArgs({ server, model: "m" });
    assert.equal(c[c.indexOf("--tools") + 1], "");
    assert.equal(c[c.indexOf("--setting-sources") + 1], "");
    for (const f of ["--strict-mcp-config", "--no-chrome", "--disable-slash-commands"]) assert.ok(c.includes(f), f);
    assert.equal(c[c.indexOf("--permission-mode") + 1], "dontAsk");
    assert.equal(c.some((a) => /dangerously|bypass/i.test(a)), false);
    const x = codexArgs({ server }, CODEX_OFF);
    assert.equal(x[x.indexOf("--sandbox") + 1], "read-only");
    assert.ok(x.includes('approval_policy="never"'));
    assert.ok(x.includes("--ignore-user-config"));
    assert.equal(x[x.indexOf("shell_tool") - 1], "--disable");
    assert.equal(x.some((a) => /dangerously|bypass/i.test(a)), false);

    const init = (tools) => JSON.stringify({ type: "system", subtype: "init", tools });
    assert.equal(readEvent("claude", init(["mcp__clipy__look"])), null);
    assert.equal(readEvent("claude", init(["mcp__clipy__look", "Bash"])).kind, "foreign");
    assert.equal(readEvent("claude", init(undefined)).kind, "foreign");
    assert.equal(readEvent("codex", JSON.stringify({ type: "item.started", item: { type: "command_execution" } })).kind, "foreign");
    assert.equal(readEvent("codex", JSON.stringify({ type: "item.started", item: { type: "mcp_tool_call", server: "other", tool: "x" } })).kind, "foreign");
    assert.equal(readEvent("codex", JSON.stringify({ type: "item.started", item: { type: "mcp_tool_call", server: "clipy", tool: "look" } })), null);
  });

  await test("a whole task goes to the person's choice, else to the agent that asks, else to the first one there", () => {
    const pick = (choice, client, there) => pickWorker({ agent: null, endpoint: null, ...choice }, client, { KEY: "k", OTHER: "" }, (a) => there.includes(a));
    const both = ["claude", "codex"];
    assert.equal(pick({}, "claude-code", both).agent, "claude");
    assert.equal(pick({}, "codex-mcp-client", both).agent, "codex");
    assert.equal(pick({}, "codex-mcp-client", ["claude"]).agent, "claude");
    assert.equal(pick({}, null, both).agent, "claude");
    assert.deepEqual(pick({ agent: "codex", model: "m" }, "claude-code", both), { agent: "codex", model: "m" });
    assert.throws(() => pick({ agent: "codex" }, "claude-code", ["claude"]), { code: "no_agent" });
    assert.throws(() => pick({}, "claude-code", []), { code: "no_agent" });
    const endpoint = { baseUrl: "http://x/v1", model: "m", keyName: "KEY" };
    assert.deepEqual(pick({ endpoint }, "claude-code", both), { endpoint: { baseUrl: "http://x/v1", model: "m", apiKey: "k" } });
    assert.throws(() => pick({ endpoint: { ...endpoint, keyName: "OTHER" } }, null, both), { code: "missing_model_key" });
  });

  await test("of controls that look alike, only the one that was seen is used", () => {
    const list = (names) =>
      readWindowState(
        { data: { elements: names.flatMap((name, i) => [
          { element_index: 2 * i, element_token: `r${i}`, role: "row", label: name },
          { element_index: 2 * i + 1, element_token: `d${i}`, role: "button", label: "Delete", description: "closed menu with 3 items; Remove it" },
        ]) }, image: null, text: "", isError: false }, 1, 1);
    const [before, second] = [list(["a.txt", "b.txt"]), (s) => s.rows[3]];
    assert.equal(second(before).description, "Remove it");
    assert.equal(findAgain(before, second(before), list(["a.txt", "b.txt"])).token, "d1");
    assert.equal(findAgain(before, second(before), list(["a.txt"])), null, "the one that is left is another one");
    assert.equal(findAgain(before, second(before), list(["b.txt", "c.txt"])), null, "the list moved up");
    assert.equal(findAgain(list(["a.txt"]), list(["a.txt"]).rows[1], list(["a.txt"])).token, "d0");
  });

  await test("a switch that was turned since is not pressed", () => {
    const read = (role, says, label = "Wi-Fi") =>
      readWindowState({ data: { elements: [{ element_index: 0, element_token: "a", role, label, ...says }] }, image: null, text: "", isError: false }, 1, 1);
    const again = (role, was, now) => findAgain(read(role, was), read(role, was).rows[0], read(role, now));
    // A Mac has the state in the value, Linux in `selected`.
    for (const role of ["AXCheckBox", "AXSwitch", "check box", "toggle button"]) {
      assert.equal(again(role, { value: "0" }, { value: "1" }), null, role);
      assert.equal(again(role, { selected: true }, { selected: false }), null, role);
      assert.equal(again(role, { value: "1" }, { value: "1" }).token, "a", role);
    }
    for (const role of ["AXTextField", "AXSlider", "AXRadioButton", "push button"]) {
      assert.equal(again(role, { value: "0" }, { value: "1" }).token, "a", role);
    }
  });

  await test("an app is known by its file name too, which a Mac does not translate", async () => {
    assert.equal(programName("/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal\n"), "Terminal");
    assert.equal(programName("/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator"), "Simulator");
    assert.equal(programName("/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent"), "SecurityAgent");
    assert.equal(programName("/usr/libexec/logd"), null);
    assert.equal(programName(""), null);
    assert.equal(await programOf(process.pid, "linux"), null);
    const state = readWindowState({ data: { app_name: "ターミナル", elements: [{ element_index: 0, element_token: "a", role: "AXTextArea" }] }, image: null, text: "", isError: false }, 1, 1);
    state.program = "Terminal";
    assert.equal(targetOf(state, state.rows[0]).program, "Terminal");
    assert.equal(targetOf(state, null).program, "Terminal");
  });

  await test("what a password field holds never reaches the agent, whatever the app calls the field", () => {
    const read = (elements, observations = []) =>
      readWindowState(
        { data: { window_title: "Sign in", elements: elements.map((e, i) => ({ element_index: i, element_token: `s:${i}`, enabled: true, ...e })), observations }, image: null, text: "", isError: false }, 1, 1);
    const field = { role: "text field", label: "Password", value: "do-not-reveal" };
    for (const [what, s] of [
      ["by its name", read([field])],
      ["by its placeholder", read([{ ...field, label: "", placeholder: "Your password" }])],
      ["by the words beside it", read([{ role: "group", label: "" }, { ...field, label: "", parent_index: 0 }], [{ role: "label", label: "Password", parent_index: 0, depth: 1 }])],
      ["by what stands inside it", read([{ ...field, value: "" }, { role: "group", label: "do-not-reveal", parent_index: 0 }], [{ role: "static text", label: "do-not-reveal", parent_index: 1, depth: 3 }])],
      ["by the driver's word", read([{ role: "AXTextField", label: "", value: "", is_password: true }], [{ role: "static text", label: "do-not-reveal", parent_index: 0, depth: 2 }])],
    ]) {
      assert.doesNotMatch(renderTree(s), /do-not-reveal/, what);
      assert.doesNotMatch(JSON.stringify([s.rows, s.texts, s.rows.map((r) => targetOf(s, r))]), /do-not-reveal/, what);
      assert.match(renderTree(s), /only the person types here/, what);
    }
    const plain = read([{ role: "text field", label: "City", value: "Lisbon" }]);
    assert.match(renderTree(plain), /Lisbon/);
  });

  await test("on Windows the program behind an npm wrapper is started, without a shell", async () => {
    const { agentProgram } = await import("../dist/computer/agentProgram.js");
    const bin = join(work, "npm");
    const put = (path, text) => {
      mkdirSync(dirname(join(bin, path)), { recursive: true });
      writeFileSync(join(bin, path), text);
    };
    const wrapper = (target) => `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\nendLocal & "%_prog%"  "%dp0%\\${target}" %*\r\n`;
    put("codex.cmd", wrapper("node_modules\\@openai\\codex\\bin\\codex.js"));
    put("node_modules/@openai/codex/bin/codex.js", "");
    put("claude.cmd", '@ECHO off\r\n"%~dp0\\node_modules\\claude\\claude.exe"   %*\r\n');
    put("node_modules/claude/claude.exe", "");
    const env = { Path: `${join(work, "nothing")}:${bin}` };
    assert.deepEqual(agentProgram("codex", env, "win32"), { command: process.execPath, before: [join(bin, "node_modules/@openai/codex/bin/codex.js")] });
    assert.deepEqual(agentProgram("claude", env, "win32"), { command: join(bin, "node_modules/claude/claude.exe"), before: [] });
    put("claude.exe", "");
    assert.equal(agentProgram("claude", env, "win32").command, join(bin, "claude.exe"));
    assert.deepEqual(agentProgram("claude", { PATH: "" }, "win32"), { command: "claude", before: [] });
    assert.deepEqual(agentProgram("claude", env, "linux"), { command: "claude", before: [] });
  });

  await test("Esc counts when pressed twice within a second", () => {
    const d = new DoublePress();
    assert.deepEqual([0, 1500, 2400, 2500, 3400].map((t) => d.press(t)), [false, false, true, false, true]);
  });

  console.log(`computer-units: ${checks} checks pass`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
