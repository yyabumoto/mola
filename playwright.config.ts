import { defineConfig, devices } from "@playwright/test";

const origin = "http://127.0.0.1:8787";

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: true,
  reporter: "list",
  use: { baseURL: origin },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // The variables are set in the command rather than in webServer.env,
    // which is not documented to keep the rest of the environment.
    command:
      "npm run build && WRANGLER_SEND_METRICS=false WRANGLER_SEND_ERROR_REPORTS=false CLOUDFLARE_CF_FETCH_ENABLED=false wrangler dev --local --ip 127.0.0.1 --port 8787 --show-interactive-dev-session=false",
    url: `${origin}/manage/`,
    // Never test another wrangler dev that happens to listen on the port.
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
