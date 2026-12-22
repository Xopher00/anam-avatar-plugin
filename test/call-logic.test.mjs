import assert from "node:assert/strict";
import test from "node:test";
import {
  IDLE_MS,
  IdleTimer,
  ResendOnce,
  TurnGate,
  speechText,
  createFrameController,
  formatHandover,
  formatTranscript,
  isSessionChangedError,
  isSpeechActivity,
  shouldRemint,
} from "../dist/call-logic.js";

const EVENTS = {
  MESSAGE_HISTORY_UPDATED: "MESSAGE_HISTORY_UPDATED",
  SESSION_READY: "SESSION_READY",
  CONNECTION_CLOSED: "CONNECTION_CLOSED",
  USER_SPEECH_STARTED: "USER_SPEECH_STARTED",
  USER_SPEECH_ENDED: "USER_SPEECH_ENDED",
  TALK_STREAM_INTERRUPTED: "TALK_STREAM_INTERRUPTED",
  MESSAGE_DELIVERY_FAILED: "MESSAGE_DELIVERY_FAILED",
};

function fakeClient(name, log) {
  const listeners = new Map();
  return {
    name,
    listeners,
    addListener(event, cb) {
      log.push(`${name}:add:${event}`);
      listeners.set(event, cb);
    },
    removeListener(event, cb) {
      log.push(`${name}:remove:${event}`);
      if (listeners.get(event) === cb) listeners.delete(event);
    },
    async streamToVideoElement(id) { log.push(`${name}:stream:${id}`); },
    async stopStreaming() { log.push(`${name}:stopStreaming`); },
    createTalkMessageStream() {
      log.push(`${name}:createTalkMessageStream`);
      return {
        async streamMessageChunk(text, end) { log.push(`${name}:chunk:${text}:${end}`); },
        async endMessage() { log.push(`${name}:endMessage`); },
      };
    },
    interruptPersona() { log.push(`${name}:interruptPersona`); },
    muteInputAudio() { log.push(`${name}:mute`); },
    unmuteInputAudio() { log.push(`${name}:unmute`); },
    emit(event, ...args) { listeners.get(event)?.(...args); },
  };
}

function rig() {
  const log = [];
  const posted = [];
  const clients = [];
  const frame = createFrameController({
    createClient: (token) => {
      const client = fakeClient(`client${clients.length + 1}`, log);
      client.token = token;
      clients.push(client);
      log.push(`create:${token}`);
      return client;
    },
    events: EVENTS,
    post: (m) => posted.push(m),
    videoId: "vid",
  });
  return { log, posted, clients, frame };
}

