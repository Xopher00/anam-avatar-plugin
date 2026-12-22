import assert from "node:assert/strict";
import test from "node:test";
import { CallSession } from "../dist/call-session.js";
import { SpeechFilter, ReplyText } from "../dist/call-logic.js";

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

// `reply` gets the turn and answers when the test says so.
function rig({ connect = true, mintToken } = {}) {
  const clock = fakeClock();
  const sent = [];
  const records = [];
  const turns = [];
  const interrupts = [];
  let mints = 0;
  let status = "";
  const session = new CallSession({
    clock,
    toFrame: (m) => sent.push(m),
    mint: async () => { mints++; return mintToken ? mintToken(mints) : { sessionToken: `tok${mints}` }; },
    reply: (input) => new Promise((resolve, reject) => turns.push({ ...input, resolve, reject })),
    interrupt: async (turnId) => {
      interrupts.push(turnId);
      const turn = turns.find((t) => t.turnId === turnId);
      clock.set(() => turn.resolve({ text: "", pieces: 0 }), 200);
    },
    record: (r) => records.push(r),
    onState() {}, onCaption() {}, log() {},
    onStatus: (s) => { status = s; },
  });
  const starts = () => sent.filter((m) => m.type === "anam:start");
  const frame = (type, extra = {}) => session.frameMessage({ type, session: starts().at(-1).session, ...extra });
  const h = {
    clock, session, sent, records, turns, interrupts, starts, frame,
    mints: () => mints,
    status: () => status,
    spoken: () => sent.filter((m) => m.type === "anam:talk-chunk").map((m) => m.text),
    transcript: () => { session.end("owner"); return records.at(-1).transcript; },
    ready: () => frame("anam:connected", { sessionId: `s${starts().length}` }),
    async call() {
      session.start();
      await settle();
      if (connect) h.ready();
      await settle();
    },
    async say(text) {
      frame("anam:speech-started");
      frame("anam:speech-ended");
      frame("anam:user", { text });
      await settle();
    },
    // Anam reports the reply as fully spoken.
    voiceDone: () => frame("anam:history", { count: 2, lastRole: "persona" }),
    async answer(pieces, turn = turns.at(-1)) {
      for (const piece of pieces) session.replyPiece(turn.turnId, piece);
      turn.resolve({ text: pieces.join(""), pieces: pieces.length });
      await settle();
    },
  };
  return h;
}

test("a streamed reply is spoken once and is one transcript line", async () => {
  const h = rig();
  await h.call();
  await h.say("hi");
  await h.answer(["Hello ", "there. ", "How are you?"]);
  assert.deepEqual(h.spoken(), ["Hello ", "there. ", "How are you?"]);
  assert.equal(h.sent.at(-1).type, "anam:talk-end");
  h.voiceDone();
  assert.equal(h.transcript(), "You: hi\nmain: Hello there. How are you?");
});

test("a reply without pieces is spoken from its final text", async () => {
  const h = rig();
  await h.call();
  await h.say("hi");
  h.turns[0].resolve({ text: "Hello.", pieces: 0 });
  await settle();
  assert.deepEqual(h.spoken(), ["Hello."]);
});

test("pieces that land after the reply are still spoken", async () => {
  const h = rig();
  await h.call();
  await h.say("hi");
  h.session.replyPiece(h.turns[0].turnId, "one ");
  h.turns[0].resolve({ text: "one two", pieces: 2 });
  await settle();
  h.session.replyPiece(h.turns[0].turnId, "two");
  await settle();
  assert.deepEqual(h.spoken(), ["one ", "two"]);
  assert.equal(h.sent.at(-1).type, "anam:talk-end");
});

test("words during a run cancel it once, and nothing said is lost", async () => {
  const h = rig();
  await h.call();
  await h.say("book the flight");
  await h.say("to Oslo");
  await h.say("on Friday");
  assert.equal(h.turns.length, 1, "the next run waits for the cancelled one");
  await h.clock.advance(300);
  assert.deepEqual(h.interrupts, [h.turns[0].turnId]);
  assert.equal(h.turns[1].text, "book the flight\nto Oslo\non Friday");
  assert.equal(h.transcript(), "You: book the flight\nYou: to Oslo\nYou: on Friday");
});

test("a question whose answer had begun is not asked again", async () => {
  const h = rig();
  await h.call();
  await h.say("tell me a story");
  h.session.replyPiece(h.turns[0].turnId, "Once upon ");
  await h.say("stop, what time is it?");
  await h.clock.advance(300);
  assert.equal(h.turns[1].text, "stop, what time is it?");
  assert.match(h.transcript(), /main: Once upon {2}\[interrupted\]/);
});

test("noise without words cancels nothing and speech goes on", async () => {
  const h = rig();
  await h.call();
  await h.say("run the report");
  h.frame("anam:speech-started");
  h.session.replyPiece(h.turns[0].turnId, "Done.");
  assert.deepEqual(h.spoken(), [], "held while there is sound");
  h.frame("anam:speech-ended");
  await h.clock.advance(1_600);
  assert.deepEqual(h.spoken(), ["Done."]);
  assert.deepEqual(h.interrupts, []);
});

test("a late interruption of an older reply changes nothing", async () => {
  const h = rig();
  await h.call();
  await h.say("one");
  await h.answer(["first"]);
  h.voiceDone();
  await h.say("two");
  h.frame("anam:interrupted", { turnId: h.turns[0].turnId });
  await h.answer(["second"]);
  assert.deepEqual(h.spoken(), ["first", "second"]);
  assert.deepEqual(h.interrupts, []);
});

