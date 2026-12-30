// Call logic against a fake SDK client: AnamEvent payloads in, talk-stream
// calls recorded out. No browser, no wire protocol, fake timers.
// SDK behaviours assumed here are listed in docs/sdk-assumptions.md.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createActor } from "xstate";
import { Anam } from "../src/call/anam.ts";
import { callMachine } from "../src/call/machine.ts";

class FakeStream {
  chunks = [];
  active = true;
  ended = false;
  constructor(correlationId) { this.correlationId = correlationId; }
  getCorrelationId() { return this.correlationId; }
  isActive() { return this.active; }
  async streamMessageChunk(text) { this.chunks.push(text); }
  async endMessage() { this.ended = true; this.active = false; }
}

class FakeClient {
  listeners = new Map();
  streams = [];
  interrupts = 0;
  stopped = 0;
  sessionId = "s-1";
  connectGate;
  addListener(event, fn) { this.listeners.set(event, fn); }
  emit(event, payload) { this.listeners.get(event)?.(payload); }
  createTalkMessageStream() {
    const stream = new FakeStream(`stream-${this.streams.length + 1}`);
    this.streams.push(stream);
    return stream;
  }
  interruptPersona() { this.interrupts++; }
  isStreaming() { return true; }
  muteInputAudio() {}
  unmuteInputAudio() {}
  getActiveSessionId() { return this.sessionId; }
  async stopStreaming() { this.stopped++; }
  async streamToVideoElement() { await this.connectGate; }
}

const video = { id: "anam-live", addEventListener() {}, async play() {} };

function rig() {
  const clients = [];
  const reports = [];
  const anam = new Anam((event) => reports.push(event), () => {
    const client = new FakeClient();
    client.sessionId = `s-${clients.length + 1}`;
    clients.push(client);
    return client;
  });
  anam.showIn(video);
  return { anam, clients, reports, types: () => reports.map(({ type }) => type) };
}

async function live(r) {
  await r.anam.start("token", false);
  const client = r.clients.at(-1);
  client.emit("SESSION_READY", client.sessionId);
  client.emit("DATA_CHANNEL_OPEN");
  return client;
}

const heard = (client, id, content) =>
  client.emit("MESSAGE_HISTORY_UPDATED", [{ id, role: "user", content }]);

test("words heard in pieces are asked once, whole, and the next words are not joined", async () => {
  const r = rig();
  const client = await live(r);
  client.emit("MESSAGE_HISTORY_UPDATED", [
    { id: "u1", role: "user", content: "a short " },
    { id: "u1", role: "user", content: "one" },
  ]);
  // The persona finishing fires history again with the same user message in it.
  heard(client, "u1", "a short one");
  heard(client, "u2", "another");
  assert.deepEqual(r.reports.filter(({ type }) => type === "anam.heard").map(({ text }) => text),
    ["a short one", "another"]);
});

test("a delivery failure resends the unconfirmed tail after half a second, not at once", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const r = rig();
  const client = await live(r);
  r.anam.startAnswer();
  r.anam.say("First sentence. Second sentence.");
  r.anam.completeAnswer();
  const failed = client.streams[0];
  // A stale failure for another answer is ignored.
  client.emit("MESSAGE_DELIVERY_FAILED", { correlationId: "stream-foreign" });
  client.emit("MESSAGE_DELIVERY_FAILED", { correlationId: failed.correlationId });
  assert.equal(client.streams.length, 1, "no resend before the wait");
  mock.timers.tick(499);
  assert.equal(client.streams.length, 1, "still waiting at 499ms");
  mock.timers.tick(1);
  assert.equal(client.streams.length, 2, "resend at 500ms");
  assert.deepEqual(client.streams[1].chunks, ["First sentence. Second sentence."]);
  assert.ok(!r.types().includes("anam.undelivered"));
});

test("only the resend failing is reported as undelivered", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const r = rig();
  const client = await live(r);
  r.anam.startAnswer();
  r.anam.say("Short answer.");
  r.anam.completeAnswer();
  client.emit("MESSAGE_DELIVERY_FAILED", { correlationId: client.streams[0].correlationId });
  assert.ok(!r.types().includes("anam.undelivered"), "first failure resends silently");
  mock.timers.tick(500);
  client.emit("MESSAGE_DELIVERY_FAILED", { correlationId: client.streams[1].correlationId });
  assert.ok(r.types().includes("anam.undelivered"));
  mock.timers.tick(5_000);
  assert.equal(client.streams.length, 2, "one resend, never a loop");
});

test("speaking over the avatar drops that answer; a stale interrupt does not", async () => {
  const r = rig();
  const client = await live(r);
  r.anam.startAnswer();
  r.anam.say("A long answer here.");
  client.emit("TALK_STREAM_INTERRUPTED", "stream-foreign");
  assert.ok(!r.types().includes("anam.interrupted"));
  client.emit("TALK_STREAM_INTERRUPTED", client.streams[0].correlationId);
  assert.ok(r.types().includes("anam.interrupted"));
  r.anam.say("more words");
  assert.deepEqual(client.streams[0].chunks, ["A long answer here."], "dropped answer speaks no more");
});

