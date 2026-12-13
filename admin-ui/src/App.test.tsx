import { expect, test } from "vitest";
import { render } from "vitest-browser-react";
import { App } from "./App";

test("App renders the heading", async () => {
  const screen = await render(<App />);
  await expect
    .element(screen.getByRole("heading", { level: 1, name: "mola" }))
    .toBeVisible();
});
