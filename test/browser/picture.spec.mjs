import { expect, test } from "./harness.mjs";

test("the live picture plays with sound, and keeps its size while words come in", async ({ call }, info) => {
  await call.open();
  await call.frame.getByRole("button", { name: "Call Main" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 10_000 });
  await expect.poll(call.plays, { timeout: 5_000 }).toBe(true);

  const height = async () => Math.round((await call.frame.getByTestId("picture").boundingBox()).height);
  const before = await height();
  const lines = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
  for (const line of lines) {
    await call.anam.hears(line);
    await expect(call.frame.getByText(line, { exact: true })).toBeInViewport();
  }
  expect(await height()).toBe(before);
  await call.page.screenshot({ path: info.outputPath("call.png") });
});

test("a call from a chat's header plays too, after the one tap that opened it", async ({ call }) => {
  await call.open("header");
  await call.page.getByRole("button", { name: "Video call" }).click();
  await expect(call.status).toHaveText("Listening", { timeout: 10_000 });
  await expect.poll(call.plays, { timeout: 5_000 }).toBe(true);
});