test("an interrupt pressed before the channel opens goes out when it opens", async () => {
  const r = rig();
  await r.anam.start("token", false);
  const client = r.clients[0];
  client.emit("SESSION_READY", client.sessionId);
  r.anam.startAnswer();
  r.anam.say("Speaking now.");
  r.anam.dropAnswer();
  assert.equal(client.interrupts, 0, "channel shut: interrupt waits");
  client.emit("DATA_CHANNEL_OPEN");
  assert.equal(client.interrupts, 1);
});

test("a channel that never opens ends the call with a warning", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const r = rig();
  await r.anam.start("token", false);
  r.clients[0].emit("SESSION_READY", "s-1");
  mock.timers.tick(14_999);
  assert.ok(!r.types().includes("anam.noChannel"));
  mock.timers.tick(1);
  assert.ok(r.types().includes("anam.noChannel"));
  assert.ok(r.reports.some(({ type, text }) => type === "anam.warning" && text.includes("data channel did not open")));
});

test("changeover remainder resumes at a sentence boundary on the next session", async () => {
  const r = rig();
  const first = await live(r);
  r.anam.startAnswer();
  r.anam.say("First sentence here. Second sentence follows. Third one ends it.");
  first.emit("MESSAGE_STREAM_EVENT_RECEIVED", {
    role: "persona", content: "First sentence here. Second sent", endOfSpeech: false,
    correlationId: first.streams[0].correlationId,
  });
  await r.anam.stop();
  const second = await live(r);
  assert.equal(second.streams.length, 1);
  assert.deepEqual(second.streams[0].chunks, ["Second sentence follows. Third one ends it."]);
});

test("hanging up while it connects stops the session that lands late", async () => {
  const reports = [];
  const client = new FakeClient();
  let release;
  client.connectGate = new Promise((resolve) => { release = resolve; });
  const anam = new Anam((event) => reports.push(event), () => client);
  anam.showIn(video);
  const pending = anam.start("token", false);
  await anam.stop();
  release();
  await pending;
  assert.equal(client.stopped, 1);
  assert.ok(reports.some(({ type, sessionId }) => type === "anam.overtaken" && sessionId === "s-1"));
});

// The machine, with a fake host and agent: stall notice and leaving a call.
function machineRig(overrides = {}) {
  const clients = [];
  const logs = [];
  const ended = [];
  let actor;
  const anam = new Anam((event) => actor.send(event), () => {
    const client = new FakeClient();
    clients.push(client);
    return client;
  });
  anam.showIn(video);
  const host = {
    startSession: async () => ({ sessionToken: "token" }),
    ...overrides,
    endSession: async (sessionId) => { ended.push(sessionId); },
    log: async (text) => { logs.push(text); },
    record: async () => {},
    follow: async () => {},
    sessionOpened: async () => {},
  };
  const agent = { asked: [], ask(words) { this.asked.push(words); }, cancel() {} };
  actor = createActor(callMachine, {
    input: { host, orientation: () => "portrait", report: (event) => actor.send(event), anam, agent },
  });
  actor.start();
  return { actor, clients, logs, ended, agent };
}

async function inCall(r) {
  r.actor.send({ type: "start", persona: { id: "main", label: "Main", agentId: "main" }, sessionKey: "agent:main:chat" });
  await new Promise((resolve) => setImmediate(resolve));
  const client = r.clients[0];
  client.emit("SESSION_READY", "s-1");
  client.emit("DATA_CHANNEL_OPEN");
  r.actor.send({ type: "anam.playing" });
  return client;
}

test("an answer that never comes shows the stall notice and logs the wait", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => mock.timers.reset());
  const r = machineRig();
  const client = await inCall(r);
  heard(client, "u1", "this never answers");
  mock.timers.tick(19_999);
  assert.notEqual(r.actor.getSnapshot().context.notice, "Still working…");
  mock.timers.tick(1);
  assert.equal(r.actor.getSnapshot().context.notice, "Still working…");
  assert.ok(r.logs.some((line) => line.startsWith("turn still working")));
});

test("no stall notice while an approval is waiting", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => mock.timers.reset());
  const r = machineRig();
  const client = await inCall(r);
  heard(client, "u1", "this never answers");
  r.actor.send({ type: "agent", event: { sessionKey: "agent:main:chat", stream: "lifecycle", data: { phase: "waiting-approval" } } });
  mock.timers.tick(60_000);
  assert.notEqual(r.actor.getSnapshot().context.notice, "Still working…");
  r.actor.send({ type: "agent", event: { sessionKey: "agent:main:chat", stream: "lifecycle", data: { phase: "approval-resolved" } } });
  mock.timers.tick(20_000);
  assert.equal(r.actor.getSnapshot().context.notice, "Still working…");
});

test("leaving the call ends the session at supply", async () => {
  const r = machineRig();
  await inCall(r);
  r.actor.send({ type: "end", reason: "left" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(r.ended, ["s-1"]);
});

// The idle video is cached by the gateway on every mint; the call page asks the
// cache when a persona is merely chosen, so looking at a face mints nothing.
test("choosing a persona mints no token; a call start does", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => mock.timers.reset());
  let mints = 0;
  const r = machineRig({
    startSession: async () => {
      mints++;
      return { sessionToken: "token", idleVideoUrl: "/plugins/anam-avatar/call/face/main.portrait.mp4" };
    },
  });
  r.actor.send({ type: "choose", persona: { id: "main" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mints, 0, "choosing mints nothing");
  const client = await inCall(r);
  assert.equal(mints, 1, "a call start mints once");
  r.actor.send({ type: "end", reason: "left" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mints, 1);
});