test("start -> start tears down the first client before creating the second", async () => {
  const { log, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1" });
  await frame.handle({ type: "anam:start", token: "t2" });
  const stopAt = log.indexOf("client1:stopStreaming");
  const create2At = log.indexOf("create:t2");
  assert.ok(stopAt !== -1 && create2At !== -1 && stopAt < create2At, log.join("\n"));
  assert.equal(clients[0].listeners.size, 0, "old client keeps no listeners");
  assert.ok(log.filter((l) => l.startsWith("client1:remove:")).length >= 7);
  assert.equal(clients[1].token, "t2");
});

test("owner stop removes listeners, stops streaming, reports stopped; restart works", async () => {
  const { log, posted, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1" });
  await frame.handle({ type: "anam:stop" });
  assert.equal(clients[0].listeners.size, 0);
  assert.ok(log.includes("client1:stopStreaming"));
  assert.deepEqual(posted.at(-1), { type: "anam:stopped", reason: "owner" });
  assert.equal(frame.hasClient, false);
  await frame.handle({ type: "anam:start", token: "t2" });
  assert.equal(frame.hasClient, true);
});

test("close reason and details forwarded verbatim; sessionId captured", async () => {
  const { posted, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1" });
  clients[0].emit(EVENTS.SESSION_READY, "sess-123");
  assert.deepEqual(posted.at(-1), { type: "anam:connected", sessionId: "sess-123" });
  clients[0].emit(EVENTS.CONNECTION_CLOSED, "CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION", "cap");
  assert.deepEqual(posted.at(-1), {
    type: "anam:ended",
    reason: "CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION",
    details: "cap",
  });
});

test("cap close remints: NORMAL or SERVER_CLOSED after the session ran", () => {
  // The plan cap is a NORMAL close; 0.3.0 reminting only on
  // SERVER_CLOSED ended every call at exactly 3 minutes.
  assert.equal(shouldRemint("CONNECTION_CLOSED_CODE_NORMAL", 180_000), true);
  assert.equal(shouldRemint("CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION", 180_000), true);
  assert.equal(shouldRemint("CONNECTION_CLOSED_CODE_NORMAL", 5_000, "This conversation reached the maximum length."), true);
  // A close seconds after connect is a failed start, not a cap.
  assert.equal(shouldRemint("CONNECTION_CLOSED_CODE_NORMAL", 5_000), false);
  assert.equal(shouldRemint("CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION", 5_000), false);
  for (const code of [
    "CONNECTION_CLOSED_CODE_MICROPHONE_PERMISSION_DENIED",
    "CONNECTION_CLOSED_CODE_SIGNALLING_CLIENT_CONNECTION_FAILURE",
    "CONNECTION_CLOSED_CODE_WEBRTC_FAILURE",
    undefined,
  ]) assert.equal(shouldRemint(code, 180_000), false, String(code));
});

test("talk uses one stream per reply: chunk then end, in order", async () => {
  const { log, posted, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1" });
  await frame.handle({ type: "anam:talk", text: "hello there" });
  await frame.handle({ type: "anam:talk", text: "again" });
  const talkLog = log.filter((l) => /createTalkMessageStream|chunk|endMessage/.test(l));
  assert.deepEqual(talkLog, [
    "client1:createTalkMessageStream",
    "client1:chunk:hello there:false",
    "client1:endMessage",
    "client1:createTalkMessageStream",
    "client1:chunk:again:false",
    "client1:endMessage",
  ]);
  assert.deepEqual(posted.filter((p) => p.type === "anam:talk-sent").map((p) => p.text), ["hello there", "again"]);
});

test("talk with no client reports delivery-failed, never queues", async () => {
  const { posted, frame } = rig();
  await frame.handle({ type: "anam:talk", text: "anyone?" });
  assert.equal(posted.at(-1).type, "anam:delivery-failed");
  assert.equal(posted.at(-1).text, "anyone?");
});

test("speech, interrupt, delivery and full history forwarded; user turn derived once", async () => {
  const { posted, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1" });
  const c = clients[0];
  c.emit(EVENTS.USER_SPEECH_STARTED, "corr-1");
  c.emit(EVENTS.USER_SPEECH_ENDED, "corr-1");
  const history = [
    { id: "m1", role: "user", content: "hi" },
    { id: "m2", role: "persona", content: "hello" },
  ];
  c.emit(EVENTS.MESSAGE_HISTORY_UPDATED, history);
  c.emit(EVENTS.MESSAGE_HISTORY_UPDATED, history);
  c.emit(EVENTS.TALK_STREAM_INTERRUPTED, "corr-2");
  c.emit(EVENTS.MESSAGE_DELIVERY_FAILED, { messageType: "talkStream", correlationId: "corr-2" });
  const types = posted.map((p) => p.type);
  assert.deepEqual(types, [
    "anam:speech-started",
    "anam:speech-ended",
    "anam:history",
    "anam:history",
    "anam:interrupted",
    "anam:delivery-failed",
  ]);
  assert.deepEqual(posted[2].messages, history, "full history, both roles");
  // last message is persona: no user turn from this history
  assert.equal(posted.filter((p) => p.type === "anam:user").length, 0);
  c.emit(EVENTS.MESSAGE_HISTORY_UPDATED, [...history, { id: "m3", role: "user", content: "again" }]);
  c.emit(EVENTS.MESSAGE_HISTORY_UPDATED, [...history, { id: "m3", role: "user", content: "again" }]);
  assert.deepEqual(posted.filter((p) => p.type === "anam:user"), [
    { type: "anam:user", id: "m3", text: "again" },
  ]);
});

test("idle: speech at 4:59 prevents end; pure silence ends at 5:00", () => {
  let now = 0;
  const timers = new Map();
  let nextId = 1;
  const setTimer = (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + ms }); return id; };
  const clearTimer = (id) => timers.delete(id);
  const advance = (ms) => {
    now += ms;
    for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
  };
  let fired = 0;
  const idle = new IdleTimer(IDLE_MS, () => fired++, setTimer, clearTimer, () => now);
  assert.equal(IDLE_MS, 300_000);
  idle.arm();
  advance(299_000);
  if (isSpeechActivity("anam:speech-started")) idle.reset();
  advance(299_000);
  assert.equal(fired, 0, "speech reset the clock");
  advance(1_000);
  assert.equal(fired, 1, "5:00 of silence ends it");
  // Non-speech events never reset.
  for (const t of ["anam:user", "anam:connected", "anam:history", "anam:ended", "anam:delivery-failed"]) {
    assert.equal(isSpeechActivity(t), false, t);
  }
  for (const t of ["anam:speech-started", "anam:speech-ended", "anam:talk-started", "anam:talk-sent", "anam:interrupted"]) {
    assert.equal(isSpeechActivity(t), true, t);
  }
});

test("one re-send on delivery-failed during remint, not two, not outside remint", () => {
  const r = new ResendOnce();
  r.noteTalk("reply text");
  assert.equal(r.deliveryFailed(false), false);
  assert.equal(r.takeForNewSession(), null);
  assert.equal(r.deliveryFailed(true), true);
  assert.equal(r.deliveryFailed(true), false, "second failure does not arm another");
  assert.equal(r.takeForNewSession(), "reply text");
  assert.equal(r.takeForNewSession(), null, "exactly once");
  assert.equal(r.deliveryFailed(true), false, "same talk never re-arms");
  r.noteTalk("next reply");
  assert.equal(r.deliveryFailed(true), true);
  assert.equal(r.takeForNewSession(), "next reply");
});

test("history segments concatenate in order without dedupe by id", () => {
  const segments = [
    { sessionId: "s1", messages: [
      { id: "m1", role: "user", content: "first" },
      { id: "m2", role: "persona", content: "answer", interrupted: true },
    ] },
    { sessionId: "s2", messages: [
      { id: "m1", role: "user", content: "second session, same id" },
    ] },
  ];
  assert.equal(
    formatTranscript(segments, "Marco"),
    "You: first\nMarco: answer [interrupted]\nYou: second session, same id",
  );
  const handover = formatHandover({ manLabel: "Marco", durationSec: 372, reason: "owner", segments });
  assert.match(handover, /^Video call with Marco, 6m 12s, ended owner\. Anam sessions: s1, s2\./);
  assert.match(handover, /second session, same id/);
});

test("handover exists for every end reason, even with no transcript", () => {
  for (const reason of ["owner", "idle", "CONNECTION_CLOSED_CODE_NORMAL", "error: boom", "panel closed"]) {
    const text = formatHandover({ manLabel: "Marco", durationSec: 5, reason, segments: [] });
    assert.match(text, /Video call with Marco/);
    assert.match(text, new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("session-changed errors recognised for the one retry", () => {
  assert.equal(isSessionChangedError(new Error("session changed since admission")), true);
  assert.equal(isSessionChangedError(new Error("writer admission rejected: stale session")), true);
  assert.equal(isSessionChangedError(new Error("model timeout")), false);
  assert.equal(isSessionChangedError("no session found for agent:main:main"), false);
});

test("speech-started interrupts persona via SDK; queued STT merges, interrupt drops it", async () => {
  const { log, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1" });
  clients[0].emit(EVENTS.USER_SPEECH_STARTED, "c1");
  assert.ok(log.includes("client1:interruptPersona"));
  const gate = new TurnGate();
  assert.equal(gate.submit("t1", "first"), "start");
  assert.equal(gate.submit("t2", "second"), "queued");
  assert.equal(gate.submit("t3", "third"), "queued");
  assert.equal(gate.finish("t1"), "second\nthird", "one merged next turn");
  assert.equal(gate.submit("t4", "merged"), "start");
  gate.submit("t5", "stale fragment");
  assert.equal(gate.interrupt(), "t4");
  assert.equal(gate.isCancelled("t4"), true);
  assert.equal(gate.finish("t4"), null, "queued STT dropped on interrupt");
});

test("voice ids and directives never reach speech", () => {
  assert.equal(speechText("[[tts:voice=en-US-MichelleNeural]] Hello there."), " Hello there.");
  assert.equal(speechText("en-US-MichelleNeural"), "");
  assert.equal(speechText(" Hello"), " Hello");
});
