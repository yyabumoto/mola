# Artifact Registry — Object Storage

This document specifies how artifact files are kept in Cloudflare R2: the key layout, and how versions are written, read and deleted. Like [platform.md](platform.md), it is specific to the current vendor. The vendor-neutral requirements it implements are in [overview.md](overview.md) ([Storage layout](overview.md#storage-layout), [File paths](overview.md#file-paths), [File types](overview.md#file-types), [Versioning](overview.md#versioning), [Deletion](overview.md#deletion)).

The functions that access R2 are in `src/storage/bundles.ts` and take the R2 binding (`BUCKET` in `wrangler.jsonc`) as their first argument. The path rules and the Content-Type table are in `src/storage/files.ts`, which does not depend on R2, so registration-time validation and serving use them without touching R2.

## Keys

| Key | Content | Meaning |
|---|---|---|
| `<artifact-id>/<version>/<path>` | The file. `httpMetadata.contentType` holds the Content-Type the registry chose for the path. | A file of a version ([Storage layout](overview.md#storage-layout)). |
| `<artifact-id>/<version>` | Empty: 0 bytes and no metadata. | The **version marker**. It records that the version number has been used in storage, which happens only once. |

- `<version>` is the version number in decimal without leading zeros.
- The version marker is outside the version directory, so listing a version (prefix `<artifact-id>/<version>/`) never returns it. Listing an artifact (prefix `<artifact-id>/`) returns its markers and its files.
- A file path is never empty, so a file key never equals a marker key.
- Prefixes always end in `/`. Artifact IDs are 20 characters long, so `<artifact-id>/` matches no other artifact, and `<artifact-id>/1/` does not match version 10.
- R2 keys are at most 1,024 bytes ([R2 limits](https://developers.cloudflare.com/r2/platform/limits/)). A [file path](overview.md#file-paths) is therefore at most 986 bytes in UTF-8: 1,024 bytes less the 20 bytes of the ID, the 16 digits of the largest version number (`Number.MAX_SAFE_INTEGER`) and two `/`.
- R2 does not normalise keys: `a/../b`, `a/./b` and `a//b` are stored and read as they are. The registry enforces the [file path](overview.md#file-paths) rules itself, both when writing and when reading.

## Writing a version

A version is written while it is pending ([Adding a version](api.md#adding-a-version)): the version marker when it is started, then one file per upload.

`createVersionMarker(bucket, artifactId, version)` creates the version marker with `put(<artifact-id>/<version>, "", { onlyIf: new Headers({ "If-None-Match": "*" }) })`. It validates the artifact ID and the version number first, as `putVersionFile` does, and throws `TypeError` without calling R2 if either is malformed. When it created the marker, it returns a `NewVersionMarker` holding the artifact ID and the number; when the marker already exists, that is, when the number has been used in storage before, it returns `null`, and starting a version skips the number ([Start a version](api.md#start-a-version)). `NewVersionMarker` is a branded type whose key is a symbol private to `src/storage/bundles.ts`, so no other module can make a value of it without a type assertion. Recording a pending version requires it ([Pending versions](database.md#pending-versions)).

`putVersionFile(bucket, artifactId, version, path, body)` writes one file:

1. It validates the arguments: the artifact ID format, a version number that is a positive safe integer, a path that follows the [file path](overview.md#file-paths) rules and has an [allowed type](overview.md#file-types), and a body that is an `ArrayBuffer`, an `ArrayBufferView`, a string or a `Blob`. If any check fails, it throws `TypeError` without calling R2. User input is validated before this point, so an invalid argument here is a bug in the caller.
2. It reads the version marker with `head`. If there is none, it returns `{ ok: false, reason: "no-marker" }` and writes nothing. Every pending version has a marker ([Pending versions](database.md#pending-versions)), and markers are deleted only when the artifact is deleted, so a missing marker means that the artifact has been deleted while the upload was running.
3. It writes the file with `If-None-Match: *` and with `httpMetadata.contentType` set from the path, and returns `{ ok: true, file }` with the path and size.
4. If the key already exists, `put` returns `null` and nothing is written. It reads the existing object with `head` and returns `{ ok: false, reason: "file-exists", file }` with its size, so the caller can tell an upload sent again from a different file ([Upload a file](api.md#upload-a-file)). If the object has been deleted between the `put` and the `head`, it returns `{ ok: false, reason: "gone" }`. A file is deleted only by the deletion of its version or artifact, or by a writer after that deletion ([Deleting](#deleting)), so the caller reads the database to tell such a deletion from a bug ([Reserving and storing files](database.md#reserving-and-storing-files)).

`putVersionFile` does not look at the database. The caller writes a file only for a path it has reserved in a pending version, and keeps registration from completing until an object exists for every reserved key, through the record of reservations in `pending_version_files` ([Reserving and storing files](database.md#reserving-and-storing-files)). A write sent again for a path can still be running when the version is registered; it is create-only and the key already exists, so it creates no object. Neither the marker nor the create-only write tells a pending version from a deleted one: both have a marker, and a deleted version's file keys no longer exist.

How this keeps a version from being overwritten:

- R2 evaluates conditional headers atomically against the committed state of the bucket; of concurrent create-only writes to an absent key, at most one succeeds ([Consistency model](https://developers.cloudflare.com/r2/reference/consistency/), [Conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)). Only one start takes a version number in storage, and no file is ever replaced.
- The marker stays when the version's files are deleted, so a number is never started twice in storage: not after registration, not after the version is deleted, and not after the database is restored to a time before the number was allocated, as long as the artifact has not been deleted ([Point-in-time recovery and object storage](platform.md#point-in-time-recovery-and-object-storage)).

R2 accepts one write per second to the same key ([R2 limits](https://developers.cloudflare.com/r2/platform/limits/)). Concurrent writes to the same key can therefore fail with an error instead of returning `null` or `file-exists`; in either case nothing is overwritten.

`createVersionMarker` makes one R2 call. `putVersionFile` makes two, and three when the file already exists. These calls count toward the limit on subrequests to Cloudflare services ([Workers Free limits](platform.md#workers-free-limits)); each upload is its own request, so the number per invocation does not depend on the number of files in the version.

When a call fails, the error is thrown without a retry. A file that was not written can be written by sending the same upload again. A marker whose pending version was never recorded stays, and its number becomes a [gap](database.md#gaps). Objects are deleted when the database has no matching row only by the steps in [Deleting](#deleting), and the marker of a number stays while its artifact exists.

Starting a version checks that the artifact exists before it writes anything to R2, and an upload checks the artifact and the pending version when it reserves its path, before it writes the file ([Pending versions](database.md#pending-versions)). A start or an upload that passed its check can still write after the artifact or the version has been deleted; it then reads the database again and deletes what it wrote ([Deleting](database.md#deleting) in database.md).

## Reading

`getFile(bucket, artifactId, version, path)` returns the body as a stream, its size, its `httpEtag` and its Content-Type, or `null` if the file does not exist.

- The Content-Type comes from the path ([File types](overview.md#file-types)), never from the `httpMetadata` stored with the object, so metadata written by anything other than `putVersionFile` does not change what is served.
- If an argument is malformed (the artifact ID format, a version number that is not a positive safe integer, a path that breaks the [file path](overview.md#file-paths) rules or has a type that is not allowed), it returns `null` without calling R2, as for a file that does not exist. This follows [Artifact IDs](overview.md#artifact-ids): a malformed ID is treated as an artifact that does not exist. A path such as `a/../b` therefore never reaches another version's key.
- It does not check whether the version is registered, or whether the artifact is public. The caller checks the database first ([Guarantees the implementation must keep](platform.md#guarantees-the-implementation-must-keep)).

`listVersionFiles(bucket, artifactId, version)` returns the path and size of every file of a version in ascending order of the UTF-8 bytes of their paths, following list cursors until the result is no longer truncated. It sorts the paths itself and does not rely on the order R2 lists keys in. It returns an empty list when the version has no files. Its callers pass values read from the database, so it throws `TypeError` for a malformed artifact ID or version number.

[List a version's files](api.md#list-a-versions-files) and [Download a file](api.md#download-a-file) call these functions only for a registered version, and the list reads the database again afterwards ([Reading a registered version](database.md#reading-a-registered-version) in database.md).

A downloaded file's body is not read into memory. The handler returns `body.pipeThrough(new FixedLengthStream(size))` with the size `getFile` returned, and does not set `Content-Length` itself: Workers ignores a `Content-Length` set by the code and takes it from the body, sending a `ReadableStream` of unknown length chunked ([Response](https://developers.cloudflare.com/workers/runtime-apis/response/)). If reading from R2 fails part way, or the body is shorter than the size, the error reaches the stream, and the client sees a response that ends before `Content-Length`. Such a failure is not logged. A `HEAD` request cancels the body without reading it.

## Deleting

- `deleteVersionFiles(bucket, artifactId, version)` deletes every file under `<artifact-id>/<version>/` and keeps the version marker. It returns the number of keys it deleted.
- `deleteArtifactFiles(bucket, artifactId)` deletes every object under `<artifact-id>/`, version markers included. It returns the number of keys it deleted.
- `deleteVersionFilePaths(bucket, artifactId, version, paths)` deletes the given files of a version, in batches of at most 1,000 keys. It is used to delete the files listed before a second check, and the file an upload has just written.
- `deleteVersionMarker(bucket, artifactId, version)` deletes a version marker. It is used only by a start whose artifact has been deleted, for the marker it has just created.

All of them throw `TypeError` for a malformed artifact ID or version number, and `deleteVersionFilePaths` also for an empty path, so a malformed value never turns into a broader prefix or the marker key.

`deleteVersionFiles` and `deleteArtifactFiles` work in two phases:

1. **List**: list every key under the prefix, following list cursors, without deleting anything. How R2 treats a cursor that points past deleted keys is not documented, so deletion never pages through a prefix it is deleting from.
2. **Delete**: delete the keys in batches of at most 1,000, the most `delete()` accepts in one call ([Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)). `deleteArtifactFiles` first deletes every file (a key with a `/` after `<artifact-id>/`), and deletes the version markers only after every file has been deleted.

Version markers are deleted last because R2 lists a marker `<artifact-id>/<version>` before the files of its version. Deleting in key order and failing part way could leave a version that has files but no marker, and `createVersionMarker` could then create the marker again, so that starting a version would take the number and add files next to the existing ones. Deleting markers last keeps every version that still has files with its marker after any failure.

An error is thrown as it is. Calling the function again lists what remains and deletes it, so both are safe to run again after a partial failure.

With N objects under the prefix, F of them files and M version markers, the number of R2 calls is `max(1, ceil(N/1000)) + ceil(N/1000)` for `deleteVersionFiles` and `max(1, ceil(N/1000)) + ceil(F/1000) + ceil(M/1000)` for `deleteArtifactFiles`. Deleting a version of up to 200 files takes 2 calls, and deleting an artifact with at most 1,000 objects takes 3. In total it is about `2 × N / 1000` calls, at most 2 more for rounding, so within the Workers Free limit of 1,000 subrequests one invocation can delete about 490,000 objects, less the caller's other subrequests.

Rules for callers:

- A version's files are deleted after its row has been deleted, or, for a number that has no row, after a second check that finds it neither registered nor pending ([Deleting](database.md#deleting) in database.md).
- An artifact's objects are deleted after its row has been deleted, or when it has no row.
- A start or an upload that writes after the deletion has listed the objects deletes what it wrote, so deletion and writing may overlap. An object remains only when its writer fails between writing and reading the database; it is not served, and sending the deletion again removes it.
- A marker is deleted only together with its artifact, or by the start that created it when its artifact has been deleted, so a version with files never loses its marker while the artifact exists.

## Direct uploads with presigned URLs

Files are written to R2 by the Worker through the binding with `putVersionFile`. Uploading directly to R2 with presigned PUT URLs on the S3 API endpoint ([R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)) is used only if R2 evaluates a signed `If-None-Match: *` header as a condition of PutObject, so that a PUT to an existing key fails with `412 Precondition Failed`. This has not been confirmed. A write without a condition overwrites the existing object ([Conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)), and a presigned URL can be used any number of times until it expires, so presigned PUT URLs that cannot enforce the condition cannot keep a version from being overwritten.

When presigned PUT URLs are used:

- Before issuing any URL for a version, the registry creates its version marker with `createVersionMarker`. If the marker cannot be created, no URL is issued.
- URLs are issued only for keys inside the version directory whose paths follow the [file path](overview.md#file-paths) rules. Each URL includes `If-None-Match: *` in its signed headers and signs the `Content-Type` from [File types](overview.md#file-types).
- Before registration completes, the registry checks that an object exists at every key a URL was issued for, so no issued key can be created after registration.
- URLs expire soon after the time registration needs. After a version's files are deleted, an unexpired URL could create the key again. Overwriting is prevented by the signed `If-None-Match: *`, not by the expiry.

## Point-in-time recovery

Version markers are kept in R2, independently of D1, and record which version numbers have been used. Deleting an artifact deletes its markers, so after D1 is restored to a time before an artifact was deleted, the numbers that artifact used after that time are no longer recorded ([Point-in-time recovery and object storage](platform.md#point-in-time-recovery-and-object-storage)). After D1 is restored with Time Travel, `list({ prefix: "<artifact-id>/", delimiter: "/" })` returns only the version markers in `objects` (the version directories appear in `delimitedPrefixes`), and the highest number among them is the M that moves allocation past the used numbers ([Point-in-time recovery](database.md#point-in-time-recovery) in database.md). Deleting a version leaves only its marker, which has no content ([Notes for follow-up designs](platform.md#notes-for-follow-up-designs)). Recording metadata such as titles and version notes in R2 is not covered by this document.

## Decisions

| Decision | Reason |
|---|---|
| A number is taken in storage by creating its version marker with `If-None-Match: *`. | Creating with a condition is atomic, so only one writer takes a number even under concurrency, and the marker outlives the deletion of the version's files, so a number is never written twice. Checking that the prefix is empty with `list` before writing leaves a race between the check and the write and cannot tell a version whose files were deleted from an unused one. Whether files are accepted for the number is decided by the database, because the marker remains after the version is deleted. |
| The marker key is `<artifact-id>/<version>`, outside the version directory. | Listing a version and building the export zip need not skip it, and deleting an artifact needs only the one prefix `<artifact-id>/`. |
| The marker is empty. | Only markers without content may remain after deletion ([Notes for follow-up designs](platform.md#notes-for-follow-up-designs)). |
| Deleting a version keeps its marker; deleting an artifact removes the markers. | A deleted version's number can never be written again, and after a database restore the used numbers are still known. A deleted artifact leaves nothing, and artifact IDs are random and not reused. |
| Conditions are passed as `Headers` (`If-None-Match: *`), not as `R2Conditional`. | The meaning of `*` is defined by HTTP and R2 documents support for conditional headers. `etagDoesNotMatch: "*"` is not documented. |
| The Content-Type served is derived from the path; the same value is also stored in `httpMetadata`. | What is served does not depend on metadata that another writer, such as a presigned upload, could set. Storing it as well makes the object show the registry's type in the dashboard and in S3-compatible tools. |
| Text types are served with `charset=utf-8`; JSON and SVG are not. | Without a charset, a UTF-8 HTML file without `<meta charset>` can be decoded with another encoding. The charset in the HTTP header takes precedence over `<meta>`, so bundles must be written in UTF-8. JSON has no charset parameter (RFC 8259). |
| The path rules are enforced by the storage functions on both writing and reading. | R2 does not normalise keys. Keys containing `..` or `//` cannot be addressed through `/raw/` URLs and could point outside the extraction directory of the export zip. |
| The path length limit is a fixed 986 bytes. | A path can be checked on its own, with the same function at registration, and a key stays within 1,024 bytes for any version number. |
| `createVersionMarker`, `putVersionFile`, `listVersionFiles` and the deletion functions, `deleteVersionFilePaths` and `deleteVersionMarker` included, throw `TypeError` for invalid arguments; `getFile` returns `null`. | User input is validated at registration, so invalid arguments to the former are bugs in the caller, and a malformed ID must not turn into a broader prefix. `getFile` receives values from `/raw/` URLs, where a malformed ID means an artifact that does not exist. |
| File bodies are `ArrayBuffer`, `ArrayBufferView`, string or `Blob`, not `ReadableStream`. | R2 `put()` does not accept a stream of unknown length, and a file of at most 10 MB fits in the 128 MB of an isolate. If reading uploads into memory costs too much CPU time on Workers Free, a stream of known length (such as a request body with `Content-Length`) can be accepted as well. |
| One file is written per call. | Each upload is its own request ([Adding a version](api.md#adding-a-version)), so the R2 calls per invocation stay the same whatever the number of files in the version. |
| A failed start leaves its marker in place, and the number becomes a gap; a start refused because its artifact was deleted deletes its marker. | The marker records that the number has been used, which keeps the number from being reused while its artifact exists, also after a database restore, and a failed cleanup would add more states. A deleted artifact leaves nothing in R2, and its numbers can no longer be allocated, so deleting the marker cannot let a number be used twice. |
| Deletion lists every key first and deletes afterwards. | Paging with cursors through a set of keys that does not change is documented behaviour. Deleting while paging relies on undocumented cursor behaviour, listing again from the start after each batch re-reads the markers kept to the end and stops making progress with 1,000 or more versions, and `startAfter` is not documented for R2. An artifact has at most a few thousand keys, which fit in memory. |
| `deleteArtifactFiles` deletes every file before any marker. | Deleting in key order can leave a version with files but no marker after a failure. Deleting version by version would also keep the markers, but needs a list and a delete per version. Deleting all files first takes about `2 × N / 1000` calls for the whole artifact. |
| Overlapping deletion and writing are resolved by the order of each side, not by locking in R2. | R2 has no locking, and a marker meaning “being deleted” would leave a race between checking it and writing. The deletion deletes the rows before listing, and the writer reads the rows after writing, so every object written for a deleted version or artifact is deleted by one of them ([Deleting](database.md#deleting) in database.md). |
| Presigned PUT URLs are used only if a signed `If-None-Match: *` is enforced. | With only a short expiry, anyone holding a URL could overwrite a registered version's files until it expires, which breaks “An existing version's files are never overwritten” in [Storage layout](overview.md#storage-layout). |
| A version marker is created when the version is started, not with its first file. | The number is known to be unused in storage before it is returned to the client, so a number used before a database restore is skipped at once ([Start a version](api.md#start-a-version)). |
| `createVersionMarker` returns a branded `NewVersionMarker`, not a boolean. | The value proves that the number has never been used in storage. Recording a pending version requires it, so a deleted or registered number, whose marker remains, can never become pending again ([Pending versions](database.md#pending-versions)). |
| `putVersionFile` checks the version marker before writing. | A file is never written under a number that was never started in storage, even if the caller passes a wrong number. A missing marker is reported as `no-marker`, because the artifact may have been deleted while the upload was running. |
| `putVersionFile` returns the existing file's size when the key exists. | An upload sent again after its response was lost is told apart from a different file of the same path by the size ([Upload a file](api.md#upload-a-file)). |
| The storage functions are plain functions that take the R2 binding. | This matches the database code in `src/db/`. |
| `listVersionFiles` sorts the paths itself. | The API lists files in ascending order of the UTF-8 bytes of their paths ([List a version's files](api.md#list-a-versions-files)). The R2 documentation describes the order of `list()` only as lexicographic and does not say that it is the order of UTF-8 bytes ([Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)). A version has at most 200 files, so sorting costs little CPU time. |
| File bodies are returned through a `FixedLengthStream` of the stored size. | Workers ignores a `Content-Length` set by the code and sends a stream of unknown length chunked; the R2 documentation does not say whether `R2ObjectBody.body` has a known length. With a `FixedLengthStream`, `Content-Length` is sent as documented, and a body shorter than the size ends the response with an error instead of looking complete. Reading the body into memory would also give a known length, but would spend memory and CPU time on files of up to 10 MB ([Workers Free limits](platform.md#workers-free-limits)). |
