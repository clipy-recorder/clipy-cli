import assert from "node:assert/strict";
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { finalizedBrowserVideoPath } from "../dist/browserVideo.js";

test("rejects missing and empty WebM files after browser capture", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "clipy-browser-video-"));
  const path = join(dir, "page.webm");
  t.after(() => {
    rmSync(path, { force: true });
    rmdirSync(dir);
  });
  const video = { path: async () => path };

  await assert.rejects(finalizedBrowserVideoPath(null), /recordVideo unavailable/);
  await assert.rejects(finalizedBrowserVideoPath(video), /browser did not produce a video/);
  writeFileSync(path, "");
  await assert.rejects(finalizedBrowserVideoPath(video), /browser did not produce a video/);
  writeFileSync(path, Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  assert.equal(await finalizedBrowserVideoPath(video), path);
});
