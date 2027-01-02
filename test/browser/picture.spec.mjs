import { expect, test } from "./harness.mjs";

test("the live picture plays with sound, and words appear over it for a few seconds", async ({ call }, info) => {
  await call.open();
  await call.frame.getByRole("button", { name: "Call Main" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 10_000 });
  await expect.poll(call.plays, { timeout: 5_000 }).toBe(true);

  const picture = call.frame.getByTestId("picture"), before = await picture.boundingBox();
  const inside = async (words) => {
    const bubble = await call.frame.getByText(words).boundingBox();
    return bubble.y > before.y + before.height / 2 && bubble.y + bubble.height <= before.y + before.height
      && bubble.x >= before.x && bubble.x + bubble.width <= before.x + before.width;
  };
  await call.anam.says("user", "What is the weather like in Helsinki today?");
  await expect(call.status).toHaveText("Listening");
  await call.anam.says("persona", "It is cold and clear, ", { id: "p1", end: false });
  await call.anam.says("persona", "about ten degrees below zero.", { id: "p1" });
  await expect(call.status).toHaveText("Speaking");
  await expect.poll(() => inside("It is cold and clear, about ten degrees below zero.")).toBe(true);
  await expect.poll(() => inside("What is the weather like")).toBe(true);
  await call.page.screenshot({ path: info.outputPath("call.png") });
  expect(await picture.boundingBox()).toEqual(before);
  for (const name of ["Mute my microphone", "End call"]) await expect(call.frame.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
  await expect(call.frame.getByText("about ten degrees")).toHaveCount(0, { timeout: 7_000 });
  await expect(call.frame.locator("media-mute-button")).toHaveCSS("opacity", "1");

  await call.frame.getByRole("button", { name: "Captions" }).click();
  await call.anam.says("persona", "Nobody sees this.");
  await call.page.waitForTimeout(500);
  await expect(call.frame.getByText("Nobody sees this.")).toHaveCount(0);
});

test("the dashboard widget calls the chat's own agent, also where the microphone is refused, and fills a phone", async ({ call }, info) => {
  await call.page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
  });
  await call.open("widget");
  await call.frame.getByRole("button", { name: "Call Main" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 15_000 });
  await expect.poll(call.plays, { timeout: 5_000 }).toBe(true);
  await expect(call.frame.getByPlaceholder("No microphone here: type")).toBeVisible();

  const { height } = call.page.viewportSize(), heightNow = async () => (await call.page.locator("iframe").boundingBox()).height;
  expect(await heightNow()).toBe(info.project.name === "phone" ? height : height - 120);
  await call.frame.getByRole("button", { name: "End call" }).click();
  await expect.poll(heightNow).toBe(height - 120);
});

test("the chosen face is in view, and one that is switched off can be picked and edited", async ({ call }) => {
  const preview = call.page.waitForRequest(/\/call\/face\/main\.mp4$/);
  await call.open();
  await preview;
  await expect(call.frame.getByText("Main", { exact: true }).last()).toBeInViewport({ ratio: 1 });
  await expect(call.frame.getByText("Answered by the agent main")).toBeVisible();
  await call.frame.getByText("Switched off", { exact: true }).click();
  await expect(call.frame.getByRole("button", { name: "Call Switched off" })).toBeDisabled();
  await call.frame.getByRole("button", { name: "Edit this persona" }).click();
  await expect(call.frame.getByRole("heading", { name: "Edit Switched off" })).toBeVisible();
});

test("a chat whose agent has no face offers nobody else's", async ({ call }) => {
  await call.open("faceless");
  await expect(call.frame.getByText("The agent nobody has no face yet.")).toBeVisible();
  await expect(call.frame.getByRole("button", { name: /^Call / })).toHaveCount(0);
});

test("a call from a chat's header plays too, after the one tap that opened it", async ({ call }) => {
  await call.open("header");
  await call.page.getByRole("button", { name: "Video call" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 10_000 });
  await expect.poll(call.plays, { timeout: 5_000 }).toBe(true);
});

test("a call from a chat mints its session with the chat's key, and the sidebar page without one", async ({ call }) => {
  // Only the key matters here; the shape depends on the device.
  const lastStart = () => call.page.evaluate(() => {
    const starts = window.__starts ?? [];
    return starts.length ? { persona: starts.at(-1).persona, sessionKey: starts.at(-1).sessionKey } : null;
  });
  // The sidebar page has no chat: minting must send no sessionKey.
  await call.open("sidebar");
  const base = call.page.url().split("#")[0].replace(/\/$/, "");
  await call.frame.getByRole("button", { name: "Call Other" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 10_000 });
  await expect.poll(lastStart, { timeout: 5_000 }).toEqual({ persona: "other" });

  // From a chat view: turns answer in the chat it was opened from.
  await call.page.goto(`${base}/#widget`);
  await call.page.reload();
  await call.frame.getByRole("button", { name: "Call Main" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 15_000 });
  await expect.poll(lastStart, { timeout: 5_000 }).toEqual({ persona: "main", sessionKey: "agent:main:chat" });

  // Through the header's one tap: the key travels with the chat.
  await call.page.goto(`${base}/#header`);
  await call.page.reload();
  await call.page.getByRole("button", { name: "Video call" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 15_000 });
  await expect.poll(lastStart, { timeout: 5_000 }).toEqual({ persona: "main", sessionKey: "agent:main:chat" });

  // Another agent's face on this page never takes the chat's key.
  await call.page.goto(`${base}/#widget`);
  await call.page.reload();
  await call.frame.getByRole("button", { name: "Other", exact: true }).click();
  await call.frame.getByRole("button", { name: "Call Other" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 15_000 });
  await expect.poll(lastStart, { timeout: 5_000 }).toEqual({ persona: "other" });
});
