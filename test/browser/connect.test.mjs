// An update once left a browser with an old call page.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, firefox } from "playwright";
import { bundle, panelSite, sessionBody, startAnam, stopAll, token } from "./harness.mjs";

const OLD_CALL_PAGE = 'window.parent.postMessage({ type: "anam:frame-ready" }, "*");';
// "/" mounts the page, "/#panel" the side panel in a flex row as OpenClaw
// draws it, "/#button" a chat with the header button that opens the page.
const PAGE = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/panel.css"><body><script type="module">
import plugin from "/panel.js";
const view = location.hash.slice(1);
const answers = { personas: { personas: [{ id: "main", label: "main", agentId: "main", enabled: true, locked: false }] }, start_session: { sessionToken: "${token}" } };
const client = { on: () => () => {}, invoke: async (operation) => answers[operation] ?? {} };
const host = { client, onEvent: () => () => {}, request: async () => ({}), agents: { rows: [{ id: "main" }] } };
const pages = {};
const add = (tag, style = "") => document.body.appendChild(Object.assign(document.createElement(tag), { style }));
plugin.activate({
  navigation: { openPage: ({ id, params }) => pages[id].mount(document.body, { host, props: params }) },
  ui: {
    registerNavigation() {},
    registerPage(page) {
      pages[page.id] = page;
      if (!view) page.mount(document.body, { host });
    },
    registerPanel(panel) {
      if (view === "panel") panel.mount(add("div", "display:flex;width:480px;height:600px"), { host, props: { sessionKey: "chat" } });
    },
    registerAction(action) {
      if (view === "button") add("button").onclick = () => action.run({ sessionKey: "chat", agentId: "main" });
    },
  },
});
</script>`;

const files = {};
let proxyPort;

before(async () => {
  files.panel = await bundle("src/control-ui.ts", "esm");
  files.callPage = await bundle("src/call-frame.ts", "iife");
  proxyPort = await startAnam(
    () => ({ status: 200, body: sessionBody("s-1") }),
    (socket) => socket.send(JSON.stringify({ actionType: "sessionready", sessionId: "s-1", payload: {} })),
  );
});
after(stopAll);

async function openPanel(engine, options, callPage, view = "") {
  const port = await panelSite({ page: PAGE, panel: files.panel, callPage });
  const browser = await engine.launch({ ...options, proxy: { server: `http://127.0.0.1:${proxyPort}`, bypass: "127.0.0.1" } });
  const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  await page.goto(`http://127.0.0.1:${port}/#${view}`);
  return { browser, page };
}

const BROWSERS = {
  chromium: [chromium, { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] }],
  firefox: [firefox, { firefoxUserPrefs: { "media.navigator.streams.fake": true, "media.navigator.permission.disabled": true } }],
};

for (const [name, [engine, options]] of Object.entries(BROWSERS)) {
  test(`${name}: a call connects`, { timeout: 45_000 }, async () => {
    const { browser, page } = await openPanel(engine, options, files.callPage);
    try {
      await page.waitForFunction(() => document.querySelector(".anam-name")?.textContent === "main");
      await page.waitForTimeout(500);
      await page.click(".anam-call");
      await page.locator(".anam-status", { hasText: /^Live/ }).waitFor({ timeout: 15_000 });
    } finally {
      await browser.close();
    }
  });

  test(`${name}: the Video call button starts a call`, { timeout: 45_000 }, async () => {
    const { browser, page } = await openPanel(engine, options, files.callPage, "button");
    try {
      await page.click("body > button");
      await page.locator(".anam-status", { hasText: /^Live/ }).waitFor({ timeout: 15_000 });
    } finally {
      await browser.close();
    }
  });

  test(`${name}: the side panel shows the call screen`, { timeout: 45_000 }, async () => {
    const { browser, page } = await openPanel(engine, options, files.callPage, "panel");
    try {
      await page.waitForFunction(() => document.querySelector(".anam-name")?.textContent === "main");
      const { width, height } = await page.locator(".anam-stage").boundingBox();
      assert.equal(width, 480);
      assert.ok(height > 300 && height <= 600, `height ${height}`);
      assert.match(await page.textContent(".anam-status"), /^Not in a call/);
    } finally {
      await browser.close();
    }
  });

  test(`${name}: a leftover call page asks for a reload at once`, { timeout: 45_000 }, async () => {
    const { browser, page } = await openPanel(engine, options, OLD_CALL_PAGE);
    try {
      await page.locator(".anam-caption", { hasText: "Reload this page" }).waitFor({ timeout: 10_000 });
      await page.click(".anam-call");
      assert.match(await page.textContent(".anam-status"), /^Not in a call/);
    } finally {
      await browser.close();
    }
  });
}
