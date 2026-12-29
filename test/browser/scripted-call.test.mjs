// Unverified assumption: Anam sends speech started, speech ended, then the transcript.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { chromium } from "playwright";
import { PEER_PAGE } from "./anam-peer.mjs";
import { bundle, panelSite, sessionBody, startAnam, stopAll, token } from "./harness.mjs";

const PAGE = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/panel.css"><body><script type="module">
import plugin from "/panel.js";
const answers = {
  personas: { personas: [{ id: "main", label: "main", agentId: "main", enabled: true, locked: false }] },
  start_session: { sessionToken: "${token}", idleVideoUrl: "/idle.webm" }, end_session: { ended: true },
};
const chat = [];
window.lines = [];
const client = {
  on: () => () => {},
  invoke: async (operation, input) => {
    if (operation === "log") window.lines.push(input.text);
    return answers[operation] ?? {};
  },
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reply = async (runId) => {
  const say = (event) => { for (const listener of chat) listener({ sessionKey: "agent:main:main", runId, ...event }); };
  await pause(200);
  for (const deltaText of ["It is ", "sunny."]) say({ state: "delta", deltaText });
  say({ state: "final" });
};
const host = {
  client, agents: { rows: [{ id: "main" }] },
  onEvent: (name, listener) => { if (name === "chat") chat.push(listener); return () => {}; },
  request: async (method, input) => { if (method === "chat.send") void reply(input.idempotencyKey); return {}; },
};
plugin.activate({
  navigation: {},
  ui: { registerNavigation() {}, registerPanel() {}, registerAction() {}, registerPage: (page) => page.mount(document.body, { host }) },
});
</script>`;

const SHORT = [["PREFETCH_AT_MS = 120_000", "PREFETCH_AT_MS = 2_000"], ["CHANGE_FROM_MS = 150_000", "CHANGE_FROM_MS = 5_000"], ["REFUSED_WAITS_MS = [3_000,", "REFUSED_WAITS_MS = [500,"]];
const shorten = {
  file: /call-session\.ts$/,
  change: (source) => SHORT.reduce((text, [from, to]) => {
    assert.ok(text.includes(from), `${from} is not in call-session.ts`);
    return text.replace(from, to);
  }, source),
};

after(stopAll);

test("a scripted call leaves a line for the turn, a refusal and the change of session", { timeout: 60_000 }, async (t) => {
  let sessions = 0, refuse = false, peer;
  const refusal = { status: 429, body: { error: "Concurrent session limit reached", message: "one at a time" } };
  const tell = (...message) => peer.evaluate((m) => window.tell(...m), message);
  const proxyPort = await startAnam(() => {
    if (refuse) { refuse = false; return refusal; }
    return { status: 200, body: sessionBody(`s-${++sessions}`) };
  }, (socket, request) => {
    const sessionId = new URL(request.url, "https://x").searchParams.get("session_id");
    const send = (actionType, payload) => socket.send(JSON.stringify({ actionType, sessionId, payload }));
    socket.on("message", async (raw) => {
      const { actionType, payload } = JSON.parse(raw);
      if (actionType === "offer") {
        send("answer", await peer.evaluate(([id, offer]) => window.answer(id, offer), [sessionId, payload.connectionDescription]));
        send("sessionready", {});
      } else if (actionType === "talkstream" && payload.startOfSpeech) {
        await tell(sessionId, "speechText", { message_id: "p1", content_index: 0, content: payload.content, role: "persona", end_of_speech: false, interrupted: false });
      }
    });
  });

  const [panel, callPage] = await Promise.all([bundle("src/control-ui.ts", "esm", shorten), bundle("src/call-frame.ts", "iife")]);
  const browser = await chromium.launch({
    proxy: { server: `http://127.0.0.1:${proxyPort}`, bypass: "127.0.0.1" },
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    peer = await context.newPage();
    await peer.goto(`http://127.0.0.1:${await panelSite({ page: PEER_PAGE, panel, callPage })}/`);
    const files = { "/idle.webm": ["video/webm", Buffer.from(await peer.evaluate(() => window.recordLoop()))] };
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${await panelSite({ page: PAGE, panel, callPage, files })}/`);
    const line = async (start, nth = 0) => {
      const found = await page.waitForFunction(([start, nth]) => window.lines.filter((l) => l.startsWith(start))[nth], [`${start} {`, nth], { timeout: 20_000 });
      return JSON.parse((await found.jsonValue()).slice(start.length));
    };

    await page.waitForFunction(() => document.querySelector(".anam-name")?.textContent === "main");
    await page.waitForTimeout(500);
    await page.click(".anam-call");
    const first = await line("session change");
    await tell("s-1", "userSpeechStarted", {});
    await tell("s-1", "userSpeechEnded", {});
    await page.waitForTimeout(150);
    await tell("s-1", "speechText", { message_id: "u1", content_index: 0, content: "What is the weather?", role: "user", end_of_speech: true, interrupted: false });
    const turn = await line("turn");
    refuse = true;
    await tell("s-1", "speechText", { message_id: "p1", content_index: 1, content: "", role: "persona", end_of_speech: true, interrupted: false });
    const refused = await line("session change", 1);
    const changed = await line("session change", 2);
    await page.click(".anam-call");
    const lines = await page.evaluate(() => window.lines);
    for (const text of lines) t.diagnostic(text);

    assert.equal(first.reason, "call start");
    assert.equal(first.outcome, "picture shown");
    assert.equal(turn.outcome, "spoken");
    assert.ok(turn.transcriptMs >= 150, `transcript after ${turn.transcriptMs} ms`);
    assert.ok(turn.transcriptMs <= turn.acceptedMs && turn.acceptedMs <= turn.firstTextMs && turn.firstTextMs <= turn.firstSpokenMs);
    assert.equal(refused.error, "CLIENT_ERROR_CODE_MAX_CONCURRENT_SESSIONS_REACHED");
    assert.ok(refused.oldClosedMs >= 0 && refused.supplyEndedMs >= 0);
    assert.equal(changed.outcome, "picture shown");
    assert.equal(changed.cover, "moving loop");
    assert.ok(lines.every((text) => !/weather|sunny/.test(text) && text.length <= 1000));
  } finally {
    await browser.close();
  }
});
