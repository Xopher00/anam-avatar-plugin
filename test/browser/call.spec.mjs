// Smoke only: what only a browser proves. Call logic lives in test/call-logic.test.mjs.
import { expect, test } from "./harness.mjs";

const LONG = Array.from({ length: 110 }, (_, i) => `long${i}.`);
const SHORT = Array.from({ length: 8 }, (_, i) => `short${i} `).join("");

test("a persona moves before the call, and one tap on Connect shows the moving, speaking avatar", async ({ call }) => {
  await call.open();
  // No cache yet on this fresh agent: the first call is what fills it.
  await expect(call.frame.getByTestId("idle")).toHaveCount(0);
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  expect(await call.plays()).toBe(true);
});

test("after a first call the persona screen shows the cached face with no new token", async ({ call }) => {
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  const tokensAfterFirst = await call.tokens();
  await call.press("Disconnect");
  await expect(call.frame.getByTestId("idle")).toBeVisible();
  expect(await call.tokens()).toBe(tokensAfterFirst, "the cached preview mints nothing");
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

test("words typed over a speaking avatar are answered aloud, and speaking works after typing", async ({ call }) => {
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  await call.anam.hears("a long answer");
  await expect.poll(() => call.anam.spoken).toContain("long3");
  await call.press("Chat");
  await call.type("a short one");
  await expect(call.frame.getByText("a short one")).toHaveCount(1);
  await expect.poll(() => call.anam.spoken.endsWith(SHORT)).toBe(true);
  await expect(call.status).toHaveText("Listening");
  await call.anam.hears("another short one");
  await expect.poll(() => call.anam.spoken.endsWith(SHORT + SHORT)).toBe(true);
  expect(call.asked.map(({ words }) => words)).toEqual(["a long answer", "a short one", "another short one"]);
});

test("the stop button ends the answer", async ({ call }) => {
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  await call.anam.hears("a long answer");
  await expect.poll(() => call.anam.spoken).toContain("long3");
  await call.press("Stop the answer");
  await expect(call.status).toHaveText("Listening");
  await expect.poll(() => call.asked[0].cancelled).toBe(true);
  expect(call.anam.spoken).not.toContain("long60");
});

for (const [when, break_, says] of [
  ["before it starts", () => { if (window !== top) window.matchMedia = undefined; }, "The call screen is loading"],
  ["while it draws", () => { if (window !== top) Object.defineProperty(screen, "orientation", { value: undefined }); }, "The call screen could not start"],
]) {
  test(`a call screen that breaks ${when} is not blank`, async ({ call, isMobile }) => {
    test.skip(!isMobile, "the laptop does not ask the screen for its orientation");
    await call.page.addInitScript(break_);
    await call.open();
    await expect(call.frame.getByText(says)).toBeVisible();
  });
}

test("a refused microphone is named on the screen, and typing still works", async ({ call }) => {
  await call.page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
  });
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("No microphone", { timeout: 20_000 });
  await expect(call.frame.getByRole("alert").filter({ hasText: "Permission denied" })).toBeVisible();
  await call.press("Chat");
  await call.type("a short one");
  await expect.poll(() => call.anam.spoken).toBe(SHORT);
});

test("both pictures fill one box of the screen's shape, and the keyboard leaves the typing box free", async ({ call, isMobile }) => {
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  await call.press("Disconnect");
  const box = call.frame.getByTestId("picture"), sizeOf = async (what) => { const { x, y, width, height } = await what.boundingBox(); return { x, y, width, height }; };
  await expect(call.frame.getByTestId("idle")).toBeVisible();
  const before = await sizeOf(box);
  expect(before.height > before.width).toBe(isMobile);
  expect(await sizeOf(call.frame.getByTestId("idle"))).toEqual(before);
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  const during = await sizeOf(box);
  expect(await sizeOf(call.frame.locator("#anam-live"))).toEqual(during);
  // A supply that falls back sends another shape than the laptop asked for. The fake one always does.
  if (!isMobile) expect(during.width / during.height).toBeCloseTo(2 / 3, 1);
  await call.press("Chat");
  if (!isMobile) return;
  // OpenClaw's page shrinks when the keyboard opens, and the frame with it.
  await call.page.setViewportSize({ width: 412, height: 460 });
  const input = call.frame.getByRole("textbox");
  await input.click();
  await expect(input).toBeInViewport({ ratio: 1 });
  expect((await box.boundingBox()).height).toBeGreaterThan((await box.boundingBox()).width);
});

test.describe("a change of session", () => {
  test.use({ short: true });

  test("in the middle of an answer loses no word, also when Anam refuses the first start", async ({ call }) => {
    await call.open();
    await call.press("Connect");
    await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
    await call.page.waitForTimeout(1_500);
    expect(await call.tokens(), "the next token is fetched before the change").toBe(2);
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
