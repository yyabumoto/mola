import { expect, test } from "@playwright/test";
import { manageHeaders, trackCspViolations } from "./helpers";

for (const [title, path, heading] of [
  [
    "/manage/ loads with the production CSP and no violations",
    "/manage/",
    "Artifacts",
  ],
  [
    "a deep path opened directly returns the SPA",
    "/manage/artifacts/abc",
    "Artifact detail",
  ],
]) {
  test(title, async ({ page }) => {
    const violations = await trackCspViolations(page);

    const response = await page.goto(path);

    expect(response?.status()).toBe(200);
    expect(await response?.allHeaders()).toMatchObject(manageHeaders);
    // The heading is rendered by the SPA's script, so the script ran under
    // the CSP.
    await expect(
      page.getByRole("heading", { level: 1, name: heading }),
    ).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await violations()).toEqual([]);
  });
}

test("the violation tracking detects a violation", async ({ page }) => {
  const violations = await trackCspViolations(page);
  await page.goto("/manage/");
  await expect(
    page.getByRole("heading", { level: 1, name: "Artifacts" }),
  ).toBeVisible();

  await page.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = "body { color: red; }";
    document.head.append(style);
  });

  await expect
    .poll(async () => (await violations()).join("\n"))
    .toContain("style-src");
});
