import { defineConfig, devices } from "@playwright/test";
import { localStateDir } from "./e2e/local-state";

const origin = "http://127.0.0.1:8787";

// The variables are set in the command rather than in webServer.env,
// which is not documented to keep the rest of the environment.
const wrangler =
  "WRANGLER_SEND_METRICS=false WRANGLER_SEND_ERROR_REPORTS=false CLOUDFLARE_CF_FETCH_ENABLED=false wrangler";

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: true,
  reporter: "list",
  use: { baseURL: origin },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // The state is removed here rather than at the top of this file, which
    // the worker processes load as well.
    command: [
      `rm -rf ${localStateDir}`,
      "npm run build",
      `${wrangler} d1 migrations apply DB --local --persist-to ${localStateDir} --force`,
      `${wrangler} dev --local --ip 127.0.0.1 --port 8787 --show-interactive-dev-session=false --persist-to ${localStateDir}`,
    ].join(" && "),
    url: `${origin}/manage/`,
    // Never test another wrangler dev that happens to listen on the port.
    reuseExistingServer: false,
    timeout: 120_000,
  },
  globalSetup: "./e2e/global-setup.ts",
});
