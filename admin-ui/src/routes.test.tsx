import { describe, expect, test } from "vitest";
import { renderAt } from "./testing";

describe("routes", () => {
  test.each([
    ["/manage/", "Artifacts"],
    ["/manage/artifacts/new", "New artifact"],
    ["/manage/artifacts/abc", "Artifact detail"],
    ["/manage/artifacts/abc/versions/new", "New version"],
    ["/manage/settings/passkeys", "Passkeys"],
    ["/manage/sign-in", "Sign in"],
    ["/manage/artifacts/new/", "New artifact"],
  ])("%s shows %s", async (path, name) => {
    const { screen } = await renderAt(path);
    await expect
      .element(screen.getByRole("heading", { level: 1, name }))
      .toBeVisible();
  });

  test.each([
    "/manage/no-such-page",
    "/manage/artifacts/abc/versions",
    "/manage/sign-in/extra",
  ])("%s shows Page not found with the header", async (path) => {
    const { screen } = await renderAt(path);
    await expect
      .element(
        screen.getByRole("heading", { level: 1, name: "Page not found" }),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("navigation", { name: "Main" }))
      .toBeVisible();
  });

  test.each([
    "/manage/",
    "/manage/artifacts/new",
    "/manage/artifacts/abc",
    "/manage/artifacts/abc/versions/new",
    "/manage/settings/passkeys",
  ])("%s has the common header", async (path) => {
    const { screen } = await renderAt(path);
    await expect
      .element(screen.getByRole("navigation", { name: "Main" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Sign out" }))
      .toBeVisible();
  });

  test("/manage/sign-in has no common header", async () => {
    const { screen } = await renderAt("/manage/sign-in");
    await expect
      .element(screen.getByRole("heading", { level: 1, name: "Sign in" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("navigation"))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Sign out" }))
      .not.toBeInTheDocument();
  });

  test("the link on Page not found goes to Artifacts", async () => {
    const { router, screen } = await renderAt("/manage/no-such-page");

    await screen.getByRole("link", { name: "Go to Artifacts" }).click();

    await expect
      .element(screen.getByRole("heading", { level: 1, name: "Artifacts" }))
      .toBeVisible();
    expect(router.state.location.pathname).toBe("/manage/");
  });
});
