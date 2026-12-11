import type { Page } from "playwright";
import { projectIds } from "../config";
import { defineCapture, waitForLoadingDone } from "../utils/defineCapture";

// Ten captures run at once (TaskExecutor), so a panel or dialog can take seconds to open on a loaded machine.
const UI_TIMEOUT_MS = 10000;
/** How long the right panel gets to show its tabs before the capture toggles it. */
const PANEL_SETTLE_MS = 3000;

const ensureLeftPanelOpen = async (page: Page) => {
  // On a phone the sidebar is a drawer, off screen until "Open menu" opens it; its heading counts as
  // visible even while the drawer is closed, so open the drawer first.
  const openMenuButton = page.getByRole("button", { name: "Open menu" });
  if (await openMenuButton.isVisible()) {
    await openMenuButton.click();
    await page.waitForTimeout(1000);
    return;
  }

  const sessionsHeading = page.getByRole("heading", {
    name: /Sessions|sessions|セッション/,
  });
  if (await sessionsHeading.isVisible()) {
    return;
  }

  const toggleLeftPanelButton = page.getByRole("button", {
    name: "Toggle left panel",
  });
  if (await toggleLeftPanelButton.isVisible()) {
    await toggleLeftPanelButton.click();
    await page.waitForTimeout(1000);
  }
};

const ensureRightPanelOpen = async (page: Page) => {
  const rightPanelTab = page.locator('[data-testid="right-panel-tab-git"]');
  const isOpen = () =>
    rightPanelTab
      .waitFor({ state: "visible", timeout: PANEL_SETTLE_MS })
      .then(() => true)
      .catch(() => false);
  // The panel may still be opening from its saved state; a toggle then would close it. Let it
  // settle, and toggle again if a toggle closed an open panel.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await isOpen()) return;
    await page.getByRole("button", { name: "Toggle right panel" }).click();
  }
  await rightPanelTab.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
};

export const sessionDetailCapture = defineCapture({
  href: `projects/${projectIds.sampleProject}/session?sessionId=fe5e1c67-53e7-4862-81ae-d0e013e3270b`,
  cases: [
    {
      name: "sidebar-closed",
      setup: async () => {
        // Default layout is closed; no action required.
      },
    },

    {
      name: "session-tab-opened",
      setup: async (page) => {
        await ensureLeftPanelOpen(page);
        const sessionsTabButtonMobile = page.locator('[data-testid="sessions-tab-button-mobile"]');
        if (await sessionsTabButtonMobile.isVisible()) {
          await sessionsTabButtonMobile.click();
          await page.waitForTimeout(1000);
        }
      },
    },

    {
      name: "settings-tab",
      setup: async (page) => {
        const settingsHeading = page.getByRole("heading", {
          name: /Settings|設定/,
        });
        if (await settingsHeading.isVisible()) {
          return;
        }

        await ensureLeftPanelOpen(page);
        await waitForLoadingDone(page);
        const settingsTabButtonMobile = page.locator('[data-testid="settings-tab-button-mobile"]');
        if (await settingsTabButtonMobile.isVisible()) {
          await settingsTabButtonMobile.click();
          await waitForLoadingDone(page);
          await page.waitForTimeout(2000);
          return;
        }

        const settingsTabButton = page.locator('[data-testid="settings-tab-button"]');
        if (await settingsTabButton.isVisible()) {
          await settingsTabButton.click();
          await waitForLoadingDone(page);
          await page.waitForTimeout(2000);
        }
      },
    },

    {
      name: "start-new-chat",
      setup: async (page) => {
        const startNewChatButton = page.locator('[data-testid="start-new-chat-button"]');
        if (await startNewChatButton.isVisible()) {
          await startNewChatButton.click();
          await page.waitForTimeout(2000);
          return;
        }

        await ensureLeftPanelOpen(page);

        const startNewChatLink = page.getByRole("link", {
          name: /Start New Chat|新しいチャット/,
        });
        if (await startNewChatLink.isVisible()) {
          // On a phone the link is in the drawer: open it if the link is still off screen.
          const onScreen = () =>
            startNewChatLink.evaluate((element) => {
              const box = element.getBoundingClientRect();
              return box.right > 0 && box.left < window.innerWidth;
            });
          const openMenuButton = page.getByRole("button", { name: "Open menu" });
          if (!(await onScreen()) && (await openMenuButton.isVisible())) {
            await openMenuButton.click();
            await page.waitForFunction(
              (link) => link !== null && link.getBoundingClientRect().left >= 0,
              await startNewChatLink.elementHandle(),
              { timeout: UI_TIMEOUT_MS },
            );
          }
          await startNewChatLink.click();
          await page.waitForTimeout(2000);
        }
      },
    },

    {
      name: "sidechain-task-modal",
      setup: async (page) => {
        const sidechainTaskButton = page.locator('[data-testid="task-modal-button"]').first();
        if (await sidechainTaskButton.isVisible()) {
          // A click while the conversation is still rendering can be lost; click once more then.
          const modal = page.locator('[data-testid="task-modal"]');
          for (let attempt = 0; attempt < 2; attempt++) {
            await sidechainTaskButton.click();
            const opened = await modal
              .waitFor({ state: "visible", timeout: UI_TIMEOUT_MS })
              .then(() => true)
              .catch(() => false);
            if (opened) break;
          }
          await modal.waitFor({ state: "visible", timeout: UI_TIMEOUT_MS });
        }
      },
    },

    {
      name: "right-panel-git-tab-opened",
      setup: async (page) => {
        await ensureRightPanelOpen(page);
        const gitTabButton = page.locator('[data-testid="right-panel-tab-git"]');
        if (await gitTabButton.isVisible()) {
          await gitTabButton.click();
          await page.waitForTimeout(1000);
        }
      },
    },

    {
      name: "right-panel-file-diffs-opened",
      setup: async (page) => {
        await ensureRightPanelOpen(page);
        const gitTabButton = page.locator('[data-testid="right-panel-tab-git"]');
        if (await gitTabButton.isVisible()) {
          await gitTabButton.click();
          await page.waitForTimeout(1000);
        }

        const gitFileButton = page.locator('[data-testid="git-file-button"]').first();
        if (await gitFileButton.isVisible()) {
          await gitFileButton.click();
          await page.waitForSelector('[data-testid="git-file-dialog"]', {
            state: "visible",
            timeout: UI_TIMEOUT_MS,
          });
        }
      },
    },

    {
      name: "right-panel-review-opened",
      setup: async (page) => {
        await ensureRightPanelOpen(page);
        const reviewTabButton = page.locator('[data-testid="right-panel-tab-review"]');
        if (await reviewTabButton.isVisible()) {
          await reviewTabButton.click();
          await page.waitForTimeout(1000);
        }
      },
    },

    {
      name: "right-panel-browser-opened",
      setup: async (page) => {
        await ensureRightPanelOpen(page);
        const browserTabButton = page.locator('[data-testid="right-panel-tab-browser"]');
        if (await browserTabButton.isVisible()) {
          await browserTabButton.click();
          await page.waitForTimeout(1000);
        }
      },
    },
  ],
});
