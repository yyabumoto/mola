import { describe, expect, test } from "vitest";
import { renderAt } from "./testing";

describe("Layout", () => {
  test("the header links point under the basename", async () => {
    const { screen } = await renderAt("/manage/");
    await expect
      .element(screen.getByRole("link", { name: "Artifacts" }))
      .toHaveAttribute("href", "/manage/");
    await expect
      .element(screen.getByRole("link", { name: "Passkeys" }))
      .toHaveAttribute("href", "/manage/settings/passkeys");
  });

  test("Artifacts is the current page on /manage/", async () => {
    const { screen } = await renderAt("/manage/");
    await expect
      .element(screen.getByRole("link", { name: "Artifacts" }))
      .toHaveAttribute("aria-current", "page");
    await expect
      .element(screen.getByRole("link", { name: "Passkeys" }))
      .not.toHaveAttribute("aria-current");
  });

  test("no link is the current page on an artifact", async () => {
    const { screen } = await renderAt("/manage/artifacts/abc");
    await expect
      .element(
        screen.getByRole("heading", { level: 1, name: "Artifact detail" }),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Artifacts" }))
      .not.toHaveAttribute("aria-current");
    await expect
      .element(screen.getByRole("link", { name: "Passkeys" }))
      .not.toHaveAttribute("aria-current");
  });

  test("clicking Passkeys opens Passkeys", async () => {
    const { screen } = await renderAt("/manage/");

    await screen.getByRole("link", { name: "Passkeys" }).click();

    await expect
      .element(screen.getByRole("heading", { level: 1, name: "Passkeys" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Passkeys" }))
      .toHaveAttribute("aria-current", "page");
  });

  test("Sign out does nothing yet", async () => {
    const { router, screen } = await renderAt("/manage/settings/passkeys");
    const button = screen.getByRole("button", { name: "Sign out" });
    await expect.element(button).toHaveAttribute("type", "button");

    await button.click();

    await expect
      .element(screen.getByRole("heading", { level: 1, name: "Passkeys" }))
      .toBeVisible();
    expect(router.state.location.pathname).toBe("/manage/settings/passkeys");
  });
});
