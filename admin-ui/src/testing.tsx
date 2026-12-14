import "./styles.css";
import { createMemoryRouter, type RouteObject } from "react-router";
import { RouterProvider } from "react-router/dom";
import { render } from "vitest-browser-react";
import { Layout } from "./Layout";
import { basename, routes } from "./routes";

// Renders the production routes, or a tree made from them, at a path, with
// the production basename.
export async function renderAt(path: string, tree: RouteObject[] = routes) {
  const router = createMemoryRouter(tree, {
    basename,
    initialEntries: [path],
  });
  const screen = await render(<RouterProvider router={router} />);
  return { router, screen };
}

// The production routes with more routes first inside the common layout.
export function routesWith(...added: RouteObject[]): RouteObject[] {
  function add(route: RouteObject): RouteObject {
    if (route.index) {
      return route;
    }
    if (route.Component === Layout) {
      return { ...route, children: [...added, ...(route.children ?? [])] };
    }
    return { ...route, children: route.children?.map(add) };
  }
  return routes.map(add);
}