test("a stream without text for 10 s is ended; the next piece waits for the voice", async () => {
  const h = rig();
  await h.call();
  await h.say("look it up");
  const { turnId } = h.turns[0];
  h.session.replyPiece(turnId, "Let me check. ");
  await h.clock.advance(4_000);
  h.voiceDone();
  assert.equal(h.sent.filter((m) => m.type === "anam:talk-end").length, 0);
  await h.clock.advance(6_100);
  assert.equal(h.sent.at(-1).type, "anam:talk-end");
  h.session.replyPiece(turnId, "Found it.");
  assert.deepEqual(h.spoken(), ["Let me check. ", "Found it."]);
});

test("the session is switched at the first pause after 2:30", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(149_000);
  await h.say("long question");
  h.session.replyPiece(h.turns[0].turnId, "A long answer. ");
  await h.clock.advance(2_000);
  assert.equal(h.starts().length, 1, "not while a reply is being spoken");
  await h.answer(["The end."]);
  h.voiceDone();
  await settle();
  assert.equal(h.starts().length, 2);
  assert.equal(h.mints(), 2, "one token per session");
});

test("without a pause the switch happens at 2:52", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(149_000);
  h.frame("anam:speech-started");
  await h.clock.advance(22_000);
  assert.equal(h.starts().length, 1);
  await h.clock.advance(1_100);
  assert.equal(h.starts().length, 2);
});

test("a reply that has not begun waits for the new session, in order", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(149_500);
  await h.say("question");
  await h.clock.advance(1_000);
  await h.answer(["one ", "two"]);
  assert.deepEqual(h.spoken(), []);
  assert.equal(h.starts().length, 2);
  assert.equal(h.status(), "One moment…");
  h.ready();
  assert.deepEqual(h.spoken(), ["one ", "two"]);
});

test("Anam closing first reconnects; two failures in a row end the call", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(100_000);
  h.frame("anam:ended", { reason: "CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION" });
  await settle();
  assert.equal(h.starts().length, 2);
  for (let i = 0; i < 20; i++) {
    h.frame("anam:ended", { reason: "CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION" });
    await settle();
  }
  assert.equal(h.starts().length, 3);
  assert.equal(h.mints(), 3);
  assert.equal(h.records.at(-1).kind, "end");
});

test("sessions that become ready and die at once do not use up tokens", async () => {
  const h = rig();
  await h.call();
  for (let i = 0; i < 20 && h.session.active; i++) {
    h.frame("anam:ended", { reason: "CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION" });
    await settle();
    if (h.session.active) h.ready();
  }
  assert.equal(h.mints(), 2);
});

test("a refused microphone ends the call without a retry", async () => {
  const h = rig();
  await h.call();
  await h.clock.advance(100_000);
  h.frame("anam:ended", { reason: "CONNECTION_CLOSED_CODE_MICROPHONE_PERMISSION_DENIED" });
  await settle();
  assert.equal(h.starts().length, 1);
  assert.equal(h.session.active, false);
});

test("a token fetched when the panel opened is replaced after 50 minutes", async () => {
  const h = rig();
  h.session.setPersona({ id: "main", label: "main" });
  await h.clock.advance(51 * 60_000);
  await h.call();
  assert.equal(h.starts()[0].token, "tok2");
});

test("mute survives a switch", async () => {
  const h = rig();
  await h.call();
  h.session.setMuted(true);
  await h.clock.advance(150_100);
  assert.deepEqual(h.starts().map((m) => m.muted), [false, true]);
});

test("the idle video is shown when supply has one, and a call works without", async () => {
  const withVideo = rig({ mintToken: () => ({ sessionToken: "t", idleVideoUrl: "https://v.example/i.mp4" }) });
  await withVideo.call();
  assert.ok(withVideo.sent.some((m) => m.type === "anam:idle-video" && m.url === "https://v.example/i.mp4"));
  const without = rig();
  await without.call();
  assert.ok(!without.sent.some((m) => m.type === "anam:idle-video"));
  assert.equal(without.records[0].kind, "start");
});

test("five minutes of silence end the call; speech resets the clock", async () => {
  const h = rig();
  await h.call();
  const keepConnected = async (ms) => {
    for (let left = ms; left > 0; left -= 60_000) {
      const before = h.starts().length;
      await h.clock.advance(Math.min(left, 60_000));
      if (h.starts().length > before) h.ready();
    }
  };
  await keepConnected(290_000);
  h.frame("anam:speech-started");
  h.frame("anam:speech-ended");
  await keepConnected(290_000);
  assert.equal(h.session.active, true);
  await keepConnected(11_000);
  assert.equal(h.session.active, false);
  assert.equal(h.records.at(-1).reason, "idle");
});

test("tags and voice ids split over pieces are never spoken", () => {
  const filter = new SpeechFilter();
  const pieces = ["[[tts:voice=en-", "US-MichelleNeural]", "] Hel", "lo the", "re. en-US-Michel", "leNeural Bye"];
  const spoken = pieces.map((p) => filter.push(p)).join("") + filter.flush();
  assert.equal(spoken.replace(/\s+/g, " ").trim(), "Hello there. Bye");
});

test("events with running text, with deltas, or with both give each word once", () => {
  const both = new ReplyText();
  assert.equal(both.next({ text: "Hel", delta: "Hel", itemId: "a" }), "Hel");
  assert.equal(both.next({ text: "Hello", delta: "lo", itemId: "a" }), "lo");
  assert.equal(both.next({ text: "Hello", delta: "", itemId: "a" }), "");
  assert.equal(both.next({ text: "Hello!", delta: "", itemId: "a" }), "!");
  assert.equal(both.next({ text: "Next.", delta: "", itemId: "b" }), "\nNext.");
  const deltas = new ReplyText();
  assert.equal(deltas.next({ delta: "Hel" }) + deltas.next({ delta: "lo" }), "Hello");
});
