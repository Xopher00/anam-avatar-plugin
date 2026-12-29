import { expect, test } from "./harness.mjs";

const LONG = Array.from({ length: 110 }, (_, i) => `long${i}.`);
const SHORT = Array.from({ length: 8 }, (_, i) => `short${i} `).join("");
const LOOK = Array.from({ length: 8 }, (_, i) => `look${i} `).join("");

test("a persona moves before the call, and one tap on Connect shows the moving, speaking avatar", async ({ call }) => {
  await call.open();
  const preview = call.frame.getByTestId("idle");
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.evaluate((v) => v.currentTime)).toBeGreaterThan(0);
  await call.press("Connect");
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
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });

  await call.press("Chat");
  await call.anam.hears("short one");
  await expect(call.frame.getByText("short0 short1")).toBeVisible();
  await expect.poll(() => call.anam.spoken).toBe(SHORT);
  await expect(call.status).toHaveText("Listening");
  expect(call.asked[0]).toMatchObject({ words: "short one", model: "openclaw/main", sessionKey: "agent:main:chat" });

  await call.anam.hears("use the slow tool");
  await expect.poll(() => call.anam.spoken).toContain("look1");
  await call.agentEvent("item", { phase: "start", name: "exec" });
  await expect.poll(() => call.anam.spoken).toBe(SHORT + LOOK);
  await call.page.waitForTimeout(400);
  await expect(call.status).toHaveText("Working: exec", { timeout: 500 });
  await call.agentEvent("item", { phase: "end", name: "exec" });
  await expect.poll(() => call.anam.spoken).toBe(SHORT + LOOK + SHORT);
  await expect(call.status).toHaveText("Listening");

  await call.anam.hears("a long answer");
  await expect(call.status).toHaveText("Speaking");
  call.anam.shutUp();
  await call.anam.hears("no, a short one");
  await expect.poll(() => call.asked[2].cancelled).toBe(true);
  await expect.poll(() => call.anam.spoken.endsWith(SHORT)).toBe(true);
  expect(call.anam.spoken).not.toContain("long109");

  await call.press("Close");
  await call.press("Disconnect");
  await expect(call.status).toHaveText("Not in a call");
  expect((await call.records()).map(({ kind }) => kind)).toEqual(["start", "end"]);
  expect((await call.lines()).join("\n")).not.toMatch(/short|long/);
});

test("words heard in pieces are asked once, whole, and the next words are not joined to them", async ({ call }) => {
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });

  await call.anam.hearsPieces(["a short ", "one"]);
  await expect.poll(() => call.anam.spoken).toBe(SHORT);
  await expect(call.status).toHaveText("Listening");
  // The persona finishing fires the history event again with the same user message in it.
  expect(call.asked.map(({ words }) => words)).toEqual(["a short one"]);

  await call.anam.hears("another short one");
  await expect.poll(() => call.anam.spoken).toBe(SHORT + SHORT);
  expect(call.asked.map(({ words }) => words)).toEqual(["a short one", "another short one"]);
});

// Anam reports a moment late that it stopped the old answer, and that threw the new one away.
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

test("speaking over the avatar silences that message, and the agent goes on", async ({ call }) => {
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  await call.anam.hears("a long answer");
  await expect.poll(() => call.anam.spoken).toContain("long3");
  await call.anam.interrupt();
  await expect(call.status).toHaveText("Listening");
  await expect.poll(() => call.asked[0].finished).toBe(true);
  expect(call.anam.spoken).not.toContain("long109");
  await call.anam.hears("a short one");
  await expect.poll(() => call.anam.spoken.endsWith(SHORT)).toBe(true);
});

test("a talk chunk the engine never confirms is resent once, and only then reported", async ({ call }) => {
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  call.anam.deliveryFails = true;
  await call.anam.hears("a short one");
  // The first failure resends; the resend fails too, and only that is reported.
  await expect(call.frame.getByRole("alert")).toHaveText("Part of the answer was not spoken. It is in the chat.", { timeout: 25_000 });
  await expect(call.status).toHaveText("Listening");
  expect(call.anam.spoken).toBe("");
});

test("a resent answer is spoken when the engine confirms again", async ({ call }) => {
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  // Only the first stream goes unconfirmed; the resend is confirmed and spoken.
  // Toggling deliveryFails back on a timer would ack the original chunk before
  // the SDK's failure timeout, so no failure and no resend would ever fire.
  call.anam.deliveryFails = "once";
  await call.anam.hears("a short one");
  await expect.poll(() => call.anam.spoken, { timeout: 20_000 }).toBe(SHORT);
  await expect(call.status).toHaveText("Listening");
  await expect(call.frame.getByRole("alert")).toBeHidden();
});

