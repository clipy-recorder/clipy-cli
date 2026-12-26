/**
 * What `clipy meet join --answer` works with: the transcription the CLI is set
 * up for, and who answers. Everything is checked before the bot joins, so a
 * missing piece is a clear message on the terminal and never a silent bot in
 * the meeting.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AnswerEngines, Prompt } from "./meetingAnswers.js";
import { AGENTS, agentInstalled, codexFeatures, runAgent, type AgentName } from "./computer/agentCli.js";
import { describeProvider, describeTranscription, requireTranscription, type LocalEnv } from "./local/commands.js";
import type { ModelProvider } from "./local/ports.js";

/** Smaller than the agents get: many models a person sets up themselves read far less at once. */
const PROVIDER_TRANSCRIPT_CHARS = 100_000;

export interface AnswerChoice {
  agent?: string;
  model?: string;
  json: boolean;
}

/** The engines for this meeting, and one line that says where the sound and the words go. Throws with what to fix. */
export async function prepareAnswers(choice: AnswerChoice, env: LocalEnv): Promise<{ engines: AnswerEngines; where: string }> {
  if (choice.agent && !(AGENTS as readonly string[]).includes(choice.agent)) {
    throw new Error(`--agent must be ${AGENTS.join(" or ")} (got "${choice.agent}")`);
  }
  const config = await requireTranscription(env, choice.json);
  // A provider the person set up for their transcripts comes before an agent
  // that merely happens to be installed: it may be a model on this machine.
  const provider: ModelProvider | null =
    !choice.agent && config.model ? { ...config.model, ...(choice.model ? { model: choice.model } : {}) } : null;
  const agent = provider ? null : pickAgent(choice.agent as AgentName | undefined);
  const deps = env.deps();
  const local = config.transcription.kind === "local";

  return {
    where:
      `questions: transcription is ${describeTranscription(config.transcription)}; answers come from ` +
      (provider ? describeProvider(provider, config.modelPreset) : `${agent}, on your own account (the transcript and the question are sent there)`),
    engines: {
      // One at a time and few threads on this machine, so the recording keeps the processor it needs.
      parallel: local ? 1 : 3,
      ...(provider ? { transcriptChars: PROVIDER_TRANSCRIPT_CHARS } : {}),
      privatePaths: [homedir(), tmpdir()],
      async transcribe(pcm, signal) {
        const { wavFromPcm } = await import("./local/vendor/transcribe/audio.js");
        const dir = await mkdtemp(join(tmpdir(), "clipy-meeting-piece-"));
        try {
          const wav = join(dir, "piece.wav");
          await writeFile(wav, wavFromPcm(pcm), { mode: 0o600 });
          const threads = availableParallelism() >= 8 ? 2 : 1;
          return (await deps.transcribe(wav, config.transcription, { signal, threads })).segments;
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      },
      answer: (prompt, signal) => (provider ? askProvider(provider, prompt, signal) : askAgent(agent as AgentName, choice.model, prompt, signal)),
    },
  };
}

function pickAgent(wanted: AgentName | undefined): AgentName {
  const agent = wanted ?? AGENTS.find((a) => agentInstalled(a));
  if (!agent) {
    throw new Error("nothing is set up to answer: install Claude Code or Codex, or set up a model with clipy local setup --model-provider <name>");
  }
  if (wanted && !agentInstalled(wanted)) throw new Error(`the ${wanted} command is not installed`);
  if (agent === "codex") codexFeatures(process.env);
  return agent;
}

/** The person's own claude or codex, with no tools and in an empty folder. */
async function askAgent(agent: AgentName, model: string | undefined, prompt: Prompt, signal: AbortSignal): Promise<string> {
  const end = await runAgent({ agent, system: prompt.system, task: prompt.user, model, signal });
  if (!end.ok) throw new Error(end.text);
  return end.text;
}

async function askProvider(provider: ModelProvider, prompt: Prompt, signal: AbortSignal): Promise<string> {
  const { chatJSON, withModelProvider } = await import("./local/vendor/moments/llm.js");
  const { parsed } = await withModelProvider(provider, () =>
    chatJSON<{ answer?: unknown }>({
      temperature: 0,
      // Reasoning models spend part of this before the answer.
      maxTokens: 2_000,
      signal,
      messages: [
        { role: "system", content: `${prompt.system}\n- Reply with a JSON object: {"answer": "your answer"}.` },
        { role: "user", content: prompt.user },
      ],
    }),
  );
  if (typeof parsed?.answer !== "string") throw new Error("the model gave no answer");
  return parsed.answer;
}
