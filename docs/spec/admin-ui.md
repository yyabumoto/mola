# Artifact Registry — Admin UI

The admin UI is where the administrator manages artifacts. It is a single-page application (SPA) served as static files under `/manage/`, and a client of the registry API ([api.md](api.md)): it reads and writes nothing except through the API.

## Decisions

| Item | Decision |
|---|---|
| Rendering | Static SPA served as static files. Every read and write goes through the registry API. |
| UI library | React |
| Routing and data loading | React Router in SPA (data router) mode; `loader`s read from the API, `action`s write to it. No separate data-fetching library. |
| Styling | Hand-written CSS with CSS custom properties. No CSS framework. |
| Language | English only |
| Color scheme | Follows the OS (`prefers-color-scheme`), no toggle |
| Devices | Desktop first; listing, switching visibility and deleting also work at phone width |
| Location | `/manage/`. The root path `/` returns the same 404 as any path that does not exist. |
| Testing | Screens and components: Vitest browser mode (Playwright, Chromium). End to end: Playwright against the built SPA on `wrangler dev` ([Testing](#testing)). |

### Why a static SPA

Rather than server-side rendering:

- The admin UI is a client of the API, so the endpoints that API tokens and the MCP server will use later are exercised by the admin UI first. Server-side rendering would read the database directly and add a second path next to the JSON API.
- Uploading directly to object storage, previewing a pending version and building the export zip need client-side code anyway.
- Static files are served without running the Worker, so rendering uses none of the Workers Free CPU time (10 ms per request) or request quota.

## URLs

| Path | Response |
|---|---|
| `/manage/` | The SPA's `index.html` |
| `/manage/<path>` that is a built file (`/manage/assets/...`) | That file |
| `/manage/<path>` that is not a built file (for example `/manage/artifacts/abc`) | The SPA's `index.html` with status 200, so a deep link or a reload opens the SPA, which shows the screen for the path |
| `/manage` | `307` redirect to `/manage/` |
| `/manage/index.html` | `307` redirect to `/manage/` |
| `/` | The same 404 as any path that does not exist |

- Only paths under `/manage/` fall back to the SPA. Every other path, including `/artifact/`, `/raw/` and the API, is handled by the Worker and never answered with the SPA's `index.html`, also for navigations.
- A request under `/manage/` for a hashed file that no longer exists (for example after a deploy) is answered with `index.html`, not with a 404.

## Response headers

Every response under `/manage/`, and `/manage` itself, carries:

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'` |
| `X-Robots-Tag` | `noindex` |
| `Cache-Control` | `public, max-age=31536000, immutable` for every path under `/manage/assets/`, where the hashed files are; `no-cache` for every other path, including `index.html`, the fallback to it and files without a hash |

The Content-Security-Policy:

| Directive | Why |
|---|---|
| `default-src 'none'` | Every kind of resource that is not listed below (objects, media, workers, manifests) is refused. |
| `script-src 'self'`, `style-src 'self'`, `font-src 'self'`, `img-src 'self'` | Scripts, styles, fonts and images come only from the registry's own files. The SPA uses no inline scripts or styles and no external fonts. |
| `connect-src 'self'` | The SPA connects only to the registry API. Uploads go through the API. If direct uploads to R2 with presigned URLs are used ([storage.md](storage.md#direct-uploads-with-presigned-urls)), the R2 endpoint used for them is added. |
| `frame-src 'self'` | Previews of artifacts are framed from `/raw/` on the same origin. |
| `base-uri 'none'` | `default-src` does not cover `<base>`, so it is closed explicitly. |
| `frame-ancestors 'none'` | The admin UI is never embedded in another page. |

- `img-src` and `font-src` do not allow `data:` URIs. The build therefore never inlines images or fonts as `data:` URIs ([Source and build](#source-and-build)).
- `'self'` includes `/raw/`, where the artifacts' content is served on the same origin. The sandbox of `/raw/` ([Isolation](overview.md#isolation)) takes effect only when a file is opened as a document. A script or a stylesheet from `/raw/` loaded by an admin UI page runs or applies with the admin UI's origin, so `script-src 'self'` and `style-src 'self'` do not stop an HTML injection into the admin UI from using an artifact's JS or CSS. A path cannot be added to `'self'`, and a source with a path needs the host name. To make up for this, `/raw/` must not serve its files as scripts or styles to documents on the registry's own origin, while still serving them as documents in frames and to the artifacts' own requests from their opaque origin.
- `index.html` and its fallback have fixed URLs, so the browser revalidates them on every load and picks up a new deploy. The hashed files never change their content.
- The rule is chosen by path, so a request for a file under `/manage/assets/` that does not exist gets the fallback `index.html` cached as immutable.
  - For the files of earlier deploys this does no harm: a hashed file name is never reused, so the URL never becomes a valid file again.
  - For the files of a new deploy it can. A deploy takes up to a few seconds to reach every Cloudflare location, and requests from one page can reach different versions during that time, also when a version is deployed to all traffic at once. Each version looks up only its own static assets, so a browser can get the new `index.html` from the new version and then request a new hashed file from the previous version, which answers with `index.html` ([Version skew and static assets](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/)).
  - The browser then keeps `index.html` under the new file's URL for a year. A module script served as HTML is not run, so the admin UI does not start in that browser. Only a browser that opens the admin UI in the seconds after a deploy is affected.
  - The admin UI starts again in that browser once its cache for the site is cleared, or once a later deploy changes the file's hash. A deploy that does not change the admin UI keeps the same hashes.

## Source and build

```
admin-ui/
  index.html        Vite entry point
  public/_headers   Response header rules, copied to dist/_headers
  src/              SPA source (TypeScript and React), with the component tests next to the files they test (*.test.tsx)
  tsconfig.json     Type checking with the DOM and JSX
  vite.config.ts
dist/               Build output, not in git
```

- `npm run build` builds the SPA with Vite into `dist/`. Vite's `base` is `/manage/`, so the HTML refers to `/manage/assets/...`, and the files are written to the top of `dist/`.
- `build.assetsInlineLimit` is `0`. By default Vite inlines small images and fonts as `data:` URIs, which the Content-Security-Policy refuses. Every asset is a hashed file under `/manage/assets/` instead, and is cached as immutable.
- The SPA is kept outside `src/`, which is type checked with the Worker's types and has no DOM. `npm run typecheck` checks `admin-ui/` with its own `tsconfig.json`, and `npm run lint` covers `admin-ui/`.
- `npm run dev` builds the SPA before starting `wrangler dev`, which serves the built files.

## Serving on Cloudflare

The SPA is served from the static assets of the same Worker ([Static Assets](https://developers.cloudflare.com/workers/static-assets/)). The `assets` settings in `wrangler.jsonc`:

| Setting | Value | Why |
|---|---|---|
| `directory` | `./dist` | The build output. |
| `base_path` | `/manage` | `dist/` is served under `/manage/`, matching Vite's `base`. Requests outside `/manage` never look up the static assets ([Serving a subdirectory](https://developers.cloudflare.com/workers/static-assets/routing/advanced/serving-a-subdirectory/)). |
| `not_found_handling` | `single-page-application` | A path that is not a built file returns `index.html` with status 200 ([SPA](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/)). |
| `run_worker_first` | `["/*", "!/manage", "!/manage/*"]` | `/manage` and every path under `/manage/` go to the static assets without running the Worker, whether or not the request is a navigation. Without it, requests that are not navigations (for example `fetch`) would run the Worker and get its 404 without the headers. Every other path runs the Worker. |
| `html_handling` | Not set (`auto-trailing-slash`) | Gives the 307 redirects of `/manage` and `/manage/index.html` to `/manage/`. |

- There is no assets binding. The Worker does not read the static assets.
- The headers come from `_headers` ([Headers](https://developers.cloudflare.com/workers/static-assets/headers/)), with the paths written as public URLs including `/manage`. `/manage/*` does not match `/manage`, so `/manage` has its own rule with the same headers; if `/manage` ever serves the page instead of redirecting, it keeps the same policy. The rule for `/manage/assets/*` removes the `Cache-Control` of `/manage/*` with `! Cache-Control` before setting its own, because two rules that set the same header are joined with a comma.
- `_headers` applies to every response from the static assets, including the fallback to `index.html` and the redirects, and is not served as a file. It is not applied to responses made by the Worker, so the Worker's responses carry none of these headers.
- The static files and the Worker are deployed together by `wrangler deploy` ([deployment.md](deployment.md)).

## Testing

| Layer | Tool | What it checks |
|---|---|---|
| Worker | Vitest with the Cloudflare workers pool | API, `/artifact/`, `/raw/` and the database |
| Admin UI screens and components | Vitest browser mode, with Playwright running Chromium | Screens and components in a real browser (DOM, iframes, CSS) |
| End to end | Playwright | The built SPA served by `wrangler dev`, opened in Chromium, and the API called over HTTP |

- The Worker tests and the admin UI tests are two projects in `vitest.config.ts`, `worker` and `admin-ui`, and `npm test` runs both. The Worker tests call the Worker directly and do not pass through the static assets.
- Vitest browser mode and the Playwright end-to-end tests use the same Chromium: the one in the official Playwright Docker image, whose version matches the `playwright` and `@playwright/test` packages. Browsers are not downloaded with `npx playwright install`.
- jsdom is not used: CSP, iframes and other real browser behavior cannot be checked with it.
- Every test runs locally, in CI as on a developer's machine: `wrangler dev --local` with the local D1 and R2 (Miniflare). No test reaches the production Worker, D1 or R2, and the test jobs get no Cloudflare credentials.

### Files and commands

| Command | Runs |
|---|---|
| `npm test` | Both Vitest projects. Needs Chromium. |
| `npm run test:worker` | The Worker tests only. Needs no browser. |
| `npm run test:admin-ui` | The admin UI tests only. |
| `npm run test:e2e` | The end-to-end tests in `e2e/`. Builds the SPA, starts `wrangler dev` on a fresh local state on `127.0.0.1:8787` and runs the tests against it ([End-to-end tests](#end-to-end-tests)). |
| `npm run check:build` | The check of the build output in `dist/` ([Check of the build output](#check-of-the-build-output)). |
| `npm run test:check-build` | The tests of that check. |

- Admin UI tests are `admin-ui/src/**/*.test.tsx`, next to the files they test, and render components with `vitest-browser-react`.
- End-to-end tests are `e2e/*.spec.ts`, configured in `playwright.config.ts`.
- In the development containers, the browser tests run in the `browser` service, which uses the Playwright image: `docker compose run --rm browser npm ci`, then `docker compose run --rm browser npm test` or `npm run test:e2e`. The `app` service has no browser and runs `npm run test:worker`. The two services keep separate `node_modules` volumes, because they run as different users on different images.

### End-to-end tests

The end-to-end tests check what the Worker tests cannot reach: the admin UI and the static asset routing as a browser gets them, and the API along the path a client's request takes (HTTP, the static asset routing, the Worker, the local D1 and R2).

The admin UI and the static assets:

- `/manage/` and a deep path under it load the SPA with the headers in [Response headers](#response-headers), and the page logs no CSP violation. Violations are collected from the `securitypolicyviolation` event and from the console; a test injects an inline style to show that a violation is detected.
- A `fetch` from the page for a path under `/manage/` that is not a built file gets `index.html` with the same headers.
- `/manage` and `/manage/index.html` are `307` redirects to `/manage/` with the same headers.
- The hashed files under `/manage/assets/`, found in `index.html`, carry only `Cache-Control: public, max-age=31536000, immutable`.
- `/` returns the same 404 as a path that does not exist (status, headers and body).
- Navigations to `/api/v1/...`, `/artifact/...` and `/raw/...` are answered by the Worker, without the SPA's `index.html` or the `/manage/` headers.

The expected header values are written in the tests from this document, not read from `_headers`, so a wrong change to `_headers` fails the tests.

The API (`e2e/api.spec.ts`), with the expected values written from [api.md](api.md):

- An artifact is created, a version is started, two files are uploaded and the version is registered; the artifact is then read and found in the list of artifacts.
- A passkey session changes the visibility, deletes a version and deletes the artifact. A session started with OIDC gets `403 passkey_required` for the same requests, and the artifact stays as it was.
- A request without a session gets `401 unauthenticated`.
- A form-type request (`Content-Type: text/plain`) with `Sec-Fetch-Site: cross-site` and an `Origin` of another site gets `403 cross_origin_request`.
- Every error response has the body in [Errors](api.md#errors).
- No response has an `Access-Control-Allow-*` header. Besides every response of the tests above, this is checked on a CORS preflight from another origin, without and with a session cookie, and on a JSON request from another site. A preflight without a session gets `401 unauthenticated`, and the JSON request succeeds, because JSON requests are protected by the preflight rather than by the origin check.

How the tests run:

- **Local state**: each run removes `.wrangler/e2e-state`, applies the migrations to it with `wrangler d1 migrations apply DB --local --persist-to .wrangler/e2e-state`, and starts `wrangler dev --persist-to .wrangler/e2e-state`. Every run starts with the migrated schema, no rows and an empty R2. The state is kept after the run so it can be inspected. The `.wrangler/state` used by `npm run dev` is neither read nor written.
- **Sessions**: there is no sign-in yet, so the Playwright global setup (`e2e/global-setup.ts`) writes one passkey session row and one OIDC session row into the local D1 with a single `wrangler d1 execute DB --local --persist-to .wrangler/e2e-state`, and passes their IDs to the tests in environment variables. The Worker has no endpoint or switch for tests. The rows are written once, before any test, because two writes from separate processes at the same time can fail on the SQLite lock.
- **Requests**: `__Host-session` has `Secure`, so the browser does not keep it on `http://127.0.0.1`. The API tests use Playwright's API request context instead of the browser and set the `Cookie` header themselves, with `Sec-Fetch-Site: same-origin` as the admin UI's browser sends it.
- **Parallel runs**: the test files share the local D1 and R2, so each test creates its own artifacts and looks only at them.

### Check of the build output

`npm run check:build` (`scripts/check-build.ts`) fails when the build output would break the Content-Security-Policy:

- `dist/index.html` has an inline script (a `<script>` without `src`, or with content), a `<style>` element, a `style` attribute or an event handler attribute (`on...`). `script-src 'self'` and `style-src 'self'` refuse all of them.
- A file under `dist/assets/` has a `data:` URI with a media type (`data:<type>/<subtype>` followed by `;` or `,`). `data:` without a media type is not reported, so code that only mentions the scheme does not fail the check.

### CI

The `check` job runs the Worker tests and the check of the build output; the `browser` job runs the admin UI tests and the end-to-end tests in the Playwright image ([Deployment pipeline](deployment.md#deployment-pipeline)).
