# Artifact Registry — Requirements

## Overview

A personal registry for publishing and sharing static web artifacts (HTML pages and small static bundles), similar in spirit to Claude artifacts.

- **Owner / publisher**: exactly one person (the administrator).
- **Viewers**: any number of people. Public artifacts are viewable without signing in.
- **Artifacts are static**: no server-side code. Artifacts run entirely in the viewer's browser and do not communicate with anything outside their own bundle.

## Architecture (vendor-neutral)

The registry runs on Cloudflare; see [platform.md](platform.md) for the decision and how the components map to its services. The design assumes three abstract components:

| Component | Role |
|---|---|
| Serverless runtime | Serves the viewer pages, the artifact content, the admin UI and the API. No always-on server. |
| Metadata database | Artifacts, versions, visibility, timestamps, credentials. |
| Object storage | Artifact files, one immutable directory per version. |

Git is not used.

### Platform requirements

These requirements apply to any vendor, including when moving to another one. How the current vendor meets them is in [platform.md](platform.md#how-the-platform-requirements-are-met).

- Serve the viewer pages, artifact content, admin UI and API from a single domain.
- Set arbitrary response headers (CSP, CORS) per path.
- Cache at the edge and purge the cache on demand.
- Point-in-time recovery for the database.

## Artifacts

### Format

- An artifact is a **bundle**: an `index.html` plus any number of supporting files (CSS, JS, JSON, images, fonts, text).
- A single HTML file is stored as a bundle containing only `index.html`.
- The first version of the admin UI supports registering single HTML files only (paste or upload). Multi-file bundles are supported by the storage format and the API from the start.

### Storage layout

```
<artifact-id>/<version>/index.html
<artifact-id>/<version>/assets/...
```

- An existing version's files are never overwritten.
- No deduplication of identical files across versions (may be added later via a per-version file manifest).

### File paths

A file path is relative to the version directory, for example `index.html` or `assets/app.js`.

- It is a sequence of segments separated by `/`. No segment is empty (no leading or trailing `/`, no `//`), and no segment is `.` or `..`.
- It contains no backslash (`\`) and no control characters (U+0000 to U+001F and U+007F), and it is valid Unicode (no unpaired surrogates in UTF-16).
- Its UTF-8 encoding is short enough for an object storage key to hold it together with the artifact ID and the version number. The current limit is in [storage.md](storage.md#keys).
- Paths are case-sensitive and are not Unicode-normalised.
- A file whose path breaks these rules is rejected at registration, and a request for such a path is treated as a request for a file that does not exist.

### Artifact IDs

- Random and unguessable, because a public artifact is reachable by anyone who knows its URL.
- An ID is 20 characters from the 32-character alphabet `0123456789abcdefghjkmnpqrstvwxyz` (digits and lowercase letters without `i`, `l`, `o` and `u`), for example `xfhyrmwfppn8yh83svpg`. Each character carries 5 bits, so an ID has 100 bits of entropy.
- Each character is chosen independently and uniformly with a cryptographically secure random number generator. An ID contains nothing derived from the artifact or from the time it was created.
- A newly generated ID that is already in use is discarded and generated again.
- IDs are lowercase only. A request whose ID is not 20 characters from this alphabet is treated as a request for an artifact that does not exist.

Why this format:

- **Unguessable**: with 10,000 public artifacts and an attacker sending one million requests per second for 100 years, the chance of finding any artifact is about 2.5 × 10⁻¹¹.
- **Short**: 20 characters keep `/artifact/<id>` short enough to share in chat and documents.
- **Lowercase only**: no two IDs differ only in case, so the export zip (laid out as `<id>/<version>/...`) can be extracted on case-insensitive file systems. IDs are meant to be copied, not typed, so variants with upper case or confusable characters are not accepted.

### Limits

| Item | Limit |
|---|---|
| Size per file | 10 MB (10,000,000 bytes) |
| Size per version (whole bundle) | 25 MB (25,000,000 bytes) |
| Files per version | 200 |
| Title | 200 characters |
| Description | 2,000 characters |
| Version note | 1,000 characters |
| Artifacts / versions | Unlimited (monitor total storage) |
| File types | Allowlist of HTML, CSS, JS, JSON, images (PNG, JPEG, GIF, WebP, SVG), fonts (WOFF2, WOFF, TTF, OTF) and plain text; see [File types](#file-types). Content-Type is set by the registry. Unknown types are rejected at registration. |

### File types

The type of a file is determined by the extension of its path: the part of the last segment after its last `.`, compared without regard to case (`Logo.PNG` is a PNG image). A file whose path has no extension or an extension not in this table is rejected at registration.

| Extensions | Content-Type |
|---|---|
| `html`, `htm` | `text/html; charset=utf-8` |
| `css` | `text/css; charset=utf-8` |
| `js`, `mjs` | `text/javascript; charset=utf-8` |
| `json` | `application/json` |
| `txt` | `text/plain; charset=utf-8` |
| `png` | `image/png` |
| `jpg`, `jpeg` | `image/jpeg` |
| `gif` | `image/gif` |
| `webp` | `image/webp` |
| `svg` | `image/svg+xml` |
| `woff2` | `font/woff2` |
| `woff` | `font/woff` |
| `ttf` | `font/ttf` |
| `otf` | `font/otf` |

- HTML, CSS, JS and plain text are served as UTF-8, so the text files of a bundle are written in UTF-8.
- The Content-Type a file is served with is determined from its path when it is served, not from metadata stored with the file.

### Metadata

| Field | Scope | Notes |
|---|---|---|
| Title | Artifact | Required. An artifact created without a title is titled `Untitled`; while it is still `Untitled`, registering its first version replaces it with the HTML `<title>` of `index.html` when there is one. |
| Description | Artifact | Optional. |
| Version note | Version | Optional. What changed. |
| Created / updated at | Artifact and version | Recorded automatically. |

Not included: thumbnails, tags, categories.

## Versioning

- Versions are numbered sequentially per artifact (1, 2, 3, …) by the registry.
- A version is immutable once registered.
- A new version becomes the latest version immediately (no drafts). Review happens before registration, in the admin UI preview.
- Deleting a version leaves a gap in the numbering; numbers are never reused.
- A version that is started but not registered within 24 hours is abandoned. Its number is not reused and leaves a gap.

## URLs and serving

| Path | Purpose |
|---|---|
| `/artifact/<id>` | Viewer page ("shell"). Shows the latest version. This is the only URL that is shared. |
| `/raw/<id>/<version>/...` | Artifact content. Loaded by the shell in an iframe. Not shared directly. |
| `/manage/` | Admin UI ([admin-ui.md](admin-ui.md)) |

- The root path `/` returns the same 404 as any path that does not exist.
- Viewers can switch to past versions from a selector in the shell page. The URL does not change.
- There is no gallery or listing of artifacts.

### Viewer page (shell)

Shows:

- Title
- Version selector (version number, date, version note)
- The artifact (iframe)

Does not show: author name, view counts, a link to the admin UI.

### Link previews (OGP)

- **Public**: title and description.
- **Private**: a generic title only, so nothing about the artifact leaks to link-preview crawlers.

## Artifact sandbox and security

The admin session and the registry API live on the same domain as the artifact content, so the content must be isolated.

### Isolation

- `/raw/` responses carry `Content-Security-Policy: sandbox ...` **without** `allow-same-origin`. Artifacts therefore run in an opaque origin even when the raw URL is opened directly, and cannot read the registry's cookies or storage.
- The shell also embeds the content with `<iframe sandbox>` using the same permissions.
- `/raw/` responses send `Access-Control-Allow-Origin: *`, so module scripts and in-bundle fetches work from the opaque origin.
- The admin session cookie and the checks that keep artifacts from using it are specified in [Sessions](#sessions).
- Requests made by an artifact (from `/raw/` content or the shell's sandboxed iframe) are never authenticated by the administrator's session: an artifact can neither read the session cookie nor use it to call the API or to change anything.

### Permitted and forbidden behavior

| Behavior | Policy |
|---|---|
| JavaScript execution | Allowed |
| Reading files in its own bundle (e.g. `fetch("./data.json")`) | Allowed (`connect-src` limited to `/raw/<id>/<version>/`) |
| Network requests to anything outside its own bundle (`fetch`, XHR, WebSocket, EventSource, `sendBeacon`) | **Forbidden** |
| Loading external scripts, styles, fonts, images, media (including CDNs) | **Forbidden**; everything must be in the bundle |
| Form submission | Allowed (so `submit` events handled in JS keep working; forms cannot reach external hosts anyway) |
| Opening new tabs / windows | Allowed |
| Modal dialogs (`alert`, `confirm`) | Allowed |
| Downloads | Allowed |
| Navigating the top-level page | **Forbidden** |
| Same-origin access | **Forbidden** |
| Browser storage (localStorage, sessionStorage, IndexedDB, cookies) | Unavailable (consequence of the opaque origin) |
| Camera, microphone, geolocation | **Forbidden** |
| Being embedded in other sites | **Forbidden** (`frame-ancestors 'self'` on both the shell and `/raw/`) |

### Registration-time checks

- The admin UI preview renders with exactly the same CSP and sandbox as production. It is the only check of how an artifact behaves before registration.

## Visibility

- Visibility is set **per artifact** (not per version).
- New artifacts are **private** by default.
- **Private**: only the administrator can view it.
- **Public**: anyone with the URL can view it, including all past versions.
- Switching from public to private makes the artifact unavailable immediately and purges cached content. Copies already held by viewers cannot be revoked.

## Deletion

| Target | Behavior |
|---|---|
| Artifact | Permanent and immediate. Its metadata, every version and every file are deleted, even if it is public. Cache is purged. |
| Version | Permanent and immediate (intended for removing leaked secrets). Cache is purged. The number is not reused. Deleting the latest version makes the previous one the latest. Deleting the last remaining version is not allowed; delete the artifact instead. |

- A deleted artifact or version is unavailable from the moment its deletion starts, even if the deletion fails part way.
- If a deletion fails part way, sending the same deletion again removes what remains.
- A deleted artifact or version cannot be restored. Restoring the database to an earlier time brings back its record but not its files ([Backup and export](#backup-and-export)).

## Authentication

- One administrator.
- **Daily sign-in**: passkeys (WebAuthn). Multiple passkeys can be registered (e.g. laptop and phone).
- **Bootstrap and recovery**: OIDC sign-in with an external identity provider. Used to register the first passkey and to register a new one after losing a device. The identity provider is chosen in [platform.md](platform.md#oidc-identity-provider).
- The administrator is identified by the OIDC `iss` + `sub` pair, not by email address.
- The identity provider account should have its own multi-factor authentication, since the recovery path is an entry point.
- The same session is used to view private artifacts.

### Sessions

The admin UI, its calls to the API and the viewing of private artifacts share one session.

- **Starting a session**: each successful sign-in, with OIDC or a passkey, starts a new session with a new ID. The session records which method was used, because making artifacts public and deleting them need a session started with a passkey ([Publishing paths](#publishing-paths), the Passkey only class in [api.md](api.md#callers)).
- **Replacing a session**: if the sign-in request carries a session cookie, that session ends. The OIDC callback is a cross-site navigation from the identity provider and does not carry the cookie, so after an OIDC sign-in the browser's previous session stays valid on the server until it expires. The browser's cookie is still replaced by the new session's, so that browser no longer sends the old ID. Signing out of every session ends it for certain.
- **Timeouts**: a session ends 24 hours after sign-in and is never extended. It also ends after one hour without use. These are the limits NIST SP 800-63B-4 gives for AAL2 (Sec. 2.2.3 and 5.2). Use is recorded at most once every five minutes, so the idle timeout can end a session up to five minutes early but never late.
- **Signing out**: the administrator can end the current session or every session. Both work from a session started with OIDC or a passkey. Signing out of every session is for a lost device: sign in with OIDC (the recovery path), then end every session, which also ends the sessions of the lost device.
- **Session IDs**: 256 bits from a cryptographically secure random number generator. Only the SHA-256 hash of the ID is stored, so a copy of the database (a restore point, an export, a log) cannot be used to sign in. A 256-bit random ID cannot be found from its hash, so no secret key is needed.
- **Cookie**: the session ID is sent in a cookie named `__Host-session` with these attributes:
  - `HttpOnly`, so no script, including one in an artifact, can read it.
  - `Secure`, `Path=/` and no `Domain` (required by the `__Host-` prefix), so it is sent only to the registry's host over HTTPS and no other host, including other Workers on the same site, can set it.
  - `SameSite=Strict`, so it is not sent with requests from other sites.
  - No `Max-Age` or `Expires`, so the browser does not keep it across restarts (NIST SP 800-63B-4 Sec. 5.1). The timeouts above are enforced by the server, not by the cookie.
- **Origin of state-changing requests**: a request authenticated by the session with a method other than GET, HEAD and OPTIONS must come from the registry's own origin. The check uses an existing, maintained implementation rather than code written for the registry. A request that a page on another origin can send without a CORS preflight (a form-encoded, multipart or plain-text body, a hyperlink auditing ping, or no body type) passes when `Sec-Fetch-Site` is `same-origin` or `Origin` equals the registry's origin, and is refused otherwise, including when it has neither header. Any other request, such as one with a JSON body, needs a CORS preflight when sent from another origin, and the API never allows cross-origin requests (it sends no `Access-Control-Allow-*` headers), so the browser does not send it. GET, HEAD and OPTIONS do not change state, and the answer to an OPTIONS request, such as a CORS preflight, allows no cross-origin request. `SameSite=Strict` alone is not enough, because other sites can share the registry's site ([platform.md](platform.md#the-workersdev-subdomain)). A request that fails this check does not end the session, so another page cannot sign the administrator out.
- **Artifacts cannot use the session**: artifact content runs in an opaque origin ([Isolation](#isolation)). It cannot read the cookie (`HttpOnly`, and an opaque origin has no cookies). Requests from an opaque origin are cross-site ([HTML Standard, same site](https://html.spec.whatwg.org/multipage/browsers.html#same-site)), so the `SameSite=Strict` cookie is not sent with them, and they do not pass the origin check or the CORS preflight. `/raw/` does not allow credentialed CORS (`Access-Control-Allow-Origin: *` only), so an artifact cannot read the response to a request sent with credentials.

## Publishing paths

| Path | Status |
|---|---|
| Admin UI ([admin-ui.md](admin-ui.md)) | First implementation |
| HTTP API with API tokens (CLI, CI) | In the design; implemented later. The admin UI is built as a client of this API. |
| MCP server (Claude and other agents) | Later, as a thin wrapper over the API |

The HTTP API, including which operations each kind of caller may use, is specified in [api.md](api.md).

API tokens:

- Scoped permissions (e.g. create and update, but not delete or make public).
- Mandatory expiry.
- Revocable at any time.

Operations allowed **only from the admin UI** (signed in with a passkey):

- Making an artifact public
- Deleting artifacts and versions

## Backup and export

- **Backup**: rely on the storage and database services' own features (snapshots, replication, point-in-time recovery). Object storage is never overwritten, so data is only lost through explicit deletion. For the object storage (R2), this is ensured by never overwriting objects rather than by service features. Restoring the database alone does not restore R2, so the restore procedure must reconcile the two; see [platform.md](platform.md#point-in-time-recovery-and-object-storage). Restoring the database to an earlier time is a recovery step taken knowing its risks, not a routine operation: what was registered or deleted after that time can be lost from the database or come back without its files, and version numbers used after that time by an artifact deleted since can be used again. Writes to the registry are stopped before the restore, and the database and object storage are reconciled before writes are accepted again.
- **Export**: per-artifact download from the admin UI as a zip containing all versions and the metadata as JSON. The zip layout matches the storage layout (`<id>/<version>/...`) so it can serve as a migration path. The zip is built in the browser from the API ([Export](api.md#export)).
- Bulk export of all artifacts is deferred (it can exceed serverless execution limits; implement as an asynchronous job if needed).

## Deferred decisions

| Topic | Notes |
|---|---|
| Browser storage for artifacts | If needed, move content serving to a separate origin (e.g. a subdomain). Shared URLs stay valid because only `/artifact/<id>` is shared. On `*.workers.dev`, a different Worker name gives a separate origin, but it is same-site with the registry ([platform.md](platform.md#the-workersdev-subdomain)); consider the separation after moving to a custom domain. |
| Version-pinned URLs (`/artifact/<id>/v/<n>`) | Can be added without breaking existing URLs. |
| External network access and CDNs | If needed, relax via an allowlist. Loosening does not break existing artifacts. |
| Whether API tokens may add versions to public artifacts | Decide when the API is implemented. |
| Custom domain | Content is served from `*.workers.dev` for now ([platform.md](platform.md#decision)). Acquire a custom domain before persistent sharing with other people begins. Moving to it breaks the `/artifact/<id>` URLs shared until then, and passkeys must be registered again through the OIDC recovery path. |
| Not yet discussed | Logging and monitoring, in-browser HTML editing in the admin UI. |
