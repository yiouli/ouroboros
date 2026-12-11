// Signs itself in through the stack's own test endpoint, then expects the API and the home page to
// name the user (design §16 check 3).
import { expect, test } from "@playwright/test";

test("a session from POST /api/test/session is signed in as admin", async ({ page }) => {
  const api = process.env.ENV_URL_api!;
  expect((await page.request.get(`${api}/api/me`)).status()).toBe(401);
  expect((await page.request.post(`${api}/api/test/session`)).status()).toBe(200);
  const me = await page.request.get(`${api}/api/me`);
  expect([me.status(), await me.text()]).toEqual([200, "admin"]);
  await page.goto("/");
  await expect(page.locator("#me")).toHaveText("admin");
});
