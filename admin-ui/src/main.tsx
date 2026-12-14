import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { basename, routes } from "./routes";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("The page has no #root element");
}

const router = createBrowserRouter(routes, { basename });

createRoot(root).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
