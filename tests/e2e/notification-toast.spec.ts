import { expect, test } from "@playwright/test";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_CONTACT_GROUP_101 } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

for (const [width, height, count] of [[840, 560, 8], [1080, 720, 10]]) {
  test(`latest reminder stays clickable at ${width}x${height}`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height });
    await page.clock.install();
    await page.context().route("**/*", route => {
      const url = new URL(route.request().url());
      return url.origin === baseURL && !url.pathname.startsWith("/api/") ? route.continue() : route.abort();
    });
    await page.addInitScript(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden" });
      for (const name of ["Notification", "AudioContext", "webkitAudioContext"]) {
        Reflect.deleteProperty(window, name);
      }
    });
    const newMessages = Array.from({ length: count }, (_, index) => ({
      ...SYNTHETIC_CONTACT_GROUP_101.message,
      id: String(5001 + index), mid: String(5001 + index), time: 1700000501 + index,
      text: `Reminder ${index + 1}`, content: `Reminder ${index + 1}`,
    }));
    const { getRecordedReads } = await setupDeterministicMocks(page, {
      pollResponseMap: { "101": { accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101", newMessages } },
    });
    await page.goto("/");
    await expect(page.getByTestId("message-1003")).toBeVisible();
    await page.getByRole("log").focus();
    await page.clock.fastForward(30_000);

    const cards = page.getByRole("status").filter({ hasText: "Reminder" });
    await expect(cards).toHaveCount(count);
    await expect(page.getByRole("log")).toBeFocused();
    for (let remaining = count; remaining > count - 2; remaining--) {
      await expect(cards.last()).toContainText(`Reminder ${remaining}`);
      await expect(cards.last()).toBeInViewport({ ratio: 1 });
      // Click by coordinates so Playwright cannot scroll an unreachable button into view.
      const box = await cards.last().getByRole("button").boundingBox();
      if (!box) throw new Error("Missing dismiss button");
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect(cards).toHaveCount(remaining - 1);
    }
    await page.setViewportSize({ width: 840, height: 560 });
    await page.evaluate(() => { document.documentElement.style.zoom = "1.5"; });
    await expect(cards.last()).toBeInViewport({ ratio: 1 });
    await cards.first().getByRole("button").focus();
    await page.keyboard.press("Tab");
    const second = cards.nth(1).getByRole("button");
    await expect(second).toBeFocused();
    await expect(second).toBeInViewport({ ratio: 1 });
    // Returning to the latest card must leave the current Enter target visible, too.
    const bounds = await second.boundingBox();
    if (!bounds) throw new Error("Missing keyboard target");
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.wheel(0, 1000);
    await expect(cards.last()).toBeInViewport({ ratio: 1 });
    // At high zoom the two cards can overlap. Both dismiss targets must still win hit testing.
    await page.setViewportSize({ width: 420, height: 210 });
    for (const target of [second, cards.last().getByRole("button")]) {
      await expect.poll(() => target.evaluate(button => {
        const box = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
    }
    await expect(second).toBeFocused();
    await expect(second).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Enter");
    await expect(cards).toHaveCount(count - 3);
    await expect(cards.nth(1)).toContainText("Reminder 3");
    await page.clock.fastForward(4000);
    await expect(cards).toHaveCount(0);
    expect(getRecordedReads()).toEqual([]);
  });
}
