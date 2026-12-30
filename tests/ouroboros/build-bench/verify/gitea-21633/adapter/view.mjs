/** The box of one changed file on the page. */
async function box(page, path) {
  const file = page.locator(".diff-file-box").filter({ has: page.locator("a.file-link", { hasText: path }) }).first();
  await file.waitFor({ timeout: 90_000 });
  return file;
}

export async function openRendered(page, path) {
  if (!(await page.locator("[id^=diff-rendered-] [data-rich-diff-link]").count())) throw new Error("no file on the page offers a rendered diff");
  const file = await box(page, path);
  const button = file.locator('.file-view-toggle[data-toggle-selector^="#diff-rendered-"]');
  if (!(await button.count())) return null;
  await button.click();
  const view = file.locator(".markup.rich-diff"), toast = page.locator(".toastify");
  await view.or(toast).first().waitFor({ timeout: 90_000 });
  if (await view.count()) return view.elementHandle();
  return { message: await toast.first().innerText() };
}

export async function openSource(page, path) {
  const button = (await box(page, path)).locator('.file-view-toggle[data-toggle-selector^="#diff-source-"]');
  if (await button.count()) await button.click();
}
