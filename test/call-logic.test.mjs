import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createFrameController, isSessionChangedError } from "../dist/call-logic.js";
import { VERSION } from "../dist/version.js";

test("the call page's version is the package's", () => {
  assert.equal(VERSION, JSON.parse(readFileSync("package.json", "utf8")).version);
});

const EVENTS = Object.fromEntries([
  "MESSAGE_HISTORY_UPDATED", "MESSAGE_STREAM_EVENT_RECEIVED", "SESSION_READY", "CONNECTION_CLOSED", "USER_SPEECH_STARTED",
  "USER_SPEECH_ENDED", "TALK_STREAM_INTERRUPTED", "MESSAGE_DELIVERY_FAILED",
].map((name) => [name, name]));

function rig({ streaming } = {}) {
  const log = [];
  const posted = [];
  const clients = [];
  const createClient = (token) => {
    const name = `client${clients.length + 1}`;
    const listeners = new Map();
    const streams = [];
    log.push(`${name}:create:${token}`);
    const client = {
      listeners,
      streams,
      addListener: (event, cb) => listeners.set(event, cb),
      removeListener: (event, cb) => { if (listeners.get(event) === cb) listeners.delete(event); },
      async streamToVideoElement() {
        log.push(`${name}:stream`);
        await streaming;
      },
      async stopStreaming() { log.push(`${name}:stop`); },
      createTalkMessageStream() {
        const stream = {
          id: `${name}-stream${streams.length + 1}`,
          active: true,
          getCorrelationId() { return this.id; },
          isActive() { return this.active; },
          async streamMessageChunk(text) { log.push(`${this.id}:${text}`); },
          async endMessage() { this.active = false; log.push(`${this.id}:end`); },
        };
        streams.push(stream);
        return stream;
      },
      interruptPersona: () => log.push(`${name}:interrupt`),
      muteInputAudio: () => log.push(`${name}:mute`),
      unmuteInputAudio: () => log.push(`${name}:unmute`),
      emit: (event, ...args) => listeners.get(event)?.(...args),
    };
    clients.push(client);
    return client;
  };
  const frame = createFrameController({ createClient, events: EVENTS, post: (m) => posted.push(m), videoId: "v" });
  return { log, posted, clients, frame };
}

test("a new start tears the old client down first", async () => {
  const { log, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1", session: 1 });
  await frame.handle({ type: "anam:start", token: "t2", session: 2 });
  assert.ok(log.indexOf("client1:stop") < log.indexOf("client2:create:t2"));
  assert.equal(clients[0].listeners.size, 0);
});

test("stopping during a switch leaves no session running", async () => {
  const { clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1", session: 1 });
  await Promise.all([
    frame.handle({ type: "anam:start", token: "t2", session: 2 }),
    frame.handle({ type: "anam:stop" }),
  ]);
  assert.equal(clients.length, 1);
});

test("a client whose start was overtaken is stopped and says nothing", async () => {
  let connected;
  const { log, posted, clients, frame } = rig({ streaming: new Promise((resolve) => { connected = resolve; }) });
  const starting = frame.handle({ type: "anam:start", token: "t1", session: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  await frame.handle({ type: "anam:stop" });
  const before = log.length;
  connected();
  await starting;
  assert.deepEqual(log.slice(before), ["client1:stop"]);
  clients[0].emit("SESSION_READY", "s1");
  assert.deepEqual(posted, []);
});

test("a muted call is muted before it streams", async () => {
  const { log, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1", session: 1, muted: true });
  assert.deepEqual(log, ["client1:create:t1", "client1:mute", "client1:stream"]);
});

test("sound alone does not interrupt; Anam does that itself", async () => {
  const { log, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1", session: 1 });
  clients[0].emit("USER_SPEECH_STARTED", "c1");
  assert.ok(!log.includes("client1:interrupt"));
});

test("an interruption names its own turn, and later text gets a new stream", async () => {
  const { log, posted, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1", session: 7 });
  await frame.handle({ type: "anam:talk-chunk", turnId: "a", text: "one" });
  clients[0].emit("TALK_STREAM_INTERRUPTED", "client1-stream1");
  clients[0].emit("TALK_STREAM_INTERRUPTED", "unknown");
  await frame.handle({ type: "anam:talk-chunk", turnId: "a", text: "two" });
  await frame.handle({ type: "anam:talk-end", turnId: "a" });
  assert.deepEqual(posted.filter((m) => m.type === "anam:interrupted"), [{ type: "anam:interrupted", turnId: "a", session: 7 }]);
  assert.deepEqual(log.slice(2), ["client1-stream1:one", "client1-stream2:two", "client1-stream2:end"]);
});

test("each user message is reported once", async () => {
  const { posted, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1", session: 1 });
  const history = [{ id: "u1", role: "user", content: "hi" }];
  clients[0].emit("MESSAGE_HISTORY_UPDATED", history);
  clients[0].emit("MESSAGE_HISTORY_UPDATED", history);
  // A persona message after the user's in the same update must not
  // swallow the user's turn.
  clients[0].emit("MESSAGE_HISTORY_UPDATED", [
    ...history,
    { id: "u2", role: "user", content: "again" },
    { id: "p1", role: "persona", content: "hello" },
  ]);
  assert.deepEqual(posted.filter((m) => m.type === "anam:user").map((m) => m.text), ["hi", "again"]);
});

test("a finished utterance forwards from the stream, history dedupes", async () => {
  const { posted, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1", session: 1 });
  clients[0].emit("MESSAGE_STREAM_EVENT_RECEIVED",
    { id: "user::1", utteranceId: "u1", role: "user", content: "hel", endOfSpeech: false });
  clients[0].emit("MESSAGE_STREAM_EVENT_RECEIVED",
    { id: "user::1", utteranceId: "u1", role: "user", content: "lo", endOfSpeech: true });
  clients[0].emit("MESSAGE_HISTORY_UPDATED", [
    { id: "user::1", role: "user", content: "hel" },
    { id: "user::1", role: "user", content: "lo" },
  ]);
  assert.deepEqual(posted.filter((m) => m.type === "anam:user").map((m) => m.text), ["hello"]);
});

test("the same words said twice are two turns", async () => {
  const { posted, clients, frame } = rig();
  await frame.handle({ type: "anam:start", token: "t1", session: 1 });
  const history = [];
  for (const id of ["user::1", "user::2"]) {
    const message = { id, role: "user", content: "yes" };
    clients[0].emit("MESSAGE_STREAM_EVENT_RECEIVED", { ...message, endOfSpeech: true });
    history.push(message);
    clients[0].emit("MESSAGE_HISTORY_UPDATED", history);
  }
  assert.deepEqual(posted.filter((m) => m.type === "anam:user").map((m) => m.text), ["yes", "yes"]);
});

test("session-changed errors recognised for the one retry", () => {
  assert.equal(isSessionChangedError(new Error("session changed since admission")), true);
  assert.equal(isSessionChangedError(new Error("writer admission rejected: stale session")), true);
  assert.equal(isSessionChangedError(new Error("model timeout")), false);
  assert.equal(isSessionChangedError("no session found for agent:main:main"), false);
});
