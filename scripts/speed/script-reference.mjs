/**
 * The other end of the scale: the same tasks as a fixed script that already
 * knows every step. No model, no safety gate, no recording. Needs
 * playwright-core: `node script-reference.mjs <folder it is installed in>`.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { realChrome } from "../browser-helpers.mjs";
import { LIVE, startSpeedSite, TASKS } from "./site.mjs";

const { chromium } = createRequire(join(process.argv[2], "package.json"))("playwright-core");
const runs = 5;
const site = await startSpeedSite();
const browser = await chromium.launch({ executablePath: realChrome(), args: ["--headless=new", "--no-sandbox"] });
for (const task of [...TASKS.map((t) => ({ ...t, url: site.url + t.path })), ...LIVE]) {
  const times = [];
  let error = "";
  for (let n = 0; n < runs; n++) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const from = performance.now();
    try {
      await page.goto(task.url, { waitUntil: "domcontentloaded" });
      for (const step of task.steps) {
        const on = page.getByRole(step.role, { name: step.name, exact: true });
        if (step.do === "click") await on.click({ timeout: 10_000 });
        if (step.do === "fill") await on.fill(step.text);
        if (step.do === "press") await on.press(step.key);
      }
      await page.waitForFunction((a) => document.body && document.body.innerText.includes(a), task.answer.trim(), { polling: 50, timeout: 10_000 });
      await page.innerText("body");
      times.push(performance.now() - from);
    } catch (e) {
      error = String(e.message).split("\n")[0];
    }
    await context.close();
  }
  times.sort((a, b) => a - b);
  console.log(`fixed script | ${task.name} | median ${Math.round(times[Math.floor((times.length - 1) / 2)] ?? -1)} ms | slowest ${Math.round(times.at(-1) ?? -1)} ms | failed ${runs - times.length}/${runs} ${error}`);
}
await browser.close();
await site.close();
