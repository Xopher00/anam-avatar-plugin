import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createFrameController } from "../dist/call-logic.js";
import { VERSION } from "../dist/version.js";

test("the call page's version is the package's", () => {
  assert.equal(VERSION, JSON.parse(readFileSync("package.json", "utf8")).version);
});

const EVENTS = Object.fromEntries([
  "MESSAGE_HISTORY_UPDATED", "SESSION_READY", "CONNECTION_CLOSED", "USER_SPEECH_STARTED",
  "TALK_STREAM_INTERRUPTED", "MESSAGE_DELIVERY_FAILED",
].map((name) => [name, name]));

function rig({ streaming } = {}) {
  const log = [];
  const posted = [];
  const clients = [];
  const time = { now: 0 };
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
          id: `stream${streams.length + 1}`,
          active: true,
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
  const frame = createFrameController({
    createClient, events: EVENTS, post: (m) => posted.push(m), videoId: "v", now: () => time.now,
  });
  const talk = (answer, text, end = false) => frame.handle({ type: "anam:talk", answer, text, end });
  const users = () => posted.filter((m) => m.type === "anam:user").map((m) => m.text);
  return { log, posted, clients, frame, talk, time, users };
}

const START = { type: "anam:start", token: "t1", session: 1 };

test("a new start tears the old client down first", async () => {
  const { log, clients, frame } = rig();
  await frame.handle(START);
  await frame.handle({ ...START, token: "t2", session: 2 });
  assert.ok(log.indexOf("client1:stop") < log.indexOf("client2:create:t2"));
  assert.equal(clients[0].listeners.size, 0);
});

test("stopping during a change leaves no session running", async () => {
  const { clients, frame } = rig();
  await frame.handle(START);
  await Promise.all([frame.handle({ ...START, session: 2 }), frame.handle({ type: "anam:stop" })]);
  assert.equal(clients.length, 1);
});

test("a client whose start was overtaken is stopped and says nothing", async () => {
  let connected;
  const { log, posted, clients, frame } = rig({ streaming: new Promise((resolve) => { connected = resolve; }) });
  const starting = frame.handle(START);
  await new Promise((resolve) => setImmediate(resolve));
  await frame.handle({ type: "anam:stop" });
  const before = log.length;
  connected();
  await starting;
  assert.deepEqual(log.slice(before), ["client1:stop"]);
  clients[0].emit("SESSION_READY", "s1");
  assert.deepEqual(posted, [{ type: "anam:old-closed" }]);
});

test("a muted call is muted before it streams", async () => {
  const { log, frame } = rig();
  await frame.handle({ ...START, muted: true });
  assert.deepEqual(log, ["client1:create:t1", "client1:mute", "client1:stream"]);
});

test("the rest of an interrupted answer is dropped, the next answer is spoken", async () => {
  const { log, clients, frame, talk } = rig();
  await frame.handle(START);
  await talk(1, "one");
  clients[0].streams[0].active = false;
  clients[0].emit("TALK_STREAM_INTERRUPTED", "c");
  await talk(1, "rest");
  await talk(1, "", true);
  await talk(2, "two", true);
  assert.deepEqual(log.slice(2), ["stream1:one", "stream2:two", "stream2:end"]);
});

test("text after a slow tool gets a new talk stream", async () => {
  const { log, frame, talk, time } = rig();
  await frame.handle(START);
  await talk(1, "before");
  time.now = 13_000;
  await talk(1, "after", true);
  assert.deepEqual(log.slice(2), ["stream1:before", "stream1:end", "stream2:after", "stream2:end"]);
});

test("each user message is reported once, also when a persona message follows it", async () => {
  const { clients, frame, users } = rig();
  await frame.handle(START);
  const history = [{ id: "u1", role: "user", content: "yes" }];
  clients[0].emit("MESSAGE_HISTORY_UPDATED", history);
  clients[0].emit("MESSAGE_HISTORY_UPDATED", history);
  clients[0].emit("MESSAGE_HISTORY_UPDATED", [
    ...history, { id: "u2", role: "user", content: "yes" }, { id: "p1", role: "persona", content: "hello" },
  ]);
  assert.deepEqual(users(), ["yes", "yes"]);
});

test("a user message listed in pieces is one message", async () => {
  const { clients, frame, users } = rig();
  await frame.handle(START);
  clients[0].emit("MESSAGE_HISTORY_UPDATED", [
    { id: "u1", role: "user", content: "hel" }, { id: "u1", role: "user", content: "lo" },
  ]);
  assert.deepEqual(users(), ["hello"]);
});
