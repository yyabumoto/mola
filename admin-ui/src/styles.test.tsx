import { afterEach, describe, expect, test } from "vitest";
import { cdp } from "vitest/browser";
import { renderAt } from "./testing";

async function renderArtifacts() {
  const { screen } = await renderAt("/manage/");
  await expect
    .element(screen.getByRole("heading", { level: 1, name: "Artifacts" }))
    .toBeVisible();
}

describe("styles", () => {
  afterEach(async () => {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  });

  test("the light scheme is the default", async () => {
    await renderArtifacts();

    const body = getComputedStyle(document.body);
    expect(body.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(body.color).toBe("rgb(31, 35, 40)");
  });

  test("prefers-color-scheme: dark switches to the dark colors", async () => {
    await renderArtifacts();

    await cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    });

    const body = getComputedStyle(document.body);
    expect(body.backgroundColor).toBe("rgb(13, 17, 23)");
    expect(body.color).toBe("rgb(240, 246, 252)");
  });

  test("the root follows both color schemes", async () => {
    await renderArtifacts();

    expect(getComputedStyle(document.documentElement).colorScheme).toBe(
      "light dark",
    );
  });
});
