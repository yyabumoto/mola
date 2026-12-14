import { createMemoryRouter, data, type RouteObject } from "react-router";
import { RouterProvider } from "react-router/dom";
import { describe, expect, test } from "vitest";
import { render } from "vitest-browser-react";
import { basename } from "../routes";
import { RouteError } from "./RouteError";

function Boom(): never {
  throw new Error("boom");
}

function Unreachable() {
  return <h1>Unreachable</h1>;
}

async function renderWithError(child: RouteObject) {
  const router = createMemoryRouter(
    [{ ErrorBoundary: RouteError, children: [{ path: "boom", ...child }] }],
    { basename, initialEntries: ["/manage/boom"] },
  );
  return render(<RouterProvider router={router} />);
}

describe("RouteError", () => {
  test("an error thrown while rendering shows the error screen", async () => {
    const screen = await renderWithError({ Component: Boom });

    await expect
      .element(
        screen.getByRole("heading", { level: 1, name: "Something went wrong" }),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Go to Artifacts" }))
      .toHaveAttribute("href", "/manage/");
    await expect
      .element(screen.getByRole("navigation"))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("boom")).not.toBeInTheDocument();
  });

  test("an error response shows its status", async () => {
    const screen = await renderWithError({
      loader: () => {
        throw data("Not Found", { status: 404, statusText: "Not Found" });
      },
      Component: Unreachable,
    });

    await expect.element(screen.getByText("404 Not Found")).toBeVisible();
  });
});
