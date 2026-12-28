import assert from "node:assert/strict";
import test from "node:test";
import { CallSession } from "../dist/call-session.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeClock() {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    set: (fn, ms) => { timers.set(nextId, { fn, at: now + ms }); return nextId++; },
    clear: (id) => timers.delete(id),
    async advance(ms) {
      const end = now + ms;
      await settle();
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

function rig({ endSession = async () => {}, mint, send = async () => {} } = {}) {
  const clock = fakeClock();
  const h = { clock, frame: [], said: [], stops: 0, records: [], ended: [], mints: 0, status: "", caption: "", orientation: "landscape", shapes: [] };
  h.starts = () => h.frame.filter((m) => m.type === "anam:start");
  h.session = new CallSession({
    clock,
    toFrame: (m) => h.frame.push(m),
    mint: async (_persona, orientation) => { h.mints++; h.shapes.push(orientation); return mint ? mint(h.mints) : { sessionToken: `tok${h.mints}` }; },
    orientation: () => h.orientation,
    endSession: (id) => { h.ended.push({ id, startsBefore: h.starts().length }); return endSession(id); },
    send: (runId, text) => { h.said.push({ runId, text }); return send(runId, text); },
    stopAgent: async () => { h.stops++; },
    record: (r) => h.records.push(r),
    onState() {}, onFace() {}, log() {},
    onStatus: (text) => { h.status = text; },
    onCaption: (text) => { h.caption = text; },
  });
  h.from = (type, extra = {}) => h.session.frameMessage({ type, session: h.starts().at(-1).session, ...extra });
  h.connect = () => h.from("anam:connected", { sessionId: `s${h.starts().length}` });
  h.user = (text) => { h.from("anam:message-done"); h.from("anam:user", { text }); return h.said.at(-1)?.runId; };
  h.chat = (runId, state, extra = {}) => h.session.chatEvent({ runId, state, ...extra });
  h.delta = (runId, deltaText, replace) => h.chat(runId, "delta", { deltaText, replace });
  h.spoken = () => h.frame.filter((m) => m.type === "anam:talk" && m.text).map((m) => m.text);
  h.call = async () => { h.session.start(); await settle(); h.connect(); await settle(); };
  return h;
}

const REFUSAL = 'Concurrency limit reached, please upgrade your plan ("Your organization has reached its concurrent session limit.")';

test("a screen turned before the call gets a token for its new shape", async () => {
  const h = rig();
  h.session.setPersona({ id: "main", label: "main", agentId: "main" });
  h.orientation = "portrait";
  await h.call();
  assert.deepEqual(h.shapes, ["landscape", "portrait"]);
  assert.equal(h.starts()[0].token, "tok2");
});

test("an answer is spoken as it is written, then ended", async () => {
  const h = rig();
  await h.call();
  const run = h.user("hello");
  h.chat(run, "status");
  h.delta(run, "Hi ");
  h.delta(run, "there.");
  h.delta(run, "", true);
  h.chat(run, "final", { message: { content: [{ type: "text", text: "Hi there." }] } });
  assert.deepEqual(h.spoken(), ["Hi ", "there."]);
  assert.equal(h.frame.at(-1).end, true);
});

test("an answer that was not streamed is spoken from its final text", async () => {
  const h = rig();
  await h.call();
  h.chat(h.user("hello"), "final", { message: { content: [{ type: "text", text: "All at once." }] } });
  assert.deepEqual(h.spoken(), ["All at once."]);
});

test("new words during a task: the old answer goes quiet, the one that knows them is spoken", async () => {
  const h = rig();
  await h.call();
  const first = h.user("look it up");
  h.delta(first, "Old start");
  const second = h.user("no, the other one");
  h.delta(first, " old rest");
  h.delta(first, "", true);
  h.chat(second, "final");
  h.delta(first, "New", true);
  h.delta(first, " answer.");
  assert.deepEqual(h.spoken().map((t) => t.trim()), ["Old start", "New", "answer."]);
  const talks = h.frame.filter((m) => m.type === "anam:talk" && m.text);
  assert.notEqual(talks[0].answer, talks[1].answer);
  assert.equal(h.stops, 0);
});

test("words that become their own turn are answered in it", async () => {
  const h = rig();
  await h.call();
  const first = h.user("one");
  h.delta(first, "Old");
  const second = h.user("two");
  h.chat(first, "final");
  h.delta(second, "Second answer.");
  assert.deepEqual(h.spoken(), ["Old", "Second answer."]);
});

test("only a plain stop stops the agent", async () => {
  const h = rig();
  await h.call();
  h.user("Stop.");
  h.user("never mind that");
  assert.equal(h.stops, 2);
  assert.equal(h.said.length, 0);
  h.user("stop using bullet points");
  assert.equal(h.stops, 2);
  assert.equal(h.said.length, 1);
});

test("words OpenClaw does not take are reported", async () => {
  const h = rig({ send: async () => { throw new Error("gateway closed"); } });
  await h.call();
  h.user("hello");
  await settle();
  assert.equal(h.caption, "Not sent: gateway closed");
});

test("the session changes at 2:30, or at 2:52 while somebody speaks", async () => {
  const quiet = rig();
  await quiet.call();
  await quiet.clock.advance(149_000);
  assert.equal(quiet.starts().length, 1);
  await quiet.clock.advance(2_000);
  assert.equal(quiet.starts().length, 2);
  const speaking = rig();
  await speaking.call();
  await speaking.clock.advance(140_000);
  speaking.from("anam:speech-started");
  await speaking.clock.advance(31_000);
  assert.equal(speaking.starts().length, 1);
  await speaking.clock.advance(2_000);
  assert.equal(speaking.starts().length, 2);
});

test("text written during a change of session is spoken in the next one", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(148_000);
  const run = h.user("late question");
  await h.clock.advance(3_000);
  assert.equal(h.starts().length, 2);
  h.delta(run, "Late ");
  h.delta(run, "answer.");
  h.chat(run, "final");
  assert.deepEqual(h.spoken(), []);
  h.connect();
  assert.deepEqual(h.spoken(), ["Late answer."]);
  assert.equal(h.frame.at(-1).end, true);
});

