import { expect, test } from "./harness.mjs";

const LONG = Array.from({ length: 110 }, (_, i) => `long${i}`);
const SHORT = Array.from({ length: 8 }, (_, i) => `short${i} `).join("");

test("a persona moves before the call, and one tap on Start call shows the moving, speaking avatar", async ({ call }) => {
  await call.open();
  const preview = call.frame.getByTestId("idle");
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.evaluate((v) => v.currentTime)).toBeGreaterThan(0);
  await call.press("Start call");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  expect(await call.plays()).toBe(true);
  await expect(preview).toBeHidden();
});

// The owner's phone showed "Live" over the idle loop for a whole call: the browser had refused
// the video. Playwright's own access to a page counts as a tap, so the refusal is made here.
test("a refused video asks for a tap, and the tap starts it with sound", async ({ call }) => {
  await call.page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    let tapped = false;
    addEventListener("pointerdown", (event) => { tapped ||= event.isTrusted; }, true);
    HTMLMediaElement.prototype.play = function () {
      return tapped || this.muted ? play.call(this) : Promise.reject(new DOMException("no tap", "NotAllowedError"));
    };
  });
  await call.open("header");
  await expect(call.status).toHaveText("Tap to start", { timeout: 20_000 });
  await expect(call.frame.getByTestId("idle")).toBeVisible();
  await call.press("Tap to start");
  await expect(call.status).toHaveText("Listening");
  expect(await call.plays()).toBe(true);
});

test("a turn is asked in the chat, spoken and written; a tool shows; new words cancel the answer", async ({ call }) => {
  await call.open();
  await call.press("Start call");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });

  await call.anam.hears("short one");
  await expect(call.frame.getByText("short0 short1")).toBeVisible();
  await expect.poll(() => call.anam.spoken).toBe(SHORT);
  await expect(call.status).toHaveText("Listening");
  expect(call.asked[0]).toMatchObject({ words: "short one", model: "openclaw/main", sessionKey: "agent:main:chat" });

  await call.anam.hears("use the slow tool");
  await expect(call.status).toHaveText("Thinking…");
  await call.agentEvent("item", { phase: "start", name: "exec" });
  await expect(call.status).toHaveText("Working: exec");
  await call.agentEvent("item", { phase: "end", name: "exec" });
  await expect.poll(() => call.anam.spoken).toBe(SHORT + SHORT);
  await expect(call.status).toHaveText("Listening");

  await call.anam.hears("a long answer");
  await expect(call.status).toHaveText("Speaking");
  call.anam.shutUp();
  await call.anam.hears("no, a short one");
  await expect.poll(() => call.asked[2].cancelled).toBe(true);
  await expect.poll(() => call.anam.spoken.endsWith(SHORT)).toBe(true);
  expect(call.anam.spoken).not.toContain("long109");

  await call.press("End call");
  await expect(call.status).toHaveText("Not in a call");
  expect((await call.records()).map(({ kind }) => kind)).toEqual(["start", "end"]);
  expect((await call.lines()).join("\n")).not.toMatch(/short|long/);
});

test.describe("a change of session", () => {
  test.use({ short: true });

  test("in the middle of an answer loses no word, also when Anam refuses the first start", async ({ call }) => {
    await call.open();
    await call.press("Start call");
    await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
    await call.page.waitForTimeout(1_500);
    call.anam.refusals = 1;
    await call.anam.hears("a long answer");
    await expect(call.status).toHaveText("One moment…", { timeout: 10_000 });
    await expect(call.frame.getByTestId("idle")).toBeVisible();
    await expect.poll(() => call.anam.spoken.includes("long109"), { timeout: 20_000 }).toBe(true);
    expect(call.anam.sessions).toBeGreaterThan(1);
    const said = call.anam.spoken.trim().split(/\s+/);
    expect([...new Set(said)]).toEqual(LONG);
    // Anam reports late what it has said, so the piece at each change can come twice.
    expect(said.length - LONG.length).toBeLessThan(call.anam.sessions);
    expect((await call.lines()).filter((line) => line.startsWith("start refused"))).toHaveLength(1);
  });
});

// The owner left a running call and could not make the next one: Anam still counted the first.
for (const [how, leave] of [
  ["leaving the call page", (page) => page.evaluate(() => { window.shown.dispose(); window.openCall(); })],
  ["a tab the phone has killed", async (page) => {
    await page.evaluate(() => addEventListener("pagehide", (event) => event.stopImmediatePropagation(), true));
    await page.reload();
  }],
]) {
  test(`the next call starts after ${how}`, async ({ call }) => {
    await call.open();
    await call.press("Start call");
    await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
    await leave(call.page);
    await call.press("Start call");
    await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
    expect(call.anam.sessions).toBe(2);
    expect((await call.lines()).filter((line) => line.startsWith("start refused"))).toEqual([]);
    if (how === "leaving the call page") expect((await call.records()).map(({ kind }) => kind)).toEqual(["start", "end", "start"]);
  });
}

test("the side panel gives the call its full width", async ({ call }) => {
  await call.open("panel");
  await expect(call.status).toHaveText("Not in a call");
  expect((await call.page.locator("iframe").boundingBox()).width).toBeCloseTo(480);
});
