# Artifact Registry — API

This document specifies the registry's HTTP API: the endpoints, their requests and responses, the errors, and which callers may use each endpoint. The admin UI reads and writes everything through this API, and API tokens and the MCP server ([Publishing paths](overview.md#publishing-paths)) use the same endpoints. The requirements it implements are in [overview.md](overview.md).

## Conventions

### Base path

Every endpoint is under `/api/v1/` on the registry's host. Paths in this document are relative to it: `/artifacts` means `/api/v1/artifacts`.

A path that matches no endpoint is answered with `404 not_found`. A path that matches an endpoint with another method is answered with `405 method_not_allowed` and an `Allow` header that lists the methods implemented for the path; `HEAD` is listed with `GET`. Whether a method is allowed is decided by the path's form alone, before the artifact ID or version number is checked. A path with a trailing `/` matches no endpoint.

### Callers

There are two kinds of caller:

| Caller | Authenticated by | Status |
|---|---|---|
| Admin UI session | The session cookie set when the administrator signs in ([Sessions](overview.md#sessions)) | Accepted |
| API token | `Authorization: Bearer <token>` | Not accepted yet. Tokens will carry scoped permissions, a mandatory expiry and can be revoked ([Publishing paths](overview.md#publishing-paths)). |

A request that has an `Authorization` header is treated as a token request, and its cookies are ignored. Until API tokens are accepted, every token request is answered with `401 unauthenticated`.

Each endpoint belongs to one of four access classes. The class says which callers can ever be allowed to use the endpoint; it does not change when API tokens are added.

| Class | Admin UI session | API token |
|---|---|---|
| Read | Allowed | Allowed when the token has a permission that covers reading |
| Write | Allowed | Allowed when the token has a permission that covers creating and updating |
| Session only | Allowed | Never allowed, whatever the token's permissions. Answered with `403 session_required`. |
| Passkey only | Allowed only when the session was started by signing in with a passkey. A session started with OIDC is answered with `403 passkey_required`. | Never allowed, whatever the token's permissions. Answered with `403 session_required`. |

In the Read, Write and Session only classes, "Allowed" covers sessions started with OIDC as well as with a passkey. After an OIDC sign-in (the first one, and recovery after losing a device) the administrator must be able to register a passkey and to sign out, so only the operations below need a passkey session.

Passkey only covers these operations:

- Changing visibility, in either direction. Making an artifact public is allowed only from the admin UI signed in with a passkey ([Publishing paths](overview.md#publishing-paths)), and switching visibility is one operation of the admin UI. The class is decided by the method and path alone, so making an artifact private needs a passkey session as well.
- Moving an artifact to the trash and deleting a version, which [Publishing paths](overview.md#publishing-paths) allows only from the admin UI signed in with a passkey.
- Restoring an artifact from the trash, which makes a public artifact viewable again, as making it public does.

Session only covers these operations:

- Issuing preview URLs, because the preview is shown only in the admin UI.
- Signing out, and signing out of every session.

Whether an API token may add a version to a public artifact is listed in [Deferred decisions](overview.md#deferred-decisions). Adding a version is in the Write class; when tokens are accepted, the rule for public artifacts is applied on top of it.

### Authentication and request checks

The checks are made in this order, and the first that fails decides the response:

1. **Authentication**: a request without a valid session (no cookie, an expired or signed-out session) or with an `Authorization` header is answered with `401 unauthenticated`. A request that carries a session cookie that is not valid is also answered with a `Set-Cookie` that deletes the cookie.
2. **Origin of session requests**: a session request with a method other than GET and HEAD goes through Hono's `csrf` middleware with its default options ([CSRF Protection](https://hono.dev/docs/middleware/builtin/csrf)). When its `Content-Type` is `application/x-www-form-urlencoded`, `multipart/form-data` or `text/plain`, or is absent, it must have `Sec-Fetch-Site: same-origin` or an `Origin` equal to the registry's origin; otherwise it is answered with `403 cross_origin_request`. Other content types, such as `application/json`, are not checked here: a page on another origin can send them only after a CORS preflight, and the API answers no request with `Access-Control-Allow-*` headers ([Origin of state-changing requests](overview.md#sessions)). Token requests carry no cookies and are not checked.
3. **Access class**: a token request to a Session only or Passkey only endpoint is answered with `403 session_required`. A session request to a Passkey only endpoint whose session was started with OIDC is answered with `403 passkey_required`.
4. **The request itself**: path parameters, headers and body, then the state of the artifact and version.

Authentication comes before any artifact ID or version number is looked up, so the response to a caller that is not signed in does not depend on whether an ID exists.

The API sends no CORS headers, so pages on other origins cannot read its responses. Clients other than the admin UI are not browsers.

### Formats

- Request and response bodies are JSON (`application/json`, UTF-8), except for file uploads and file downloads, which are the file's bytes.
- A request with a JSON body must have `Content-Type: application/json`, with or without parameters such as `charset=utf-8`; otherwise it is answered with `415 unsupported_media_type`. A body that is not valid JSON, or that is not a JSON object, is answered with `400 invalid_request`. When a member appears more than once in a body, its last value is used.
- Members not defined for a request are rejected with `400 invalid_request`, so a misspelled member is not ignored. A member with the wrong type, or a required member that is missing, is answered with `400 invalid_request` as well.
- Query parameters not defined for an endpoint, or given more than once, are answered with `400 invalid_request`. Query parameters are percent-decoded as UTF-8, with `+` read as a space; a value that is not valid UTF-8 after decoding is answered with `400 invalid_request`.
- An endpoint documented with "No body" does not read the body or its `Content-Type`.
- Member names are in camelCase.
- Every response has `Cache-Control: no-store`.

### Values

| Value | Format |
|---|---|
| Artifact ID | A string of 20 characters ([Artifact IDs](overview.md#artifact-ids)). A path whose artifact ID does not have this format is answered with `404 not_found`, as for an artifact that does not exist. |
| Version number | A JSON number that is a positive integer. In a path, its decimal form without leading zeros; any other form (`01`, `1.0`, `+1`) is answered with `404 not_found`. |
| File path | A string that follows [File paths](overview.md#file-paths). In a URL, see [File paths in URLs](#file-paths-in-urls). |
| Time | A string in RFC 3339 format, in UTC with milliseconds, for example `2026-12-07T09:15:30.123Z`. |
| Size | A JSON number of bytes. |

#### File paths in URLs

Endpoints that address one file take its path in the query parameter `path`: `.../file?path=assets%2Fapp.js`. The path is not put in the URL path, because URL parsers remove `.` and `..` segments (also when they are written as `%2e`) before a request is sent, which would store a file under another path or send the request to another endpoint.

- The client encodes the whole file path as one value, as `encodeURIComponent` or `URLSearchParams` does, so `/` is sent as `%2F`.
- The registry percent-decodes the value as UTF-8, with `+` read as a space, and applies the [file path](overview.md#file-paths) rules to the result. It does not normalise the path.
- A request without `path`, with `path` more than once, or whose value is not valid UTF-8 after decoding is answered with `400 invalid_request`. A path that breaks the rules is answered with `422 invalid_path` on upload and with `404 not_found` on download.

### Text fields

| Field | Length | Other rules |
|---|---|---|
| Title | 1 character to the limit | Leading and trailing whitespace is removed before the length is checked. No control characters. |
| Description | 1 character to the limit | Line feeds and tabs are allowed; no other control characters. An empty string after removing leading and trailing whitespace is stored as no description (`null`). |
| Version note | 1 character to the limit | Same as the description. |

The limit for each field is in [Limits](overview.md#limits). A character is a Unicode code point. Control characters are U+0000 to U+001F and U+007F to U+009F. A field that breaks these rules is answered with `422 invalid_field`.

- The value stored for each of the three fields is the value with leading and trailing whitespace removed.
- The whitespace removed is what ECMAScript's `String.prototype.trim()` removes: WhiteSpace (tab, U+000B, U+000C, U+0020, U+00A0, U+FEFF and the characters of general category Zs) and LineTerminator (line feed, carriage return, U+2028, U+2029). U+0085 is not among them; it is a control character and is answered with `422 invalid_field`.
- A field that is not valid Unicode (an unpaired surrogate) is answered with `422 invalid_field`.
- A value of the wrong type, such as a number, or `null` for the title, is answered with `400 invalid_request`.

### Errors

Every error response from the registry has this body:

```json
{
  "error": {
    "code": "artifact_trashed",
    "message": "The artifact is in the trash."
  }
}
```

- `code` is one of the codes below and is what clients act on. `message` is English text for people and may change.
- For `invalid_request` and `invalid_field`, `error.field` names the member of the request that is wrong, when there is one (for example `"title"`).

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_request` | The body is not a JSON object, a member is missing, has the wrong type or is not defined, a query parameter is invalid, or the `Content-Length` of a file upload is not a number of bytes or does not match the body. |
| 401 | `unauthenticated` | No valid session, or an API token (not accepted yet). |
| 403 | `cross_origin_request` | A state-changing session request that does not come from the registry's own origin. |
| 403 | `session_required` | The endpoint is Session only or Passkey only and the request uses an API token. |
| 403 | `passkey_required` | The endpoint is Passkey only and the session was started with OIDC. |
| 404 | `not_found` | The artifact, version, pending version or file does not exist, or the path matches no endpoint. |
| 405 | `method_not_allowed` | The path exists but not with this method. The `Allow` header lists the methods it accepts. |
| 409 | `artifact_trashed` | The operation needs an artifact that is not in the trash. |
| 409 | `artifact_not_trashed` | Restore was requested for an artifact that is not in the trash. |
| 409 | `no_versions` | The artifact has no registered version, and the operation needs one. |
| 409 | `last_version` | The version is the artifact's only version not already being deleted, and cannot be deleted. |
| 409 | `file_exists` | The path is already reserved or stored in the pending version with another size. |
| 409 | `upload_in_progress` | Registration was requested while a path of the pending version is reserved but not stored, or a path was reserved while registration was in progress. |
| 409 | `newer_version_exists` | A version with a higher number is registered. |
| 411 | `length_required` | A file upload without `Content-Length`. |
| 413 | `file_too_large` | A file is larger than the limit per file. |
| 413 | `version_too_large` | The file would make the files of the version together larger than the limit per version. |
| 415 | `unsupported_media_type` | A JSON body without `Content-Type: application/json`. |
| 422 | `invalid_field` | A text field breaks the rules in [Text fields](#text-fields). |
| 422 | `invalid_path` | A file path breaks the [file path](overview.md#file-paths) rules. |
| 422 | `unsupported_file_type` | A file's extension is not in [File types](overview.md#file-types). |
| 422 | `too_many_files` | The file would give the version more files than the limit. |
| 422 | `missing_index_html` | A version has no `index.html` at the top of the bundle. |
| 500 | `internal_error` | The registry failed. The request can be sent again. |

The limits are in [Limits](overview.md#limits).

A request can also fail before the registry answers, for example when the runtime stops a request that runs out of time. Such responses do not have this body, so clients treat any error response without it as `internal_error`.

### Pagination

List endpoints return at most `limit` items (default 50, at most 100) and a `nextCursor`. `limit` is a decimal integer without leading zeros; any other value is answered with `400 invalid_request`. When `nextCursor` is not `null`, passing it as `cursor` returns the next page. A cursor is an opaque string, valid only with the `trashed` value of the request that returned it. A cursor that is not in the form the registry issues, or that was returned for the other `trashed` value, is answered with `400 invalid_request`.

Items with the same time in the sort order are ordered by ID, highest first, so the order has no ties. An item that does not change while the pages are being read appears on exactly one page. An item that changes while the pages are being read can appear on two pages or on none.

## Resources

### Artifact

```json
{
  "id": "xfhyrmwfppn8yh83svpg",
  "title": "Quarterly report",
  "description": null,
  "visibility": "private",
  "latestVersion": 3,
  "createdAt": "2026-12-01T10:00:00.000Z",
  "updatedAt": "2026-12-07T09:15:30.123Z",
  "trashedAt": null
}
```

| Member | Type | Meaning |
|---|---|---|
| `id` | string | The artifact ID. |
| `title` | string | The title. Never empty. `Untitled` for an artifact created without a title, until its first version is registered or a title is set. |
| `description` | string or null | The description. |
| `visibility` | `"private"` or `"public"` | [Visibility](overview.md#visibility). |
| `latestVersion` | number or null | The highest registered version number. `null` when no version has been registered. |
| `createdAt` | time | When the artifact was created. |
| `updatedAt` | time | When the title, description or visibility last changed, or a version was registered or deleted. An update that sets the values the artifact already has does not change it. |
| `trashedAt` | time or null | When the artifact was moved to the trash. `null` when it is not in the trash. |

### Version

```json
{
  "number": 3,
  "note": "Fix the totals table",
  "createdAt": "2026-12-07T09:15:30.123Z",
  "updatedAt": "2026-12-07T09:15:30.123Z"
}
```

| Member | Type | Meaning |
|---|---|---|
| `number` | number | The version number ([Versioning](overview.md#versioning)). |
| `note` | string or null | The version note. |
| `createdAt` | time | When the version was registered. |
| `updatedAt` | time | When the note last changed; equal to `createdAt` until then. |

### File entry

```json
{ "path": "assets/app.js", "size": 18342 }
```

## Endpoints

| Method and path | Purpose | Class |
|---|---|---|
| `POST /artifacts` | [Create an artifact](#create-an-artifact) | Write |
| `GET /artifacts` | [List artifacts](#list-artifacts) | Read |
| `GET /artifacts/<id>` | [Get an artifact](#get-an-artifact) | Read |
| `PATCH /artifacts/<id>` | [Update an artifact's metadata](#update-an-artifacts-metadata) | Write |
| `PUT /artifacts/<id>/visibility` | [Change visibility](#change-visibility) | Passkey only |
| `DELETE /artifacts/<id>` | [Move an artifact to the trash](#move-an-artifact-to-the-trash) | Passkey only |
| `POST /artifacts/<id>/restore` | [Restore an artifact from the trash](#restore-an-artifact-from-the-trash) | Passkey only |
| `POST /artifacts/<id>/pending-versions` | [Start a version](#start-a-version) | Write |
| `PUT /artifacts/<id>/pending-versions/<n>/file?path=<path>` | [Upload a file](#upload-a-file) | Write |
| `GET /artifacts/<id>/pending-versions/<n>/files` | [List uploaded files](#list-uploaded-files) | Write |
| `POST /artifacts/<id>/pending-versions/<n>/preview` | [Issue a preview URL](#issue-a-preview-url) | Session only |
| `POST /artifacts/<id>/versions` | [Register a version](#register-a-version) | Write |
| `PATCH /artifacts/<id>/versions/<n>` | [Update a version note](#update-a-version-note) | Write |
| `DELETE /artifacts/<id>/versions/<n>` | [Delete a version](#delete-a-version) | Passkey only |
| `GET /artifacts/<id>/versions/<n>/files` | [List a version's files](#list-a-versions-files) | Read |
| `GET /artifacts/<id>/versions/<n>/file?path=<path>` | [Download a file](#download-a-file) | Read |
| `GET /artifacts/<id>/export` | [Export an artifact](#export-an-artifact) | Read |
| `DELETE /session` | [Sign out](#sign-out) | Session only |
| `DELETE /sessions` | [Sign out of every session](#sign-out-of-every-session) | Session only |

An artifact in the trash can be read and exported. Of the endpoints that change it, only these accept it: [Restore an artifact from the trash](#restore-an-artifact-from-the-trash), [Change visibility](#change-visibility) to `"private"`, and [Delete a version](#delete-a-version). Every other endpoint that changes an artifact in the trash or its versions is answered with `409 artifact_trashed`.

### Artifacts

#### Create an artifact

`POST /artifacts`

```json
{ "title": "Quarterly report", "description": "Figures for Q3" }
```

- `title` (optional): see [Text fields](#text-fields). When it is omitted, the title is `Untitled`, and registering the first version replaces it with the `<title>` of its `index.html` when there is one ([Register a version](#register-a-version)).
- `description` (optional): string or `null`. A description of only whitespace is stored as `null`.

Creates a private artifact with a new ID and no versions. Versions are added with [Start a version](#start-a-version) and [Register a version](#register-a-version).

Response: `201 Created` with the [Artifact](#artifact) and a `Location` header with its path, `/api/v1/artifacts/<id>`.

Errors: `400 invalid_request`, `422 invalid_field`.

#### List artifacts

`GET /artifacts?trashed=false&limit=50&cursor=...`

- `trashed` (optional): `false` (default) lists the artifacts that are not in the trash, newest `updatedAt` first. `true` lists the artifacts in the trash, newest `trashedAt` first.
- `limit`, `cursor`: see [Pagination](#pagination).

Response: `200 OK`:

```json
{ "artifacts": [ { "id": "...", "title": "...", "...": "..." } ], "nextCursor": null }
```

Each item is an [Artifact](#artifact). Artifacts without registered versions are listed as well, with `latestVersion: null`.

Errors: `400 invalid_request`.

#### Get an artifact

`GET /artifacts/<id>`

Response: `200 OK` with the [Artifact](#artifact) and a `versions` member: every registered [Version](#version), highest number first.

```json
{ "id": "...", "title": "...", "latestVersion": 3, "...": "...", "versions": [ { "number": 3, "...": "..." }, { "number": 1, "...": "..." } ] }
```

Artifacts in the trash are returned as well, with `trashedAt` set.

Errors: `404 not_found`.

#### Update an artifact's metadata

`PATCH /artifacts/<id>`

```json
{ "title": "Quarterly report (final)", "description": null }
```

- `title` (optional): a new title. It cannot be `null`.
- `description` (optional): a new description, or `null` to remove it.

At least one member is required. Members that are omitted are not changed. An update that changes no value succeeds and leaves `updatedAt` as it was.

Response: `200 OK` with the updated [Artifact](#artifact).

Errors: `400 invalid_request`, `404 not_found`, `409 artifact_trashed`, `422 invalid_field`.

#### Change visibility

`PUT /artifacts/<id>/visibility`

```json
{ "visibility": "public" }
```

- `visibility` (required): `"public"` or `"private"`. Any other value is answered with `400 invalid_request`.

When the value is `"public"`, the artifact must have at least one registered version (`409 no_versions` otherwise) and must not be in the trash (`409 artifact_trashed`).

When the value is `"private"`, the artifact becomes unavailable to viewers when the response is sent, and the cached content of the artifact is purged ([Visibility](overview.md#visibility)). This is allowed for an artifact in the trash as well, so it can be made private before it is restored.

Setting the visibility the artifact already has, when the checks above pass, succeeds and changes nothing; `updatedAt` stays as it was.

Response: `200 OK` with the [Artifact](#artifact).

Errors: `400 invalid_request`, `403 session_required`, `403 passkey_required`, `404 not_found`, `409 artifact_trashed`, `409 no_versions`.

#### Move an artifact to the trash

`DELETE /artifacts/<id>`

Moves the artifact to the trash ([Deletion](overview.md#deletion)). It becomes unavailable to viewers when the response is sent, even if it is public, and its cached content is purged. Its visibility, metadata and versions are kept, and no versions can be added while it is in the trash. It is permanently deleted after 30 days in the trash.

Response: `200 OK` with the [Artifact](#artifact), with `trashedAt` set.

Errors: `403 session_required`, `403 passkey_required`, `404 not_found`, `409 artifact_trashed` (already in the trash).

#### Restore an artifact from the trash

`POST /artifacts/<id>/restore`

No body. Takes the artifact out of the trash with the visibility it had, so a public artifact becomes viewable again. An artifact can be restored while it is restorable ([Deletion](overview.md#deletion)); once it is no longer restorable, it is answered as an artifact that does not exist.

Response: `200 OK` with the [Artifact](#artifact), with `trashedAt: null`.

Errors: `403 session_required`, `403 passkey_required`, `404 not_found`, `409 artifact_not_trashed`.

### Adding a version

A version is added in three steps, for a single HTML file and for a bundle alike:

1. [Start a version](#start-a-version): the registry takes a version number that has never been used and returns it. The version is a **pending version** until it is registered.
2. [Upload a file](#upload-a-file) once for each file of the bundle. A single HTML file is a bundle with only `index.html` ([Format](overview.md#format)). The admin UI can then [preview](#issue-a-preview-url) the pending version.
3. [Register a version](#register-a-version): the registry checks the files and makes the version the latest version.

Each file is sent in its own request, as its raw bytes. Requests are therefore at most the size of one file (10 MB), and the registry never parses a multipart body.

A pending version:

- is not shown to viewers, is not in the artifact's `versions`, and does not change `latestVersion`;
- can be registered until its `expiresAt`, 24 hours after it was started. After that, every request for it is answered with `404 not_found`, and its number is never used by another version;
- cannot be discarded. A pending version that is never registered leaves a gap in the version numbers ([Versioning](overview.md#versioning)).

#### Start a version

`POST /artifacts/<id>/pending-versions`

No body.

The number has never been used for this artifact before, by a registered, deleted or abandoned version, and no file has ever been stored under it ([Writing a version](storage.md#writing-a-version)). When the registry finds that the next number has already been used, it skips it, so the number returned can be higher than the next one expected; the skipped numbers are gaps ([Versioning](overview.md#versioning)).

Response: `201 Created`:

```json
{ "number": 4, "expiresAt": "2026-12-08T09:15:30.123Z" }
```

Errors: `404 not_found`, `409 artifact_trashed`.

#### Upload a file

`PUT /artifacts/<id>/pending-versions/<n>/file?path=<path>`

The body is the file's bytes. `Content-Length` is required, and must be a decimal number of bytes; any other value is answered with `400 invalid_request`. The `Content-Type` of the request is ignored: the registry sets the type from the path ([File types](overview.md#file-types)). The path is given as in [File paths in URLs](#file-paths-in-urls).

The upload is checked before the file is stored:

| Check | Error |
|---|---|
| The path follows the [file path](overview.md#file-paths) rules | `422 invalid_path` |
| The extension is in [File types](overview.md#file-types) | `422 unsupported_file_type` |
| `Content-Length` is present | `411 length_required` |
| The file is within the limit per file | `413 file_too_large` |
| The version would stay within the limit on files per version | `422 too_many_files` |
| The files of the version and this one stay within the limit per version | `413 version_too_large` |
| The path has not been reserved or stored with another `Content-Length` | `409 file_exists` |

The first upload of a path that passes these checks **reserves** the path with its size. The limits on files and size per version apply only to that first upload: an upload of a path that is already reserved is not counted again toward them, so it is answered by the reservation, as below, or with `409 file_exists`. The limits count every reserved path, so uploads sent at the same time cannot together go over them. The file is **stored** when an upload of the path succeeds; it is then part of the pending version.

- Uploads are idempotent. If an upload fails or gets no response, the client sends the same upload again (the same path, `Content-Length` and bytes), as many times as needed:
  - if the path is reserved but not stored, the upload stores the file, also while an earlier attempt may still be running, and is answered with `201`;
  - if the file is already stored with the same size (an earlier attempt stored it and its response was lost), nothing is written and the upload is answered with `200` and the stored file's [File entry](#file-entry).
- If the body is not as long as `Content-Length`, the upload is answered with `400 invalid_request` and nothing is stored. The path stays reserved with that size, and sending the same upload again stores the file.
- The registry compares sizes, not contents. When attempts for the same path send different bytes of the same size, the file stored is the body of one of them, and later attempts are answered as above.
- A stored file cannot be replaced or removed: an upload of its path with another size is answered with `409 file_exists`. To change a file, start a new version.
- While a path is reserved but not stored, the pending version cannot be registered (`409 upload_in_progress`). The client sends the upload again, or starts a new version. Because of this, every file of a registered version was stored before registration, and no file is added to a version after it is registered.

Response: `201 Created` with the [File entry](#file-entry) when the upload stored the file; `200 OK` with the [File entry](#file-entry) when the file had already been stored.

Errors: the table above, `400 invalid_request` (the `path` parameter, or a `Content-Length` that is not a number of bytes or does not match the body), `404 not_found` (artifact or pending version), `409 artifact_trashed`.

#### List uploaded files

`GET /artifacts/<id>/pending-versions/<n>/files`

Lists the stored files of a pending version and the paths that are reserved but not stored ([Upload a file](#upload-a-file)), for example to resume an upload that was interrupted: the client sends the upload again for each path in `unfinished` and for each file not yet listed.

Response: `200 OK`:

```json
{
  "number": 4,
  "expiresAt": "2026-12-08T09:15:30.123Z",
  "files": [ { "path": "index.html", "size": 5120 } ],
  "unfinished": [ { "path": "assets/app.js", "size": 18342 } ]
}
```

Both lists are in ascending order of the UTF-8 bytes of their paths. A path in `unfinished` may have an upload still running.

The files of a pending version of an artifact in the trash are listed as well, as the artifact can be read.

Errors: `404 not_found`.

#### Issue a preview URL

`POST /artifacts/<id>/pending-versions/<n>/preview`

No body. Returns a URL that shows the pending version's `index.html` with the same Content-Security-Policy and sandbox as a registered version ([Registration-time checks](overview.md#registration-time-checks)). The URL works only for a short time and is meant for the admin UI's preview frame. Its form is not part of this API; clients use it as it is.

Response: `200 OK`:

```json
{ "url": "https://...", "expiresAt": "2026-12-07T09:25:30.123Z" }
```

Errors: `403 session_required`, `404 not_found`, `409 artifact_trashed`.

#### Register a version

`POST /artifacts/<id>/versions`

```json
{ "number": 4, "note": "Fix the totals table" }
```

- `number` (required): the pending version to register.
- `note` (optional): the version note, string or `null`.

The files of the version are the stored files of the pending version ([Upload a file](#upload-a-file)). The limits on files and size were enforced when the paths were reserved. The registry checks:

| Check | Error |
|---|---|
| Every reserved path has been stored, and no path has been reserved since the first check | `409 upload_in_progress` |
| There is an `index.html` | `422 missing_index_html` |
| No registered version has a higher number | `409 newer_version_exists` |

Paths can be reserved while registration is in progress. If a path has been reserved after the first check, registration is refused with `409 upload_in_progress`, and the client registers again once its uploads have finished.

When every check passes, the version is registered and becomes the artifact's latest version immediately ([Versioning](overview.md#versioning)). If the artifact is public, viewers see it from then on. Because of the `newer_version_exists` check, the latest version is always the one registered last.

When the first version of an artifact is registered and the artifact's title is `Untitled`, the title is replaced with the text of the first `<title>` element of `index.html`: the first HTML `<title>` of the document, not one inside an SVG image or a `<template>`. In that text:

- numeric character references (`&#66;`, `&#x42;`) and the named references `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;` and `&nbsp;`, each with its semicolon, are replaced by the characters they stand for; a numeric reference to 0, to a surrogate or to a value above U+10FFFF becomes U+FFFD. Other named references are kept as written;
- control characters are replaced by spaces, runs of whitespace are replaced by one space, and leading and trailing whitespace is removed;
- the text is cut to the title's length limit.

If that text is empty or there is no `<title>`, the title stays `Untitled` and the version is registered; the title can be set with [Update an artifact's metadata](#update-an-artifacts-metadata). An artifact whose title is not `Untitled`, or that already has a registered version, keeps its title.

Only the first 1 MiB (1,048,576 bytes) of `index.html` is read for the title. A `<title>` that starts after it is not used, and one that is not closed within it ends there.

When a check fails, the pending version stays as it is. After `upload_in_progress`, the client finishes its uploads, sending again those that failed, and registers again. After `missing_index_html`, it uploads `index.html` and registers again.

Registration is idempotent. If `number` is already a registered version of the artifact (an earlier request registered it and its response was lost), nothing changes and the request is answered with `200` and that [Version](#version), before any other check. The body is not compared: the response shows the version as it was registered, and a different note is set with [Update a version note](#update-a-version-note). If the version has been deleted since, or its deletion has started, the number is answered with `404 not_found`, like any number that is neither pending nor registered.

Response: `201 Created` with the [Version](#version) when the request registered it; `200 OK` with the [Version](#version) when it was already registered.

Errors: the table above, `400 invalid_request`, `404 not_found` (artifact, or no pending or registered version with this number), `409 artifact_trashed`, `422 invalid_field`.

### Versions

#### Update a version note

`PATCH /artifacts/<id>/versions/<n>`

```json
{ "note": "Fix the totals table and the chart colours" }
```

- `note` (required): a new note, or `null` to remove it.

A version's files never change; only its note can.

Response: `200 OK` with the updated [Version](#version).

Errors: `400 invalid_request`, `404 not_found`, `409 artifact_trashed`, `422 invalid_field`.

#### Delete a version

`DELETE /artifacts/<id>/versions/<n>`

Deletes the version permanently and immediately ([Deletion](overview.md#deletion)): its files and note are removed, its cached content is purged, and its number is never used again. If it was the latest version, the version with the next highest number becomes the latest.

A version can be deleted while the artifact is in the trash, so a leaked secret can be removed without restoring the artifact.

The artifact's only remaining version cannot be deleted (`409 last_version`); move the artifact to the trash instead. This holds when deletions are sent at the same time: they never leave an artifact with no version, and a version refused with `last_version` keeps all its files.

Deletion starts when the request passes the `last_version` check. From then on, even if the request fails, the version is unavailable to viewers, is not in the artifact's `versions` or its export, is not its `latestVersion`, and every other request for it is answered with `404 not_found`. If the request fails part way, some of the version's files may remain in storage, where nothing serves them. The registry then finishes the deletion by itself within 24 hours, even if the request is never sent again; sending the same request again finishes it at once and is answered with `204`. After the deletion has finished, the request is answered with `404 not_found`.

Response: `204 No Content`.

Errors: `403 session_required`, `403 passkey_required`, `404 not_found`, `409 last_version`.

#### List a version's files

`GET /artifacts/<id>/versions/<n>/files`

Response: `200 OK`:

```json
{ "number": 3, "files": [ { "path": "assets/app.js", "size": 18342 }, { "path": "index.html", "size": 5120 } ] }
```

Files are in ascending order of the UTF-8 bytes of their paths.

Errors: `404 not_found`.

#### Download a file

`GET /artifacts/<id>/versions/<n>/file?path=<path>`

The path is given as in [File paths in URLs](#file-paths-in-urls). Returns the file's bytes. The response is meant to be saved, not displayed, because it comes from the registry's own origin:

- `Content-Type: application/octet-stream`
- `Content-Disposition: attachment; filename*=UTF-8''<name>`, where `<name>` is the last segment of the path, percent-encoded
- `X-Content-Type-Options: nosniff`
- `Content-Security-Policy: sandbox; default-src 'none'`

Viewers load artifact content from `/raw/` ([URLs and serving](overview.md#urls-and-serving)), not from this endpoint.

Response: `200 OK` with the bytes and `Content-Length`.

Errors: `400 invalid_request` (the `path` parameter), `404 not_found` (artifact, version or file, including a path that breaks the [file path](overview.md#file-paths) rules).

### Export

#### Export an artifact

`GET /artifacts/<id>/export`

Returns the artifact's metadata, all its registered versions and the files of each version. The client downloads each file with [Download a file](#download-a-file) and builds the export zip ([Backup and export](overview.md#backup-and-export)). Artifacts in the trash can be exported.

Response: `200 OK`:

```json
{
  "exportFormat": 1,
  "artifact": {
    "id": "xfhyrmwfppn8yh83svpg",
    "title": "Quarterly report",
    "description": null,
    "visibility": "private",
    "createdAt": "2026-12-01T10:00:00.000Z",
    "updatedAt": "2026-12-07T09:15:30.123Z",
    "trashedAt": null
  },
  "versions": [
    {
      "number": 1,
      "note": null,
      "createdAt": "2026-12-01T10:00:00.000Z",
      "updatedAt": "2026-12-01T10:00:00.000Z",
      "files": [ { "path": "index.html", "size": 5120 } ]
    }
  ]
}
```

Versions are in ascending order of number. `exportFormat` is the version of this layout; it changes only when the layout changes in a way that older readers cannot handle.

If a version is deleted while the client is downloading, its files are answered with `404 not_found`; the client exports again.

Errors: `404 not_found`.

#### Export zip

The zip built from the export has this layout, which matches the [storage layout](overview.md#storage-layout):

```
<id>/artifact.json
<id>/<version>/index.html
<id>/<version>/<path>
```

- `<id>/artifact.json` is the response of [Export an artifact](#export-an-artifact), unchanged.
- Each file of each version is at `<id>/<version>/<path>`, with the bytes returned by [Download a file](#download-a-file). Version directories are numbers, so they never collide with `artifact.json`.
- File paths in the zip are encoded in UTF-8.

### Sessions

#### Sign out

`DELETE /session`

No body. Ends the session of the request ([Sessions](overview.md#sessions)) and deletes its cookie with a `Set-Cookie` header. Other sessions are not changed.

Response: `204 No Content`.

Errors: `401 unauthenticated`, `403 cross_origin_request`. A request whose session has already expired is answered with `401 unauthenticated` and also deletes the cookie, so the browser ends in the same state as after signing out.

#### Sign out of every session

`DELETE /sessions`

No body. Ends every session, including the one of the request, and deletes the request's cookie with a `Set-Cookie` header. Used after losing a device, once signed in again with OIDC.

Response: `204 No Content`.

Errors: `401 unauthenticated`, `403 cross_origin_request`.

## Decisions

| Decision | Reason |
|---|---|
| Each endpoint has one access class, and Session only and Passkey only endpoints refuse tokens whatever their permissions. | API tokens can be added without changing paths or methods: only the check of the class is added. Operations that only the admin UI may perform stay unavailable to tokens even if a token is given broad permissions by mistake. |
| Visibility has its own endpoint, not a member of `PATCH /artifacts/<id>`. | Changing visibility is Passkey only while metadata edits are Write. A separate endpoint keeps the class of a request decided by its method and path alone, not by which members its body contains. |
| Changing visibility is Passkey only in both directions. | Switching visibility is an operation of the admin UI, together with deleting and restoring. One class for the endpoint keeps the order of the checks in [Authentication and request checks](#authentication-and-request-checks) valid: the class is decided before the body is read. |
| The Passkey only class is checked by one middleware, `passkeyOnly` in `src/api/access.ts`, attached to each Passkey only route before its handler. It runs after authentication and the origin check, and before the handler reads the path, query or body. When API tokens are accepted, the same middleware answers token requests with `403 session_required`. | The order of the checks in [Authentication and request checks](#authentication-and-request-checks) then follows from how the route is defined, not from each handler remembering to call a check first. Every Passkey only endpoint uses the same check, and the class is not kept in a second table of methods and paths beside the routes. A route defined without the middleware accepts sessions started with OIDC, so every Passkey only endpoint has a test that a session started with OIDC is answered with `403 passkey_required`. |
| Restoring from the trash is Passkey only. | Restoring a public artifact makes it viewable again, which has the effect of making it public. |
| Making public and deleting need a session started with a passkey; other admin UI operations accept a session started with OIDC. | [Publishing paths](overview.md#publishing-paths) allows making an artifact public and deleting only from the admin UI signed in with a passkey. A session started with OIDC is needed to register a passkey and to sign out after the first sign-in and after recovery, so limiting every Session only operation to passkey sessions would make those steps impossible. |
| Signing out is `DELETE /session` and `DELETE /sessions`. | The API names resources and uses HTTP methods on them, as in `DELETE /artifacts/<id>`. Sending one instead of the other by mistake costs at most a new sign-in, because signing out of every session also ends the current one. |
| Making private and deleting versions are allowed for an artifact in the trash. | Deleting a version is meant for removing leaked secrets ([Deletion](overview.md#deletion)), which must not wait for the artifact to be restored. Making it private first lets a public artifact be restored without becoming viewable. Everything that adds to or changes the content of an artifact in the trash is refused, so storing never overlaps its permanent deletion ([Deleting](storage.md#deleting)). |
| Making an artifact public needs a registered version. | A public artifact without any version would have nothing to show. |
| A version is added as a pending version, one request per file, then registered. | The preview shows the pending version from the registry ([Guarantees the implementation must keep](platform.md#guarantees-the-implementation-must-keep)), so the files must be stored before registration. One file per request keeps every request at most 10 MB, lets the registry pass the body to storage without parsing a multipart body, and keeps the work of each request small and independent of the number of files ([Workers Free limits](platform.md#workers-free-limits)). The same three steps serve single HTML files and bundles. |
| File paths are passed in the query parameter `path`, not in the URL path. | URL parsers remove `.` and `..` segments, including `%2e` forms, before a request is sent. A path in the URL path would be stored under another path, or the request would reach another endpoint, before the registry could apply the [file path](overview.md#file-paths) rules. A query value is not normalised, so the registry applies every rule itself, with the same result for every client. |
| A path is reserved by its first upload, the limits count reserved paths, and registration is refused while a reserved path is not stored. | Uploads sent at the same time cannot together go over the limits, and an upload still running cannot add a file to a version after it is registered, which [Versioning](overview.md#versioning) forbids. |
| Uploads and registration are idempotent: sending the same request again succeeds when an earlier attempt already did the work. | The most common failure is a request that succeeded but whose response was lost, and HTTP clients may send a PUT again on their own because PUT is idempotent (RFC 9110). An error for that case would show a successful upload or registration as a failure. Uploads are matched by path and size only: comparing contents would need a hash from every client, and sending different bytes under the same path within one pending version is a client error that a new version corrects. A registration sent again returns the registered version without comparing the note, because the version, not the request, is what the client needs to know about. |
| A failed upload is finished by sending the same upload again. | An interrupted upload is resumed file by file, without starting a new version. A pending version gets a number under which nothing has ever been stored ([Start a version](#start-a-version)), so only uploads of the same path to the same pending version can store a file under its key. A stored file is never overwritten ([Storage layout](overview.md#storage-layout)), so whichever attempt stores the file, it is a body the client sent for that path. |
| A number already used in storage is skipped when a version is started. | Storage records every number that has been used, independently of the metadata database ([Writing a version](storage.md#writing-a-version)). After the database is restored to an earlier time, it can offer a number whose files remain in storage ([Point-in-time recovery and object storage](platform.md#point-in-time-recovery-and-object-storage)); skipping it keeps those files out of the new version and keeps numbers from being reused ([Versioning](overview.md#versioning)). |
| Deleting a version hides it before any file is removed, and a deletion that fails is finished by the registry. | The version stops being shown even if the deletion fails part way, and a version whose files are partly removed is never shown. A version being deleted appears nowhere in the API, so the administrator could not find it to send the request again; the registry finishes the deletion itself, which is the purpose of deleting a version ([Deletion](overview.md#deletion)). The `last_version` check is made when the deletion starts, so a version refused with `last_version` has lost no files. |
| Uploaded files cannot be replaced or removed from a pending version. | Files are never overwritten ([Storage layout](overview.md#storage-layout)). Starting a new version costs only a gap in the numbers. |
| A pending version can be registered for 24 hours. | Storing a version must finish long before an artifact in the trash is permanently deleted ([Deleting](storage.md#deleting)). 24 hours is enough for an upload and a review in the preview. |
| Registering an older pending version after a newer one has been registered is refused. | "A new version becomes the latest version immediately" ([Versioning](overview.md#versioning)) holds only if the version registered last has the highest number. |
| The title is taken from `index.html` when the first version is registered, not when the artifact is created. | The artifact is created before any file is uploaded, so the HTML is not available when it is created. Taking it on the registry keeps the default the same for the admin UI, API tokens and the MCP server. Until then the title is `Untitled` rather than missing, so the API's `title` is always a string and the database column stays `NOT NULL`. |
| The title is looked for only in the first 1 MiB of `index.html`. | Reading a 10 MB file to its end can take more than the CPU time of one request on Workers Free ([Workers Free limits](platform.md#workers-free-limits)); a request stopped for that would make every registration of the artifact's first version fail until a title is set. The `<title>` of a page is normally near its start, so the limit rarely changes the result, and when it does the title stays `Untitled` and can be set. |
| Limits on title, description and version note lengths. | They keep the shell, link previews and lists bounded. Overly long text is rejected rather than cut, except a title taken from `<title>`, which the administrator did not type. |
| Export returns metadata and file lists; the zip is built by the client. | An artifact can have many versions of up to 25 MB each. Building the zip in the registry would not fit in the CPU time of one request on the current plan ([Workers Free limits](platform.md#workers-free-limits)); in the browser it costs the registry nothing but the downloads. |
| File downloads are served as `application/octet-stream` attachments with a sandbox CSP. | The API is on the same origin as the admin UI and its session. Artifact HTML opened from the API must never run there; viewers use `/raw/`, which is isolated ([Isolation](overview.md#isolation)). |
| The origin of session requests is checked by Hono's `csrf` middleware, not by code written for the registry. | Security checks are left to a maintained library. The middleware does not check JSON requests and accepts a request when either `Sec-Fetch-Site` or `Origin` passes. Neither lets a browser send a cross-origin request with the session: a JSON request from another origin needs a CORS preflight that the API never allows, and browsers set both headers, so a cross-site request cannot carry the registry's `Origin`. The protection of JSON requests therefore depends on the API never sending `Access-Control-Allow-*` headers, which the tests check. |
| Whether a method is allowed for a path is decided by the path's form, before the artifact ID or version number is checked. | Like the access class, the answer depends only on the method and the path's form, so a malformed ID and an ID that does not exist get the same `405`. |
| Errors have one shape with a stable `code`. | The admin UI and token clients act on `code` without parsing messages, and one shape lets each client handle every error in one place. |
| Unknown request members and query parameters are rejected. | A misspelled member such as `descripton`, or a misspelled query parameter, would otherwise succeed without the effect the client meant. |
| `Location` of a created artifact is a path, not an absolute URL. | RFC 9110 allows a relative reference, and the value stays the same when the registry moves from `workers.dev` to a custom domain. |
| Cursors are not signed. | Only the administrator can call the list endpoints, and a cursor made up by hand can only start a page at another position of the same list, so it reads nothing the caller could not read anyway. Signing would add a secret key to manage. |
| The base path has a version (`/api/v1/`). | CLI, CI and MCP clients are released separately from the registry, so a breaking change can be made under a new prefix while old clients keep working. |
