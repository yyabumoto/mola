import "./styles.css";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { render } from "vitest-browser-react";
import { basename, routes } from "./routes";

// Renders the production routes at a path, with the production basename.
export async function renderAt(path: string) {
  const router = createMemoryRouter(routes, {
    basename,
    initialEntries: [path],
  });
  const screen = await render(<RouterProvider router={router} />);
  return { router, screen };
}
