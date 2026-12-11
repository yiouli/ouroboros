// A Playwright scenario for verify_run (spec-reference: verify.scenarios.signed-in), with
// baseURL = ENV_URL_web. It signs in through the app's own test endpoint, then greets.
import { expect, test } from "@playwright/test";

test("a visitor who signs in greets through the API", async ({ page }) => {
  const signIn = await page.request.post(`${process.env.ENV_URL_api}/api/test-users`, { headers: { "x-persona": "visitor" } });
  expect(signIn.status()).toBe(201);
  await page.goto("/");
  await expect(page.locator("#client")).toContainText('"hello":"from api"');
  await page.getByRole("button", { name: "Greet" }).click();
  await expect(page.locator("#greeted")).toHaveText(/^visitor-[a-z0-9]+$/);
});