test.describe("the data channel", () => {
  test.use({ short: "channel" });

  test("an interrupt pressed before it opens still stops the answer", async ({ call }) => {
    await call.open();
    await call.press("Connect");
    await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
    await call.anam.hears("a long answer");
    await expect.poll(() => call.anam.spoken).toContain("long3");
    await call.press("Stop the answer");
    await expect(call.status).toHaveText("Listening");
    // The channel opens 3 s in; the waiting interrupt goes out then.
    await call.page.waitForTimeout(8_000);
    expect(call.anam.spoken).not.toContain("long109");
    await call.anam.hears("a short one");
    await expect.poll(() => call.anam.spoken.endsWith(SHORT), { timeout: 20_000 }).toBe(true);
  });
});

test.describe("no data channel", () => {
  test.use({ short: "nochannel" });

  test("the call ends with a plain notice and a log line", async ({ call }) => {
    await call.open();
    await call.press("Connect");
    await expect(call.frame.getByRole("alert")).toHaveText("Anam's call channel never opened, so the call ended.", { timeout: 20_000 });
    await expect(call.status).toHaveText("Not in a call");
    expect((await call.lines()).join("\n")).toContain("the data channel did not open");
  });
});

test("hanging up while it connects leaves no session open", async ({ call }) => {
  call.anam.startTakesMs = 1_500;
  await call.open();
  await call.press("Connect");
  await expect(call.status).toHaveText("Connecting…");
  await call.page.waitForTimeout(500);
  await call.press("Disconnect");
  await expect.poll(() => call.anam.sessions).toBe(1);
  await expect.poll(() => [call.anam.counted, call.anam.open]).toEqual(["", 0]);
  call.anam.startTakesMs = 0;
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
  expect((await call.lines()).filter((line) => line.startsWith("start refused"))).toEqual([]);
});

// The supply takes 2 to 4 seconds for its list.
test("the last persona is ready before the supply's list", async ({ call }) => {
  await call.open();
  await call.frame.getByRole("radio", { name: "Second" }).click();
  await call.page.evaluate(() => { sessionStorage.personasTakeMs = "15000"; });
  await call.page.reload();
  await expect(call.frame.getByRole("heading", { name: "Second" })).toBeVisible();
  await expect(call.frame.getByTestId("idle")).toBeVisible({ timeout: 5_000 });
  await call.press("Connect");
  await expect(call.status).toHaveText("Listening", { timeout: 9_000 });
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

// The owner spoke to a call that had no microphone, and nothing said so.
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

test.describe("an answer that never comes", () => {
  test.use({ short: "stall" });

  test("shows a still-working notice, logs it, and the next words are answered", async ({ call }) => {
    await call.open();
    await call.press("Connect");
    await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
    await call.anam.hears("this never answers");
    await expect(call.frame.getByText("Still working…")).toBeVisible({ timeout: 10_000 });
    expect(call.asked[0].cancelled).toBe(false);
    await expect.poll(async () => (await call.lines()).some((line) => line.startsWith("turn still working"))).toBe(true);
    await call.anam.hears("a short one");
    await expect.poll(() => call.anam.spoken.endsWith(SHORT), { timeout: 20_000 }).toBe(true);
    await expect(call.frame.getByText("Still working…")).toBeHidden();
  });

  test("no notice while an approval is waiting", async ({ call }) => {
    await call.open();
    await call.press("Connect");
    await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
    await call.anam.hears("this never answers");
    await call.agentEvent("lifecycle", { phase: "waiting-approval" });
    await call.page.waitForTimeout(2_500);
    await expect(call.frame.getByText("Still working…")).toBeHidden();
    expect(call.asked[0].cancelled).toBe(false);
    await call.agentEvent("lifecycle", { phase: "approval-resolved" });
    await call.anam.hears("a short one");
    await expect.poll(() => call.anam.spoken.endsWith(SHORT), { timeout: 20_000 }).toBe(true);
  });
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
for (const [how, leave] of [
  ["leaving the call page", (page) => page.evaluate(() => { window.shown.dispose(); window.openCall(); })],
  ["a tab the phone has killed", async (page) => {
    await page.evaluate(() => addEventListener("pagehide", (event) => event.stopImmediatePropagation(), true));
    await page.reload();
  }],
]) {
  test(`the next call starts after ${how}`, async ({ call }) => {
    await call.open();
    await call.press("Connect");
    await expect(call.status).toHaveText("Listening", { timeout: 20_000 });
    await expect.poll(async () => (await call.records()).length).toBe(1);
    await leave(call.page);
    await call.press("Connect");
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
