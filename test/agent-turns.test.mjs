import assert from "node:assert/strict";
import test from "node:test";
import { createAgentTurns } from "../dist/agent-turns.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Starts one turn. OpenClaw says yes to new words at once; `report` gives its real answer. */
async function runningTurn() {
  let report;
  let params;
  let finish;
  let emit;
  const pieces = [];
  const api = {
    config: {},
    runtime: {
      events: { onAgentEvent: (listener) => { emit = listener; return () => {}; } },
      agent: {
        session: { getSessionEntryAsync: async () => ({ sessionId: "s1" }) },
        resolveAgentWorkspaceDir: () => "/",
        resolveAgentTimeoutMs: () => 1000,
        runEmbeddedAgent: (input) => {
          params = input;
          return new Promise((resolve) => { finish = () => resolve({ payloads: [{ text: "Done." }] }); });
        },
      },
    },
  };
  const harness = {
    queueAgentHarnessMessage: (_id, _text, options) => { report = options.onQueueAccepted; return true; },
    abortAgentHarnessRun: () => true,
  };
  const turns = createAgentTurns(api, (piece) => pieces.push(piece), async () => harness);
  const reply = turns.reply({ turnId: "t1", text: "old question", agentId: "main" });
  await settle();
  const steered = turns.steer({ turnId: "t1", text: "new words" });
  await settle();
  return {
    reply, steered, pieces,
    report: (accepted) => report(accepted),
    finish: () => finish(),
    message(itemId, text) {
      params.onAssistantMessageStart();
      emit({ runId: params.runId, stream: "assistant", data: { itemId, text } });
    },
  };
}

test("words OpenClaw refuses after its first yes are not counted as answered", async () => {
  const h = await runningTurn();
  h.report(false);
  assert.deepEqual(await h.steered, { accepted: false, part: 0 });
  h.message("m1", "Old answer. ");
  assert.deepEqual(h.pieces.map((piece) => piece.part), [0]);
  h.finish();
  assert.equal((await h.reply).part, 0);
});

test("the message after accepted words is the one that answers them", async () => {
  const h = await runningTurn();
  h.report(true);
  assert.deepEqual(await h.steered, { accepted: true, part: 1 });
  h.message("m1", "New answer. ");
  h.finish();
  assert.equal((await h.reply).part, 1);
});

test("words accepted as the turn ends are not lost with it", async () => {
  const h = await runningTurn();
  h.finish();
  await h.reply;
  h.report(true);
  assert.equal((await h.steered).accepted, false);
});
