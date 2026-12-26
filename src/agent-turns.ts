import { randomUUID } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { ReplyText, SpeechFilter, isSessionChangedError, speechText, type AssistantEventData } from "./call-logic.js";

export interface TurnRequest { turnId: string; text: string; agentId: string; sessionKey?: string }
/** `part` counts how often new words changed the answer; text of an older part is stale. */
export interface TurnPiece { turnId: string; text: string; part: number }
export interface TurnReply { text: string; pieces: number; part: number }

interface ActiveTurn {
  controller: AbortController;
  sessionId?: string;
  part: number;
  /** New words are accepted and no message has begun since. */
  steered: boolean;
  pieces: number;
}

export function sessionKeyOf(agentId: string, sessionKey?: string): string {
  const key = sessionKey ?? `agent:${agentId}:main`;
  if (!key.startsWith(`agent:${agentId}:`)) {
    throw new Error(`anam-avatar: session ${key} does not belong to agent ${agentId}`);
  }
  return key;
}

type Harness = Pick<
  typeof import("openclaw/plugin-sdk/agent-harness-runtime"),
  "queueAgentHarnessMessage" | "abortAgentHarnessRun"
>;

const QUEUE_ANSWER_TIMEOUT_MS = 5_000;

/**
 * OpenClaw's `true` only means it will try; the callback has the outcome.
 * No answer counts as a refusal: words heard twice are better than lost.
 */
function queueWords(harness: Harness, sessionId: string, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      console.warn("anam-avatar: OpenClaw did not say if it took the new words; they become the next turn");
      resolve(false);
    }, QUEUE_ANSWER_TIMEOUT_MS);
    const answer = (accepted: boolean) => {
      clearTimeout(timeout);
      resolve(accepted);
    };
    if (!harness.queueAgentHarnessMessage(sessionId, text, { steeringMode: "all", onQueueAccepted: answer })) answer(false);
  });
}

export function createAgentTurns(
  api: OpenClawPluginApi,
  send: (piece: TurnPiece) => void,
  loadHarness: () => Promise<Harness> = () => import("openclaw/plugin-sdk/agent-harness-runtime"),
) {
  const active = new Map<string, ActiveTurn>();

  async function run(request: TurnRequest, turn: ActiveTurn): Promise<{ payloads?: Array<{ text?: string }> }> {
    const { agentId, turnId } = request;
    const sessionKey = sessionKeyOf(agentId, request.sessionKey);
    // Not cached: /new and a reset change the session id.
    const entry = await api.runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey });
    if (!entry?.sessionId) throw new Error(`anam-avatar: no session found for ${sessionKey}`);
    turn.sessionId = entry.sessionId;
    const runId = randomUUID();
    const reply = new ReplyText();
    let filter = new SpeechFilter();
    const emit = (text: string) => {
      if (!text || turn.steered || turn.controller.signal.aborted) return;
      turn.pieces++;
      send({ turnId, text, part: turn.part });
    };
    const stopEvents = api.runtime.events.onAgentEvent((event) => {
      const e = event as { runId?: string; stream?: string; data?: AssistantEventData };
      if (e.runId !== runId) return;
      if (e.stream === "assistant") emit(filter.push(reply.next(e.data ?? {})));
      // Otherwise the last word before a tool is heard after the tool.
      else if (e.stream === "tool") emit(filter.flush());
    });
    try {
      const result = await api.runtime.agent.runEmbeddedAgent({
        agentId,
        sessionKey,
        sessionId: entry.sessionId,
        runId,
        workspaceDir: api.runtime.agent.resolveAgentWorkspaceDir(api.config, agentId),
        timeoutMs: api.runtime.agent.resolveAgentTimeoutMs({ cfg: api.config }),
        abortSignal: turn.controller.signal,
        prompt: request.text,
        config: api.config,
        onAssistantMessageStart: () => {
          if (!turn.steered) return;
          turn.steered = false;
          turn.part++;
          filter = new SpeechFilter();
        },
      } as Parameters<typeof api.runtime.agent.runEmbeddedAgent>[0]);
      emit(filter.flush());
      return result as { payloads?: Array<{ text?: string }> };
    } finally {
      if (typeof stopEvents === "function") stopEvents();
    }
  }

  return {
    async reply(request: TurnRequest): Promise<TurnReply> {
      const turn: ActiveTurn = { controller: new AbortController(), part: 0, steered: false, pieces: 0 };
      active.set(request.turnId, turn);
      const { signal } = turn.controller;
      try {
        const result = await run(request, turn).catch((error) => {
          // A second run after speech began would say the start again.
          if (turn.pieces || signal.aborted || !isSessionChangedError(error)) throw error;
          console.warn(`anam-avatar: session changed under a turn, retrying once: ${String(error)}`);
          return run(request, turn);
        });
        if (signal.aborted) return { text: "", pieces: 0, part: turn.part };
        const text = speechText((result.payloads ?? []).map((payload) => payload.text ?? "").join("\n")).trim();
        if (!text && !turn.pieces) throw new Error("anam-avatar: agent returned no text");
        return { text, pieces: turn.pieces, part: turn.part };
      } catch (error) {
        if (signal.aborted) return { text: "", pieces: 0, part: turn.part };
        throw error;
      } finally {
        active.delete(request.turnId);
      }
    },

    async steer({ turnId, text }: { turnId: string; text: string }): Promise<{ accepted: boolean; part: number }> {
      const harness = await loadHarness();
      const turn = active.get(turnId);
      if (!turn?.sessionId || turn.controller.signal.aborted) return { accepted: false, part: turn?.part ?? 0 };
      const accepted = await queueWords(harness, turn.sessionId, text);
      // The turn can end while OpenClaw decides.
      if (!accepted || active.get(turnId) !== turn || turn.controller.signal.aborted) return { accepted: false, part: turn.part };
      turn.steered = true;
      return { accepted: true, part: turn.part + 1 };
    },

    async interrupt({ turnId }: { turnId: string }): Promise<{ aborted: boolean }> {
      const turn = active.get(turnId);
      if (!turn) return { aborted: false };
      turn.controller.abort();
      // OpenClaw can ignore the signal once it has admitted the run.
      const harness = await loadHarness();
      if (turn.sessionId) harness.abortAgentHarnessRun(turn.sessionId);
      return { aborted: true };
    },
  };
}
