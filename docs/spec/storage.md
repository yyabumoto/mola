# Artifact Registry — Object Storage

This document specifies how artifact files are kept in Cloudflare R2: the key layout, and how versions are written, read and deleted. Like [platform.md](platform.md), it is specific to the current vendor. The vendor-neutral requirements it implements are in [overview.md](overview.md) ([Storage layout](overview.md#storage-layout), [File paths](overview.md#file-paths), [File types](overview.md#file-types), [Versioning](overview.md#versioning), [Deletion](overview.md#deletion)).

The functions that access R2 are in `src/storage/bundles.ts` and take the R2 binding (`BUCKET` in `wrangler.jsonc`) as their first argument. The path rules and the Content-Type table are in `src/storage/files.ts`, which does not depend on R2, so registration-time validation and serving use them without touching R2.

## Keys

| Key | Content | Meaning |
|---|---|---|
| `<artifact-id>/<version>/<path>` | The file. `httpMetadata.contentType` holds the Content-Type the registry chose for the path. | A file of a version ([Storage layout](overview.md#storage-layout)). |
| `<artifact-id>/<version>` | Empty: 0 bytes and no metadata. | The **version marker**. It records that the version number has been taken for writing, which happens only once. |

- `<version>` is the version number in decimal without leading zeros.
- The version marker is outside the version directory, so listing a version (prefix `<artifact-id>/<version>/`) never returns it. Listing an artifact (prefix `<artifact-id>/`) returns its markers and its files.
- A file path is never empty, so a file key never equals a marker key.
- Prefixes always end in `/`. Artifact IDs are 20 characters long, so `<artifact-id>/` matches no other artifact, and `<artifact-id>/1/` does not match version 10.
- R2 keys are at most 1,024 bytes ([R2 limits](https://developers.cloudflare.com/r2/platform/limits/)). A [file path](overview.md#file-paths) is therefore at most 986 bytes in UTF-8: 1,024 bytes less the 20 bytes of the ID, the 16 digits of the largest version number (`Number.MAX_SAFE_INTEGER`) and two `/`.
- R2 does not normalise keys: `a/../b`, `a/./b` and `a//b` are stored and read as they are. The registry enforces the [file path](overview.md#file-paths) rules itself, both when writing and when reading.

## Writing a version

`storeVersion(bucket, artifactId, version, files)` stores the files of one version:

1. It validates the arguments: the artifact ID format, a version number that is a positive safe integer, at least one file, paths that follow the [file path](overview.md#file-paths) rules and have an [allowed type](overview.md#file-types), no duplicate paths, and bodies that are an `ArrayBuffer`, an `ArrayBufferView`, a string or a `Blob`. If any check fails, it throws `TypeError` before writing anything. User input is validated at registration before this point, so an invalid argument here is a bug in the caller.
2. It creates the version marker with `put(<artifact-id>/<version>, "", { onlyIf: new Headers({ "If-None-Match": "*" }) })`. If the marker already exists, `put` returns `null`, and `storeVersion` returns `{ ok: false, reason: "version-exists" }` without writing any file.
3. It writes the files one at a time, each with `If-None-Match: *` and with `httpMetadata.contentType` set from the path. If a file key already exists, it throws `Error`. That means an object was written without taking the marker first, which the registry never does.
4. It returns `{ ok: true }`.

How this keeps a version from being overwritten:

- R2 evaluates conditional headers atomically against the committed state of the bucket; of concurrent create-only writes to an absent key, at most one succeeds ([Consistency model](https://developers.cloudflare.com/r2/reference/consistency/), [Conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)). Only one writer takes a version number, and a writer that does not get the marker writes no files.
- The marker stays when the version's files are deleted, so a number is refused for good: while its files are being written, after registration, after the version is deleted, and after the database is restored to a time before the number was allocated.
- Each file is written create-only as well, so no file is replaced even if an object exists without its marker.

R2 accepts one write per second to the same key ([R2 limits](https://developers.cloudflare.com/r2/platform/limits/)). Concurrent calls for the same number can therefore fail with an error on the marker instead of returning `version-exists`; in either case no file has been written. Version numbers are allocated uniquely, so this does not happen in the normal flow.

Files are written one at a time because a Worker invocation can wait on at most six connections at once, R2 operations included ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)), and writing in parallel would not reduce the number of subrequests.

One call to `storeVersion` makes `files.length + 1` R2 calls: one for the marker and one for each file. These calls count toward the limit on subrequests to Cloudflare services, which is 1,000 per invocation on Workers Free ([Workers Free limits](platform.md#workers-free-limits)). A version at the limit of 200 files ([Limits](overview.md#limits)) takes 201 calls. `storeVersion` does not limit the number of files itself: the limit on files per version is enforced at registration, and how many subrequests remain depends on the plan and on what else the invocation calls. If more files are passed than the limit allows, the `put` that exceeds it throws, with the result described next.

When a call fails part way (a network error, an R2 error or the subrequest limit), the error is thrown without a retry. The marker and the files already written remain, and calling again with the same number returns `version-exists`. The caller stores the version again under a new number, and the old number becomes a [gap](database.md#gaps). The remaining objects are not deleted: objects in R2 are never deleted only because the database has no matching version ([Notes for follow-up designs](platform.md#notes-for-follow-up-designs)).

A new version is stored only for an artifact that is not in the trash. The caller that adds the version checks this before storing starts, because `allocateVersionNumber` does not look at the trash ([Allocation](database.md#allocation)). The rules for [deleting](#deleting) depend on this.

## Reading

`getFile(bucket, artifactId, version, path)` returns the body as a stream, its size, its `httpEtag` and its Content-Type, or `null` if the file does not exist.

- The Content-Type comes from the path ([File types](overview.md#file-types)), never from the `httpMetadata` stored with the object, so metadata written by anything other than `storeVersion` does not change what is served.
- If an argument is malformed (the artifact ID format, a version number that is not a positive safe integer, a path that breaks the [file path](overview.md#file-paths) rules or has a type that is not allowed), it returns `null` without calling R2, as for a file that does not exist. This follows [Artifact IDs](overview.md#artifact-ids): a malformed ID is treated as an artifact that does not exist. A path such as `a/../b` therefore never reaches another version's key.
- It does not check whether the version is registered, whether the artifact is public or whether it is in the trash. The caller checks the database first ([Guarantees the implementation must keep](platform.md#guarantees-the-implementation-must-keep)).

`listVersionFiles(bucket, artifactId, version)` returns the path and size of every file of a version in key order, following list cursors until the result is no longer truncated. It returns an empty list when the version has no files. Its callers pass values read from the database, so it throws `TypeError` for a malformed artifact ID or version number.

## Deleting

- `deleteVersionFiles(bucket, artifactId, version)` deletes every file under `<artifact-id>/<version>/` and keeps the version marker.
- `deleteArtifactFiles(bucket, artifactId)` deletes every object under `<artifact-id>/`, version markers included.

Both throw `TypeError` for a malformed artifact ID or version number, so a malformed value never turns into a broader prefix.

Both work in two phases:

1. **List**: list every key under the prefix, following list cursors, without deleting anything. How R2 treats a cursor that points past deleted keys is not documented, so deletion never pages through a prefix it is deleting from.
2. **Delete**: delete the keys in batches of at most 1,000, the most `delete()` accepts in one call ([Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)). `deleteArtifactFiles` first deletes every file (a key with a `/` after `<artifact-id>/`), and deletes the version markers only after every file has been deleted.

Version markers are deleted last because R2 lists a marker `<artifact-id>/<version>` before the files of its version. Deleting in key order and failing part way could leave a version that has files but no marker, and `storeVersion` could then take the number again and add files next to the existing ones. Deleting markers last keeps every version that still has files with its marker after any failure.

An error is thrown as it is. Calling the function again lists what remains and deletes it, so both are safe to run again after a partial failure.

With N objects under the prefix, F of them files and M version markers, the number of R2 calls is `max(1, ceil(N/1000)) + ceil(N/1000)` for `deleteVersionFiles` and `max(1, ceil(N/1000)) + ceil(F/1000) + ceil(M/1000)` for `deleteArtifactFiles`. Deleting a version of up to 200 files takes 2 calls, and deleting an artifact with at most 1,000 objects takes 3. In total it is about `2 × N / 1000` calls, at most 2 more for rounding, so within the Workers Free limit of 1,000 subrequests one invocation can delete about 490,000 objects, less the caller's other subrequests.

Rules for callers:

- A version's files are deleted only for a version whose storing has finished, that is, a registered version.
- An artifact is permanently deleted only after it has been in the trash for 30 days, and no version is added to an artifact in the trash ([Writing a version](#writing-a-version)). Storing a version takes far less than 30 days, so permanent deletion and storing never overlap for the same artifact.
- If deletion and storing overlap despite these rules, files without a version marker can remain: files written after `deleteVersionFiles` listed the version stay, and `deleteArtifactFiles` can delete the marker of a new version while its files remain in R2 after the artifact is gone.

## Direct uploads with presigned URLs

Files are written to R2 by the Worker through the binding with `storeVersion`. Uploading directly to R2 with presigned PUT URLs on the S3 API endpoint ([R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)) is used only if R2 evaluates a signed `If-None-Match: *` header as a condition of PutObject, so that a PUT to an existing key fails with `412 Precondition Failed`. This has not been confirmed. A write without a condition overwrites the existing object ([Conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)), and a presigned URL can be used any number of times until it expires, so presigned PUT URLs that cannot enforce the condition cannot keep a version from being overwritten.

When presigned PUT URLs are used:

- Before issuing any URL for a version, the registry creates its version marker with the same conditional `put` as `storeVersion`. If the marker cannot be created, no URL is issued.
- URLs are issued only for keys inside the version directory whose paths follow the [file path](overview.md#file-paths) rules. Each URL includes `If-None-Match: *` in its signed headers and signs the `Content-Type` from [File types](overview.md#file-types).
- Before registration completes, the registry checks that an object exists at every key a URL was issued for, so no issued key can be created after registration.
- URLs expire soon after the time registration needs. After a version's files are deleted, an unexpired URL could create the key again. Overwriting is prevented by the signed `If-None-Match: *`, not by the expiry.

## Point-in-time recovery

Version markers are kept in R2, independently of D1, and record which version numbers have been used. After D1 is restored with Time Travel, `list({ prefix: "<artifact-id>/", delimiter: "/" })` returns only the version markers in `objects` (the version directories appear in `delimitedPrefixes`), and the highest number among them is the M that moves allocation past the used numbers ([Point-in-time recovery](database.md#point-in-time-recovery) in database.md). Deleting a version leaves only its marker, which has no content ([Notes for follow-up designs](platform.md#notes-for-follow-up-designs)). Recording metadata such as titles and version notes in R2 is not covered by this document.

## Decisions

| Decision | Reason |
|---|---|
| A version is refused by creating its version marker with `If-None-Match: *`. | Creating with a condition is atomic, so only one writer takes a number even under concurrency, and the marker outlives the deletion of the version's files, so a number is never written twice. Checking that the prefix is empty with `list` before writing leaves a race between the check and the write and cannot tell a version whose files were deleted from an unused one. Making only each file create-only would still let new files be added to a registered version. |
| The marker key is `<artifact-id>/<version>`, outside the version directory. | Listing a version and building the export zip need not skip it, and deleting an artifact needs only the one prefix `<artifact-id>/`. |
| The marker is empty. | Only markers without content may remain after deletion ([Notes for follow-up designs](platform.md#notes-for-follow-up-designs)). |
| Deleting a version keeps its marker; permanently deleting an artifact removes the markers. | A deleted version's number can never be written again, and after a database restore the used numbers are still known. A permanently deleted artifact leaves nothing, and artifact IDs are random and not reused. |
| Conditions are passed as `Headers` (`If-None-Match: *`), not as `R2Conditional`. | The meaning of `*` is defined by HTTP and R2 documents support for conditional headers. `etagDoesNotMatch: "*"` is not documented. |
| The Content-Type served is derived from the path; the same value is also stored in `httpMetadata`. | What is served does not depend on metadata that another writer, such as a presigned upload, could set. Storing it as well makes the object show the registry's type in the dashboard and in S3-compatible tools. |
| Text types are served with `charset=utf-8`; JSON and SVG are not. | Without a charset, a UTF-8 HTML file without `<meta charset>` can be decoded with another encoding. The charset in the HTTP header takes precedence over `<meta>`, so bundles must be written in UTF-8. JSON has no charset parameter (RFC 8259). |
| The path rules are enforced by the storage functions on both writing and reading. | R2 does not normalise keys. Keys containing `..` or `//` cannot be addressed through `/raw/` URLs and could point outside the extraction directory of the export zip. |
| The path length limit is a fixed 986 bytes. | A path can be checked on its own, with the same function at registration, and a key stays within 1,024 bytes for any version number. |
| `storeVersion`, `listVersionFiles` and the deletion functions throw `TypeError` for invalid arguments; `getFile` returns `null`. | User input is validated at registration, so invalid arguments to the former are bugs in the caller, and a malformed ID must not turn into a broader prefix. `getFile` receives values from `/raw/` URLs, where a malformed ID means an artifact that does not exist. |
| File bodies are `ArrayBuffer`, `ArrayBufferView`, string or `Blob`, not `ReadableStream`. | R2 `put()` does not accept a stream of unknown length, and a file of at most 10 MB fits in the 128 MB of an isolate. If reading uploads into memory costs too much CPU time on Workers Free, a stream of known length (such as a request body with `Content-Length`) can be accepted as well. |
| Files are written one at a time. | Parallel writes would not reduce the number of subrequests and would run into the limit of six concurrent connections. |
| `storeVersion` has no limit on the number of files. | The limit on files per version is enforced at registration. The subrequests left for `storeVersion` depend on the plan and on the caller's other subrequests, which the storage functions cannot know. |
| A partial failure leaves the marker and the written files in place. | Objects are not deleted only because the database has no matching version, and a failed cleanup would add more states. The number becomes a gap. |
| Deletion lists every key first and deletes afterwards. | Paging with cursors through a set of keys that does not change is documented behaviour. Deleting while paging relies on undocumented cursor behaviour, listing again from the start after each batch re-reads the markers kept to the end and stops making progress with 1,000 or more versions, and `startAfter` is not documented for R2. An artifact has at most a few thousand keys, which fit in memory. |
| `deleteArtifactFiles` deletes every file before any marker. | Deleting in key order can leave a version with files but no marker after a failure. Deleting version by version would also keep the markers, but needs a list and a delete per version. Deleting all files first takes about `2 × N / 1000` calls for the whole artifact. |
| Overlapping deletion and storing are prevented by rules for callers, not by locking in R2. | R2 has no locking, and a marker meaning “being deleted” would leave a race between checking it and writing. Storing starts only for artifacts outside the trash and finishes long before the 30 days after which a trashed artifact is permanently deleted. |
| Presigned PUT URLs are used only if a signed `If-None-Match: *` is enforced. | With only a short expiry, anyone holding a URL could overwrite a registered version's files until it expires, which breaks “An existing version's files are never overwritten” in [Storage layout](overview.md#storage-layout). |
| Creating a version marker is not a separate function. | `storeVersion` is the only code that creates markers. |
| The storage functions are plain functions that take the R2 binding. | This matches the database code in `src/db/`. |
