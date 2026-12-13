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
| Testing | Screens and components: Vitest browser mode (Playwright, Chromium). End to end: Playwright against the built SPA on `wrangler dev`. |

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
  src/              SPA source (TypeScript and React)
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
