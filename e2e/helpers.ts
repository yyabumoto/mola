import type { Page } from "@playwright/test";

export const contentSecurityPolicy =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'";

/** The headers of every response under /manage/ other than the hashed files. */
export const manageHeaders = {
  "content-security-policy": contentSecurityPolicy,
  "x-robots-tag": "noindex",
  "cache-control": "no-cache",
};

export const immutable = "public, max-age=31536000, immutable";

declare global {
  interface Window {
    cspViolations: string[];
  }
}

/**
 * Records the page's CSP violations, from the securitypolicyviolation event
 * and from the console, from before any script of the page runs.
 */
export async function trackCspViolations(
  page: Page,
): Promise<() => Promise<string[]>> {
  const consoleMessages: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) {
      consoleMessages.push(message.text());
    }
  });
  await page.addInitScript(() => {
    window.cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.cspViolations.push(
        `${event.violatedDirective} ${event.blockedURI}`,
      );
    });
  });
  return async () => [
    ...(await page.evaluate(() => window.cspViolations)),
    ...consoleMessages,
  ];
}
