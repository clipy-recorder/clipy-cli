// What the meeting tests use in place of a transcription service, a model and
// the person's own claude, so the CLI's real code for all three runs.
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

/** An OpenAI-compatible server: every piece of sound says `words`, every question gets `answer`. */
export async function startServices({ words, answer }) {
  const state = { sounds: [], questions: [], speechStatus: 200 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/v1/audio/transcriptions") {
      if (state.speechStatus !== 200) return send(state.speechStatus, { error: "no" });
      state.sounds.push({ bytes: body.length, wav: body.includes("RIFF") });
      return send(200, { text: words, language: "english", segments: [{ start: 0, end: 2, text: words }] });
    }
    if (req.url === "/v1/chat/completions") {
      state.questions.push(JSON.parse(body.toString("utf8")));
      return send(200, { choices: [{ message: { content: JSON.stringify({ answer }) } }] });
    }
    send(404, {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    state,
    close: () => server.close(),
    speechEnv: { CLIPY_TRANSCRIBE: "openai-compatible", CLIPY_TRANSCRIBE_BASE_URL: url, CLIPY_TRANSCRIBE_MODEL: "whisper-1", CLIPY_TRANSCRIBE_API_KEY: "test" },
    modelEnv: { CLIPY_MODEL_PROVIDER: "custom", CLIPY_MODEL_BASE_URL: url, CLIPY_MODEL: "test-model", CLIPY_MODEL_API_KEY: "test" },
  };
}

/** A `claude` in `dir` that writes what it was given to `file` and answers `answer`. */
export function writeFakeClaude(dir, file, answer) {
  const path = join(dir, "claude");
  writeFileSync(
    path,
    `#!${process.execPath}
if (process.argv.includes("--version")) process.exit(0);
let task = "";
process.stdin.on("data", (d) => (task += d)).on("end", () => {
  require("node:fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify({ args: process.argv.slice(2), task, cwd: process.cwd() }));
  console.log(JSON.stringify({ type: "system", subtype: "init", tools: [] }));
  console.log(JSON.stringify({ type: "result", is_error: false, result: ${JSON.stringify(answer)} }));
});
`,
  );
  chmodSync(path, 0o755);
}
