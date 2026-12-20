import type { Page } from "@playwright/test";

export async function readClipboardText(page: Page): Promise<string> {
  const text = await page.evaluate(() => navigator.clipboard.readText());
  // Windows clipboard readback may use CRLF. Keep lone CRs and every line break.
  return text.replace(/\r\n/g, "\n");
}
