import { createMemoryRouter, data, type RouteObject } from "react-router";
import { RouterProvider } from "react-router/dom";
import { describe, expect, test } from "vitest";
import { render } from "vitest-browser-react";
import { Layout } from "../Layout";
import { basename, routes } from "../routes";
import { RouteError } from "./RouteError";

function Boom(): never {
  throw new Error("boom");
}

function Unreachable() {
  return <h1>Unreachable</h1>;
}

async function renderTree(tree: RouteObject[]) {
  const router = createMemoryRouter(tree, {
    basename,
    initialEntries: ["/manage/boom"],
  });
  return render(<RouterProvider router={router} />);
}

// The production routes with a screen at /manage/boom inside the layout
// that throws while rendering.
function withThrowingScreen(route: RouteObject): RouteObject {
  if (route.index) {
    return route;
  }
  if (route.Component === Layout) {
    return {
      ...route,
      children: [{ path: "boom", Component: Boom }, ...(route.children ?? [])],
    };
  }
  return { ...route, children: route.children?.map(withThrowingScreen) };
}

describe("RouteError", () => {
  test("an error thrown by a screen shows the error screen without the header", async () => {
    const screen = await renderTree(routes.map(withThrowingScreen));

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
    // An error response would mean the throwing screen was never matched.
    await expect
      .element(screen.getByText("404 Not Found"))
      .not.toBeInTheDocument();
  });

  test("an error response shows its status", async () => {
    const screen = await renderTree([
      {
        ErrorBoundary: RouteError,
        children: [
          {
            path: "boom",
            loader: () => {
              throw data("Not Found", { status: 404, statusText: "Not Found" });
            },
            Component: Unreachable,
          },
        ],
      },
    ]);

    await expect.element(screen.getByText("404 Not Found")).toBeVisible();
  });
});
