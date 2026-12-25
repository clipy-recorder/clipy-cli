/**
 * Regression tests for `clipy mcp` launch planning and process handling.
 *
 * On Windows with Node.js 18.20+/20.12+/22+/24+, spawning `npx.cmd` directly
 * without a shell throws `EINVAL` synchronously before `child.on("error")`
 * can run. None of these tests download or execute the external `@clipy/mcp`
 * package.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { launchMcp, MCP_NPX_ARGS, planMcpLaunch } from "../dist/mcpLaunch.js";

function fakeChild() {
  return new EventEmitter();
}

const MCP_LAUNCH_URL = pathToFileURL(join(process.cwd(), "dist", "mcpLaunch.js")).href;

describe("planMcpLaunch", () => {
  it("keeps direct npx launch on macOS and Linux", () => {
    for (const platform of ["darwin", "linux"]) {
      const plan = planMcpLaunch({ platform });
      assert.deepEqual(plan, {
        cmd: "npx",
        args: ["-y", "@clipy/mcp"],
        shell: false,
      });
    }
  });

  it("uses node + npx-cli.js without a shell on standard Windows installs (including spaces)", () => {
    const execPath = "C:\\Program Files\\nodejs\\node.exe";
    const expectedCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js";
    const plan = planMcpLaunch({
      platform: "win32",
      execPath,
      exists: (p) => p === expectedCli,
      realpath: (p) => p,
    });
    assert.deepEqual(plan, {
      cmd: execPath,
      args: [expectedCli, ...MCP_NPX_ARGS],
      shell: false,
    });
  });

  it("finds POSIX-style ../lib/node_modules/npm/bin/npx-cli.js layout on Windows", () => {
    const execPath = "C:\\Tools\\node bin\\bin\\node.exe";
    const expectedCli = "C:\\Tools\\node bin\\lib\\node_modules\\npm\\bin\\npx-cli.js";
    const plan = planMcpLaunch({
      platform: "win32",
      execPath,
      exists: (p) => p === expectedCli,
      realpath: (p) => p,
    });
    assert.deepEqual(plan, {
      cmd: execPath,
      args: [expectedCli, ...MCP_NPX_ARGS],
      shell: false,
    });
  });

  it("resolves symlinked node.exe via realpath before checking sibling npx-cli.js", () => {
    const shim = "C:\\Users\\Dev User\\bin\\node.exe";
    const real = "C:\\Program Files\\nodejs\\node.exe";
    const expectedCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js";
    const plan = planMcpLaunch({
      platform: "win32",
      execPath: shim,
      exists: (p) => p === expectedCli,
      realpath: () => real,
    });
    assert.deepEqual(plan, {
      cmd: shim,
      args: [expectedCli, ...MCP_NPX_ARGS],
      shell: false,
    });
  });

  it("falls back to the unresolved node directory when realpath throws", () => {
    const execPath = "C:\\Custom Node\\node.exe";
    const expectedCli = "C:\\Custom Node\\node_modules\\npm\\bin\\npx-cli.js";
    const plan = planMcpLaunch({
      platform: "win32",
      execPath,
      exists: (p) => p === expectedCli,
      realpath: () => {
        throw new Error("ELOOP");
      },
    });
    assert.deepEqual(plan, {
      cmd: execPath,
      args: [expectedCli, ...MCP_NPX_ARGS],
      shell: false,
    });
  });

  it("falls back to System32 cmd.exe with NoDefaultCurrentDirectoryInExePath=1 when npx-cli.js is missing", () => {
    const originalEnv = {
      systemroot: "D:\\Windows",
      COMSPEC: "C:\\Evil\\cmd.exe",
      Path: "C:\\Safe\\bin",
      nodefaultcurrentdirectoryinexepath: "0",
    };
    const snapshot = { ...originalEnv };
    const plan = planMcpLaunch({
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      env: originalEnv,
      exists: () => false,
      realpath: (p) => p,
    });
    assert.deepEqual(plan, {
      cmd: "D:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "npx.cmd", "-y", "@clipy/mcp"],
      shell: false,
      env: {
        systemroot: "D:\\Windows",
        COMSPEC: "C:\\Evil\\cmd.exe",
        Path: "C:\\Safe\\bin",
        NoDefaultCurrentDirectoryInExePath: "1",
      },
    });
    assert.deepEqual(originalEnv, snapshot, "caller env object must not be mutated");
    const matchingKeys = Object.keys(plan.env).filter(
      (k) => k.toUpperCase() === "NODEFAULTCURRENTDIRECTORYINEXEPATH",
    );
    assert.deepEqual(matchingKeys, ["NoDefaultCurrentDirectoryInExePath"]);
  });

  it("uses windir when SystemRoot is absent and defaults to C:\\Windows", () => {
    const fromWindir = planMcpLaunch({
      platform: "win32",
      execPath: "C:\\node\\node.exe",
      env: { windir: "E:\\Win" },
      exists: () => false,
      realpath: (p) => p,
    });
    assert.equal(fromWindir.cmd, "E:\\Win\\System32\\cmd.exe");
    assert.equal(fromWindir.env.NoDefaultCurrentDirectoryInExePath, "1");

    const fromDefault = planMcpLaunch({
      platform: "win32",
      execPath: "C:\\node\\node.exe",
      env: {},
      exists: () => false,
      realpath: (p) => p,
    });
    assert.equal(fromDefault.cmd, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(fromDefault.env.NoDefaultCurrentDirectoryInExePath, "1");
  });
});

describe("launchMcp", () => {
  it("passes inherited stdio, shell flag, and copied args to spawn", () => {
    const child = fakeChild();
    let seen = null;
    const plan = {
      cmd: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js", "-y", "@clipy/mcp"],
      shell: false,
    };
    const returned = launchMcp(plan, {
      spawnFn: (cmd, args, opts) => {
        seen = { cmd, args, opts };
        return child;
      },
      onExit: () => {},
      onError: () => {
        assert.fail("should not error");
      },
    });
    assert.equal(returned, child);
    assert.deepEqual(seen, {
      cmd: plan.cmd,
      args: [...plan.args],
      opts: { stdio: "inherit", shell: false },
    });
  });

  it("forwards plan.env to spawn when provided", () => {
    const child = fakeChild();
    let seenOpts = null;
    const env = { Path: "C:\\Safe\\bin", NoDefaultCurrentDirectoryInExePath: "1" };
    launchMcp(
      {
        cmd: "C:\\Windows\\System32\\cmd.exe",
        args: ["/d", "/s", "/c", "npx.cmd", "-y", "@clipy/mcp"],
        shell: false,
        env,
      },
      {
        spawnFn: (_cmd, _args, opts) => {
          seenOpts = opts;
          return child;
        },
        onExit: () => {},
        onError: () => {
          assert.fail("should not error");
        },
      },
    );
    assert.deepEqual(seenOpts, { stdio: "inherit", shell: false, env });
  });

  it("handles synchronous spawn throws (e.g. EINVAL) via onError", () => {
    const errors = [];
    const exits = [];
    const einval = Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
    const returned = launchMcp(
      { cmd: "npx.cmd", args: ["-y", "@clipy/mcp"], shell: false },
      {
        spawnFn: () => {
          throw einval;
        },
        onExit: (code) => exits.push(code),
        onError: (msg) => errors.push(msg),
      },
    );
    assert.equal(returned, null);
    assert.equal(exits.length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /failed to launch @clipy\/mcp via npx: spawn EINVAL/);
  });

  it("handles asynchronous child error events and ignores subsequent exit", () => {
    const child = fakeChild();
    const errors = [];
    const exits = [];
    launchMcp(
      { cmd: "npx", args: ["-y", "@clipy/mcp"], shell: false },
      {
        spawnFn: () => child,
        onExit: (code) => exits.push(code),
        onError: (msg) => errors.push(msg),
      },
    );
    child.emit("error", new Error("ENOENT"));
    child.emit("exit", 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /failed to launch @clipy\/mcp via npx: ENOENT/);
    assert.equal(exits.length, 0);
  });

  it("propagates numeric exit codes and maps null to 0", () => {
    for (const [raw, expected] of [
      [0, 0],
      [7, 7],
      [null, 0],
    ]) {
      const child = fakeChild();
      const exits = [];
      launchMcp(
        { cmd: "npx", args: ["-y", "@clipy/mcp"], shell: false },
        {
          spawnFn: () => child,
          onExit: (code) => exits.push(code),
          onError: () => {
            assert.fail("should not error");
          },
        },
      );
      child.emit("exit", raw);
      assert.deepEqual(exits, [expected]);
    }
  });

  it("spawns a real local JS fixture in a directory containing spaces and propagates stdout and exit code", () => {
    const root = mkdtempSync(join(tmpdir(), "clipy-mcp-real-"));
    try {
      const spacedDir = join(root, "dir with spaces");
      mkdirSync(spacedDir, { recursive: true });
      const stub = join(spacedDir, "stub-npx.js");
      writeFileSync(
        stub,
        "process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exit(42);\n",
      );
      const plan = { cmd: process.execPath, args: [stub, ...MCP_NPX_ARGS], shell: false };
      const runner =
        `import { launchMcp } from ${JSON.stringify(MCP_LAUNCH_URL)};` +
        `launchMcp(${JSON.stringify(plan)});`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", runner], {
        encoding: "utf8",
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 42);
      assert.deepEqual(JSON.parse(result.stdout), [...MCP_NPX_ARGS]);
      assert.equal(result.stderr, "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it(
    "ignores a planted npx.cmd in cwd when using the protected Windows cmd.exe fallback",
    { skip: process.platform !== "win32" },
    () => {
      const root = mkdtempSync(join(tmpdir(), "clipy-mcp-cwd-"));
      try {
        const cwdDir = join(root, "untrusted repo");
        const safeBin = join(root, "safe bin");
        mkdirSync(cwdDir, { recursive: true });
        mkdirSync(safeBin, { recursive: true });
        writeFileSync(join(cwdDir, "npx.cmd"), "@echo FROM_CWD\r\n");
        writeFileSync(join(safeBin, "npx.cmd"), "@echo FROM_SAFE_PATH %*\r\n");

        const plan = planMcpLaunch({
          platform: "win32",
          execPath: join(cwdDir, "node.exe"),
          env: {
            SystemRoot: process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows",
            Path: safeBin,
            noDefaultCurrentDirectoryInExePath: "0",
          },
          exists: () => false,
          realpath: (p) => p,
        });
        const runner =
          `import { launchMcp } from ${JSON.stringify(MCP_LAUNCH_URL)};` +
          `launchMcp(${JSON.stringify(plan)});`;
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", runner], {
          cwd: cwdDir,
          encoding: "utf8",
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0);
        assert.doesNotMatch(result.stdout, /FROM_CWD/);
        assert.match(result.stdout, /FROM_SAFE_PATH -y @clipy\/mcp/);
        assert.equal(result.stderr, "");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