test("a change of session ends the old one before the next starts", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(151_000);
  assert.deepEqual(h.ended, [{ id: "s1", startsBefore: 1 }]);
  assert.equal(h.starts().length, 2);
});

test("a slow or failing end of session delays the next start by 5 s at most", async () => {
  const slow = rig({ endSession: () => new Promise(() => {}) });
  await slow.call();
  await slow.clock.advance(154_000);
  assert.equal(slow.starts().length, 1);
  await slow.clock.advance(2_000);
  assert.equal(slow.starts().length, 2);
  const failing = rig({ endSession: async () => { throw new Error("supply 502"); } });
  await failing.call();
  await failing.clock.advance(151_000);
  assert.equal(failing.starts().length, 2);
});

test("a refused start is tried again after 3, 6 and 10 s, then ends the call", async () => {
  const h = rig();
  h.session.start();
  await settle();
  for (const wait of [3_000, 6_000, 10_000]) {
    const before = h.starts().length;
    h.from("anam:error", { message: REFUSAL });
    // Nothing more from the refused session counts.
    h.from("anam:closed", { reason: "CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION" });
    await h.clock.advance(wait - 100);
    assert.equal(h.starts().length, before);
    await h.clock.advance(100);
    assert.equal(h.starts().length, before + 1);
  }
  h.from("anam:error", { message: REFUSAL });
  assert.equal(h.session.active, false);
  assert.equal(h.records.at(-1).reason, REFUSAL);
});

test("a refused change of session recovers", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(151_000);
  h.from("anam:error", { message: REFUSAL });
  await h.clock.advance(3_000);
  h.connect();
  await h.clock.advance(1_000);
  assert.equal(h.session.active, true);
  assert.match(h.status, /^Live/);
});

test("Anam closing a session reconnects, but not one that died at once", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(61_000);
  h.from("anam:closed", { reason: "lost" });
  await settle();
  assert.equal(h.starts().length, 2);
  h.connect();
  await h.clock.advance(2_000);
  h.from("anam:closed", { reason: "lost" });
  assert.equal(h.session.active, false);
  assert.equal(h.starts().length, 2);
});

test("a failed token ahead of time is asked for once more, not every second", async () => {
  const h = rig({ mint: (n) => { if (n === 2) throw new Error("supply 502"); return { sessionToken: `tok${n}` }; } });
  await h.call();
  await h.clock.advance(148_000);
  assert.equal(h.mints, 2);
  await h.clock.advance(3_000);
  assert.equal(h.mints, 3);
  assert.equal(h.starts().at(-1).token, "tok3");
});

test("five minutes without speech end the call, across changes of session", async () => {
  const h = rig();
  await h.call();
  const stay = async (seconds) => {
    for (; seconds > 0; seconds--) {
      const before = h.starts().length;
      await h.clock.advance(1_000);
      if (h.starts().length > before) h.connect();
    }
  };
  await stay(290);
  h.user("hello");
  await stay(290);
  assert.equal(h.session.active, true);
  await stay(11);
  assert.equal(h.records.at(-1).reason, "idle");
});

test("ending a call ends the session at Anam", async () => {
  const h = rig();
  await h.call();
  h.session.end("owner");
  assert.deepEqual(h.ended.map(({ id }) => id), ["s1"]);
});
