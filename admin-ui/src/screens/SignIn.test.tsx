import { describe, expect, test } from "vitest";
import { renderAt } from "../testing";

describe("SignIn", () => {
  test("has the passkey button, not usable yet", async () => {
    const { screen } = await renderAt("/manage/sign-in");
    const button = screen.getByRole("button", {
      name: "Sign in with a passkey",
    });
    await expect.element(button).toBeVisible();
    await expect.element(button).toHaveAttribute("type", "button");
    await expect.element(button).toHaveAttribute("aria-disabled", "true");
  });

  test("has the Google link to Sign in itself, not usable yet", async () => {
    const { screen } = await renderAt("/manage/sign-in");
    const link = screen.getByRole("link", { name: "Sign in with Google" });
    await expect.element(link).toHaveAttribute("href", "/manage/sign-in");
    await expect.element(link).toHaveAttribute("aria-disabled", "true");
    await expect
      .element(screen.getByText("(first-time setup and recovery)"))
      .toBeVisible();
  });

  test("the Google link keeps the return target", async () => {
    const { screen } = await renderAt("/manage/sign-in?returnTo=%2Fmanage%2Fa");
    await expect
      .element(screen.getByRole("link", { name: "Sign in with Google" }))
      .toHaveAttribute("href", "/manage/sign-in?returnTo=%2Fmanage%2Fa");
  });

  test("the passkey button does nothing yet", async () => {
    const { router, screen } = await renderAt(
      "/manage/sign-in?returnTo=%2Fmanage%2Fa",
    );

    // Playwright does not click an element with aria-disabled="true", but the
    // browser still lets a person click it.
    await screen
      .getByRole("button", { name: "Sign in with a passkey" })
      .click({ force: true });

    await expect
      .element(screen.getByRole("heading", { level: 1, name: "Sign in" }))
      .toBeVisible();
    expect(router.state.location.pathname).toBe("/manage/sign-in");
    expect(router.state.location.search).toBe("?returnTo=%2Fmanage%2Fa");
  });

  test("the passkey button is the primary button", async () => {
    const { screen } = await renderAt("/manage/sign-in");
    const button = screen.getByRole("button", {
      name: "Sign in with a passkey",
    });
    await expect.element(button).toBeVisible();

    const style = getComputedStyle(button.element());
    expect(style.backgroundColor).toBe("rgb(9, 105, 218)");
    expect(style.color).toBe("rgb(255, 255, 255)");
  });
});
