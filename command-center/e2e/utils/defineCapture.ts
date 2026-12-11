import { resolve } from "node:path";
import type { Page } from "playwright";
import { testDevices } from "../testDevices";
import { withPlaywright } from "../utils/withPlaywright";
import type { Task } from "./TaskExecutor";

/**
 * The web app keeps its settings in the `ccv-config` cookie. Each capture opens a new browser
 * context, so the cookie fixes the locale every capture renders in.
 */
const captureConfigCookie = {
  name: "ccv-config",
  value: encodeURIComponent(JSON.stringify({ locale: "en" })),
  domain: "localhost",
  path: "/",
};

/** Waits until no loading indicator is visible; a page can show more than one at a time. */
export const waitForLoadingDone = (page: Page) =>
  page.waitForFunction(
    () =>
      [...document.querySelectorAll('[data-testid="loading-indicator"]')].every(
        (element) => !(element instanceof HTMLElement) || element.offsetParent === null,
      ),
    undefined,
    { timeout: 10000 },
  );

type CaptureCase = {
  name: string;
  setup: (page: Page) => Promise<void>;
};

export const defineCapture = (options: { href: string; cases?: readonly CaptureCase[] }) => {
  const { href, cases = [] } = options;

  const paths = href
    .split("/")
    .map((path) => path.trim())
    .filter((path) => path !== "")
    .map((path) => path.replace(/[?=&]/g, "_"));

  const colorSchemes = ["light", "dark"] as const;

  const captureWithCase = async (
    device: (typeof testDevices)[number],
    colorScheme: (typeof colorSchemes)[number],
    testCase?: CaptureCase,
  ) => {
    await withPlaywright(
      async ({ context, cleanUp }) => {
        try {
          const page = await context.newPage();
          await page.goto(href);

          await page.waitForLoadState("domcontentloaded");
          await waitForLoadingDone(page);
          await page.waitForTimeout(3000);

          if (testCase) {
            await testCase.setup(page);
          }

          await waitForLoadingDone(page);
          await page.waitForTimeout(3000);

          const picturePath = testCase
            ? resolve(
                "e2e",
                "snapshots",
                ...paths,
                testCase.name,
                `${device.name}-${colorScheme}.png`,
              )
            : resolve("e2e", "snapshots", ...paths, `${device.name}-${colorScheme}.png`);

          await page.screenshot({
            path: picturePath,
            fullPage: true,
          });

          console.log(`[captured] ${picturePath}`);
        } finally {
          await cleanUp();
        }
      },
      {
        contextOptions: {
          ...device.device,
          baseURL: "http://localhost:4000",
          colorScheme,
          storageState: { cookies: [captureConfigCookie], origins: [] },
        },
      },
    );
  };

  const tasks = testDevices.flatMap((device): Task[] => {
    return colorSchemes.flatMap((colorScheme): Task[] => [
      {
        key: `${device.name}-${colorScheme}-default`,
        execute: () => captureWithCase(device, colorScheme),
      },
      ...cases.map((testCase) => ({
        key: `${device.name}-${colorScheme}-${testCase.name}`,
        execute: () => captureWithCase(device, colorScheme, testCase),
      })),
    ]);
  });

  return {
    tasks,
  } as const;
};
