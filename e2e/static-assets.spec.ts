import { expect, type Page, type Response, test } from "@playwright/test";
import { contentSecurityPolicy, immutable, manageHeaders } from "./helpers";

async function open(page: Page, path: string): Promise<Response> {
  const response = await page.goto(path);
  if (!response) {
    throw new Error(`No response for ${path}`);
  }
  return response;
}

test("a fetch for a path that is not a built file gets index.html with the headers", async ({
  page,
}) => {
  const spaBody = await (await open(page, "/manage/")).text();
  const path = "/manage/no/such/file";
  const sent = page.waitForRequest(
    (request) => new URL(request.url()).pathname === path,
  );

  const fetched = await page.evaluate(async (url) => {
    const response = await fetch(url);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      headers[name] = value;
    });
    return { status: response.status, headers, body: await response.text() };
  }, path);

  // The fallback must also hold for requests that are not navigations.
  const sentHeaders = await (await sent).allHeaders();
  expect(sentHeaders["sec-fetch-mode"]).toBe("cors");
  expect(fetched.status).toBe(200);
  expect(fetched.headers).toMatchObject(manageHeaders);
  expect(fetched.body).toBe(spaBody);
});

for (const path of ["/manage", "/manage/index.html"]) {
  test(`${path} redirects to /manage/ with the headers`, async ({
    request,
    baseURL,
  }) => {
    const response = await request.get(path, { maxRedirects: 0 });

    expect(response.status()).toBe(307);
    const location = new URL(response.headers().location, baseURL);
    expect(location.pathname).toBe("/manage/");
    expect(response.headers()).toMatchObject(manageHeaders);
  });
}

test("the hashed files carry only the immutable Cache-Control", async ({
  request,
}) => {
  const html = await (await request.get("/manage/")).text();
  // The file names change with every build, so they are taken from what is
  // served rather than from dist/.
  const paths = [...new Set(html.match(/\/manage\/assets\/[^"'\s>]+/g))];
  expect(paths.length).toBeGreaterThan(0);

  for (const path of paths) {
    const response = await request.get(path);
    const cacheControl = response
      .headersArray()
      .filter(({ name }) => name.toLowerCase() === "cache-control")
      .map(({ value }) => value);

    expect(response.status(), path).toBe(200);
    expect(cacheControl, path).toEqual([immutable]);
    expect(response.headers(), path).toMatchObject({
      "content-security-policy": contentSecurityPolicy,
      "x-robots-tag": "noindex",
    });
  }
});

test("/ returns the same 404 as a path that does not exist", async ({
  page,
}) => {
  // The date changes between the two requests.
  const withoutDate = (headers: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(headers).filter(([name]) => name !== "date"),
    );

  // Each body is read before the next navigation, which can discard it.
  const root = await open(page, "/");
  const rootHeaders = withoutDate(await root.allHeaders());
  const rootBody = await root.text();
  const missing = await open(page, "/no/such/path");

  expect(root.status()).toBe(404);
  expect(missing.status()).toBe(404);
  expect(withoutDate(await missing.allHeaders())).toEqual(rootHeaders);
  expect(await missing.text()).toBe(rootBody);
});

for (const path of [
  "/api/v1/artifacts",
  "/artifact/abc",
  "/raw/abc/index.html",
]) {
  test(`a navigation to ${path} is answered by the Worker`, async ({
    page,
    request,
  }) => {
    const spaBody = await (await request.get("/manage/")).text();

    const response = await open(page, path);
    const headers = await response.allHeaders();
    const body = await response.text();

    // Every response under /manage/ carries the admin UI's CSP, while the
    // Worker may set other security headers of its own.
    expect(headers["content-security-policy"]).not.toBe(contentSecurityPolicy);
    expect(body).not.toContain('<div id="root">');
    expect(body).not.toBe(spaBody);
  });
}
