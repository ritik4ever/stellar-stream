import { expect, test, type Locator } from "@playwright/test";

test.use({ viewport: { width: 320, height: 800 }, serviceWorkers: "block" });

async function expectUnclipped(locator: Locator) {
  await expect(locator).toBeVisible();
  const bounds = await locator.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
  expect(await locator.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
}

test("keeps an unacknowledged claim readable and recoverable at 320px and 200% text size", async ({
  page,
  context,
}) => {
  await page.route("**/api/**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/config", (route) =>
    route.fulfill({ json: { allowedAssets: ["USDC"] } }),
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "StellarStream" })).toBeVisible();
  await page.addStyleTag({ content: "html { font-size: 200%; }" });

  const moduleUrl = "/src/services/pendingClaim.ts";
  const reference = "abcdef01".repeat(8);
  await page.evaluate(async ({ moduleUrl, reference }) => {
    const { setPendingClaim } = await import(moduleUrl);
    setPendingClaim({ reference, streamId: "42", status: "pending" });
  }, { moduleUrl, reference });

  await context.setOffline(true);
  await expect(page.getByText("You're offline.")).toBeVisible();
  const guard = page.getByRole("region", { name: "Connection and transaction status" });
  const check = guard.getByRole("button", { name: "Check transaction status" });
  const duplicate = guard.getByRole("button", { name: "Resubmit claim" });

  const hash = guard.locator("code");
  await expect(hash).toHaveText(reference);
  const fragments = await hash.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return Array.from(range.getClientRects(), ({ left, right }) => ({ left, right }));
  });
  expect(fragments.length).toBeGreaterThan(1);
  expect(fragments.every(({ left, right }) => left >= 0 && right <= 320)).toBe(true);
  await expectUnclipped(guard);
  await expectUnclipped(check);
  await expectUnclipped(duplicate);
  await expect(check).toBeDisabled();
  await expect(duplicate).toBeDisabled();

  await context.setOffline(false);
  await page.evaluate(async (moduleUrl) => {
    const { waitForClaimRecovery, setPendingClaim } = await import(moduleUrl);
    void waitForClaimRecovery(async () => true).then(() => setPendingClaim(null));
  }, moduleUrl);
  await expect(page.getByText("You're offline.")).toHaveCount(0);
  await expectUnclipped(check);
  await expectUnclipped(duplicate);
  await expect(duplicate).toBeDisabled();
  await check.focus();
  await expect(check).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(guard).toHaveCount(0);
});
