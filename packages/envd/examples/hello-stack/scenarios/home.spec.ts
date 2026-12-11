// A Playwright scenario for verify_run (design §15 increment 6): load the home page, expect its title.
import { expect, test } from "@playwright/test";

test("the home page loads", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("hello");
});
