import OpenAI from "openai";
import PQueue from "p-queue";

export interface TurnListener {
  accepted(): void;
  text(piece: string): void;
  done(): void;
  failed(message: string): void;
}

// Cloudflare Access and OpenClaw read the login from the request; there is no key to give.
// No retries: the agent would get the same words twice.
// Made on first use, so importing this file outside a browser does not touch location.
let openai: OpenAI | undefined;
const client = () => (openai ??= new OpenAI({
  baseURL: `${location.origin}/v1`, apiKey: "none", dangerouslyAllowBrowser: true, maxRetries: 0,
}));

/** One answer at a time. New words cancel the running one, and OpenClaw then stops the agent. */
export class Agent {
  private queue = new PQueue({ concurrency: 1 });
  private running = new AbortController();

  ask(words: string, to: { agentId: string; sessionKey: string }, on: TurnListener) {
    this.cancel();
    const { signal } = this.running;
    void this.queue.add(async () => {
      if (signal.aborted) return;
      try {
        const answer = await client().chat.completions.create(
          { model: `openclaw/${to.agentId}`, stream: true, messages: [{ role: "user", content: words }] },
          { signal, headers: { "x-openclaw-session-key": to.sessionKey } },
        );
        on.accepted();
        for await (const { choices } of answer) {
          const piece = choices[0]?.delta?.content;
          if (piece && !signal.aborted) on.text(piece);
        }
        if (!signal.aborted) on.done();
      } catch (error) {
        if (!signal.aborted) on.failed(error instanceof Error ? error.message : String(error));
      }
    });
  }

  cancel() {
    this.running.abort();
    this.running = new AbortController();
  }
}
