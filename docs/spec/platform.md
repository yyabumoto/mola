# Artifact Registry — Platform

This document records the cloud vendor and the OIDC identity provider chosen for the registry, the reasons, and what the choices mean for the implementation. The vendor-neutral requirements are in [overview.md](overview.md). Vendor-specific content is kept in this document. overview.md holds only a reference to this document and short vendor-dependent notes (in Architecture, Authentication, Backup and export, and Deferred decisions). When the registry moves to another vendor, this document is rewritten and those notes in overview.md are updated; the requirements in overview.md stay as they are.

## Decision

The registry runs on Cloudflare. The first three components are those in [Architecture](overview.md#architecture-vendor-neutral) in overview.md.

| Component | Cloudflare service |
|---|---|
| Serverless runtime | Workers (one Worker serves every path) |
| Metadata database | D1 |
| Object storage | R2 |
| Edge cache | Workers Cache |

- **Plan**: start on Workers Free. Move to Workers Paid (USD 5 per month) when a request exceeds the Workers Free CPU time limit (10 ms per invocation). Moving to Workers Paid is a plan change and needs no code change.
- **Domain**: for now the registry is served from `<worker-name>.<account-subdomain>.workers.dev`, with no custom domain. Persistent sharing with other people is not planned yet and the registry is not yet in production use, so the cost and work of a custom domain are not needed. A custom domain is acquired before persistent sharing with other people begins (see [Deferred decisions](overview.md#deferred-decisions) in overview.md).
- **Database schema**: the D1 schema and its migrations are specified in [database.md](database.md).
- **Deployment**: the Cloudflare resources, the deployment pipeline and the secrets are specified in [deployment.md](deployment.md).
- **Object storage**: the R2 key layout, writes, reads and deletion are specified in [storage.md](storage.md).

## Reasons

### Priorities

1. Lowest cost and largest free tier come first.
2. At similar cost, AWS and GCP are preferred because the administrator is familiar with them.

### Assumed scale

Costs and limits were checked against this scale:

| Item | Assumption |
|---|---|
| Artifacts | 300 |
| Versions in total | 1,000 (5 MB on average) |
| Object storage used | 5 GB |
| New versions | 100 versions (2,000 files) per month |
| Viewer requests (shell, `/raw/`, API) | 50,000 per month |
| Egress to viewers | 10 GB per month |
| Metadata database size | Under 100 MB |
| Cache purges | About 50 per month |

The cache hit ratio was assumed to be 0%, so every request reaches the runtime.

### Candidates and estimated monthly cost

Costs exclude tax and domain fees.

| Candidate | Services | Monthly cost | Requirements |
|---|---|---|---|
| Cloudflare, Workers Free | Workers, D1, R2, Workers Cache | USD 0 | Expected to meet all. Whether every request fits in 10 ms of CPU time is an estimate, not yet measured. |
| AWS | Lambda function URLs, DynamoDB, S3, CloudFront | About USD 0.2 (about USD 0.7 with a Route 53 hosted zone) | Expected to meet all |
| Cloudflare, Workers Paid | Same as Workers Free | USD 5 | Meets all |
| GCP with Firebase Hosting | Cloud Run, Firestore, Cloud Storage, Firebase Hosting CDN | About USD 0 | Does not meet on-demand cache purge |
| GCP with Cloud CDN | Cloud Run, Firestore, Cloud Storage, Cloud CDN behind a global external Application Load Balancer | USD 18.3 or more | Expected to meet all |

Why Cloudflare on Workers Free:

- **Cost**: USD 0 at the assumed scale, with no domain fee while serving from `*.workers.dev`. R2 includes 10 GB-month of storage and charges nothing for egress ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)), so cost grows slowly as storage and viewing grow. Workers Free allows 100,000 requests per day ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)); static assets are free and unlimited, and D1 stays within its free allowance ([Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)).
- **Simplicity**: one Worker serves the viewer pages, `/raw/`, the admin UI and the API. Checking visibility before the edge cache (see [Guarantees](#guarantees-the-implementation-must-keep)) needs no separate mechanism. D1 Time Travel provides point-in-time recovery with no setup and no extra cost.
- **Fit with the Workers Free limits**: zip export (built in the browser) does not run on the Worker's CPU time, and neither do file uploads when they go directly to R2 through presigned URLs, which is done only under the conditions in [storage.md](storage.md#direct-uploads-with-presigned-urls). Otherwise the Worker writes the uploaded files to R2, one file per request ([Adding a version](api.md#adding-a-version)), passing the request body to R2 without reading it into memory; whether that fits in 10 ms of CPU time is not yet measured. The remaining work is expected to fit in 10 ms of CPU time per invocation.

Why not the other candidates:

- **AWS**: costs more than Cloudflare on Workers Free and is more complex. Lambda accepts at most 6 MB per synchronous request ([Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html)). PUT and POST to a Lambda function URL behind CloudFront origin access control need an `x-amz-content-sha256` header ([CloudFront and Lambda function URLs](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)). Making content unavailable immediately needs a separate check in front of the cache (CloudFront Functions and KeyValueStore).
- **Cloudflare on Workers Paid**: costs USD 5 per month from the start. Kept as the upgrade path.
- **GCP with Cloud CDN**: the load balancer forwarding rule alone costs more than USD 18 per month.
- **GCP with Firebase Hosting**: Firebase Hosting has no documented way to purge the cache per path ([Firebase Hosting cache](https://firebase.google.com/docs/hosting/manage-cache)).

Combinations of other providers (for example Vercel, Netlify and Supabase) were not evaluated. Cloudflare meets every requirement from a single vendor at no cost, and a combination would put the database at a separate vendor, adding another place to manage point-in-time recovery and billing.

## How the platform requirements are met

These are the [platform requirements](overview.md#platform-requirements) in overview.md.

| Requirement | How it is met |
|---|---|
| Single domain | One Worker handles every path on one host. The admin UI's static files are served as static assets of the same Worker ([Serving on Cloudflare](admin-ui.md#serving-on-cloudflare) in admin-ui.md). Uploaded files are written to R2 by the Worker. Direct uploads to R2 through presigned URLs on the R2 endpoint host ([R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)) are used only under the conditions in [storage.md](storage.md#direct-uploads-with-presigned-urls); the requirement covers serving, and that transfer path is used only by the administrator. |
| Per-path response headers | The Worker sets response headers in code. Static assets get per-path headers from a `_headers` file ([static asset headers](https://developers.cloudflare.com/workers/static-assets/headers/)); the admin UI's rules are in [Serving on Cloudflare](admin-ui.md#serving-on-cloudflare) in admin-ui.md. |
| Edge cache and on-demand purge | Workers Cache is available on all plans, including on `*.workers.dev`, and can purge by cache tag, path prefix or everything ([Workers Cache](https://developers.cloudflare.com/workers/cache/), [purge](https://developers.cloudflare.com/workers/cache/purge/)). |
| Point-in-time recovery for the database | D1 Time Travel is always on and restores to any minute within 7 days on Workers Free (30 days on Workers Paid) at no extra cost ([D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)). R2 is not restored with it; see [Constraints](#point-in-time-recovery-and-object-storage). |

## Guarantees the implementation must keep

- **Checks come before the cache.** For every request to `/artifact/` and `/raw/`, the artifact's visibility, whether it is deleted, and whether the version exists are checked before any cached content is used. This makes content unavailable immediately after it is made private or deleted ([Visibility](overview.md#visibility), [Deletion](overview.md#deletion)), without waiting for the cache purge to complete.
- **The shell is not cached at the edge.** `/artifact/<id>` is generated for every request with `Cache-Control: no-store`, so its title, version list and link preview stop being served as soon as the artifact becomes unavailable.
- **Pending versions are served only to the administrator's preview.** A pending version is a version that has been started but not registered ([Pending versions](database.md#pending-versions)); its files are in object storage. It is served only to requests that carry a short-lived token issued after the administrator's session is verified, with the same CSP, sandbox and `frame-ancestors` as production `/raw/` responses and with `Cache-Control: private, no-store`. Requests without such a token treat a pending version as if it does not exist. The preview is served from the registry because a CSP `sandbox` cannot be set in a `<meta>` element ([CSP sandbox](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox)), and `srcdoc` or `blob:` iframes inherit the admin UI's policy instead of the production one ([CSP Level 3](https://www.w3.org/TR/CSP3/#html-integration)).

## Constraints

### Workers Free limits

- CPU time is limited to 10 ms per request. Time spent waiting on the network or databases does not count. Exceeding the limit returns Error 1102 ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)).
- Requests are limited to 100,000 per day. Exceeding the limit returns Error 1027 ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)). This is well above the assumed scale, but a sudden spike in viewing can stop the registry for the rest of that day.
- Subrequests are limited per invocation: 50 to external hosts and 1,000 to Cloudflare services such as R2 and D1 (on Workers Paid, 10,000 by default and configurable) ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [subrequests limit changelog](https://developers.cloudflare.com/changelog/post/2026-02-11-subrequests-limit/)). Calls through the R2 binding count toward the 1,000; how many each storage operation makes is in [storage.md](storage.md).

### Point-in-time recovery and object storage

D1 Time Travel restores the database in place ([D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)). R2 has neither bucket versioning (PutBucketVersioning is not implemented; [R2 S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/)) nor snapshots, so the database and object storage are restored separately. Restoring D1 to time T leaves it inconsistent with R2 and can break these requirements in overview.md:

| Inconsistency | Requirement at risk |
|---|---|
| Versions registered after T disappear from D1 while their files remain in R2 | [Backup](overview.md#backup-and-export): "data is only lost through explicit deletion" |
| Version numbers used after T become unused again in D1 | [Versioning](overview.md#versioning): "numbers are never reused" |
| Changes to private after T are undone, so the artifact becomes viewable again | [Visibility](overview.md#visibility) |
| Artifacts and versions deleted after T come back in D1 without their files in R2 | [Deletion](overview.md#deletion) |

Restoring D1 is therefore a recovery step taken knowing these risks, not a routine operation:

- Writes to the registry are stopped before D1 is restored, and D1 is reconciled with R2 before writes are accepted again. Keeping the requirements above after a restore needs a record in R2 that is independent of D1; the version markers are that record for the version numbers of artifacts that have not been deleted ([Point-in-time recovery](storage.md#point-in-time-recovery) in storage.md).
- The code that serves requests does not handle a restore running at the same time. It deletes objects in R2 when D1 has no row for them: a deletion request deletes the files that remain under its version or artifact, and an upload or a start that writes after its version or artifact was deleted deletes what it wrote ([Deleting](database.md#deleting) in database.md). After a restore, a deletion request for a version or an artifact that D1 no longer has, for example one registered after T, deletes its files, which the reconciliation could otherwise have used.
- Versions registered after T can be lost from D1, and artifacts and versions deleted after T come back in D1 without their files, as in the table above.
- An artifact deleted after T comes back in D1 without its version markers, because deleting an artifact deletes its markers. The numbers it used after T can then be allocated again, which breaks "numbers are never reused" in [Versioning](overview.md#versioning), unless the reconciliation handles such an artifact.

### The workers.dev subdomain

- `workers.dev` is on the [Public Suffix List](https://publicsuffix.org/list/public_suffix_list.dat), so the site is `<account-subdomain>.workers.dev`. Every other Worker in the same Cloudflare account is same-site with the registry, and requests from them carry even `SameSite=Strict` cookies. The `__Host-` prefix, the origin check and the API's refusal of CORS in [Sessions](overview.md#sessions) keep other Workers in the same account from setting the session cookie or sending state-changing requests with it. Browsers set `Sec-Fetch-Site` and scripts cannot ([Sec-Fetch-Site](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site)).
- When `workers.dev` is enabled, version preview URLs (`<version-prefix>-<worker-name>.<account-subdomain>.workers.dev`) are enabled by default, are public, and run uploaded versions of the Worker against production resources ([preview URLs](https://developers.cloudflare.com/workers/configuration/previews/)).

## OIDC identity provider

The OIDC sign-in for bootstrap and recovery ([Authentication](overview.md#authentication) in overview.md) uses Google, with the administrator's personal Google account.

### Why Google

- **Stable identifier**: the `sub` claim is unique among all Google Accounts, is never reused, and does not change when the account's email address changes ([OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)). It can identify the administrator together with `iss`.
- **Protocol support**: PKCE with `S256` and the `nonce` parameter are supported ([OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)), as the authorization code flow in overview.md requires.
- **Multi-factor authentication**: the account can be protected with 2-Step Verification or passkeys, as the recovery path requires.
- **Cost**: free.
- **Redirect URI on `*.workers.dev`**: Google requires redirect URIs to use HTTPS, a host that is not an IP address, and a top-level domain on the Public Suffix List ([Manage OAuth Clients](https://support.google.com/cloud/answer/15549257)). A URI on `<worker-name>.<account-subdomain>.workers.dev` meets these rules.

Why not the other candidates:

- **GitHub**: its OAuth flows do not implement OpenID Connect and do not issue ID tokens ([GitHub authentication discovery endpoints](https://docs.github.com/en/apps/github-authentication-discovery-endpoints)), so the administrator cannot be identified by `iss` + `sub`.
- **Microsoft personal accounts (Microsoft identity platform)**: `sub` is pairwise and differs per application ([ID token claims](https://learn.microsoft.com/entra/identity-platform/id-token-claims-reference)), so registering the application again changes the value that identifies the administrator.

### Configuration

- The OAuth client is a "Web application" client in a Google Cloud project used only by the registry. Its only authorized redirect URI is the registry's callback URL. When the registry moves to a custom domain, this URI is replaced with one on the new domain.
- The only requested scope is `openid`. The email address and profile are not needed, because the administrator is identified by `iss` + `sub`.
- The OAuth consent screen's audience is "External" and its publishing status stays "Testing", with only the administrator's account as a test user. Other Google accounts then cannot complete the sign-in at Google.
- The client secret is kept as a Worker secret, not in the repository ([Secrets](deployment.md#secrets) in deployment.md).

## Notes for follow-up designs

Point-in-time recovery (the designs of the backup and restore procedure, the database schema, and the object storage layer):

- The registry deletes objects in R2 when D1 has no row for them, and assumes that D1 is not restored while it runs ([Point-in-time recovery and object storage](#point-in-time-recovery-and-object-storage)). The backup and restore procedure stops writes before restoring D1 and reconciles D1 with R2 before accepting writes again. Version markers stay while their artifact exists, so the reconciliation can find every number used by an artifact that still has its objects in R2. An artifact deleted after the restore point has no markers left, and the risks of that case are in [Point-in-time recovery and object storage](#point-in-time-recovery-and-object-storage).
- When an artifact is deleted or a version is deleted, also delete the records in R2 that hold its metadata (title, description, version notes and so on). Only markers without content may remain, to keep version numbers from being reused. This follows "Permanent and immediate" in [Deletion](overview.md#deletion) and the purpose of version deletion (removing leaked secrets). Deleting a version keeps only its version marker, which has no content ([storage.md](storage.md#keys)).

Authentication and the workers.dev subdomain:

- The passkey RP ID is the Worker's host name, not the account subdomain. With the account subdomain, other Workers in the same account could use the passkeys.
- The OIDC callback arrives as a cross-site navigation from the identity provider, so `SameSite=Strict` cookies are not sent with it ([Set-Cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie)). Do not keep the `state` or PKCE values in a `SameSite=Strict` cookie.
- Google's ID tokens carry `iss` as either `https://accounts.google.com` or `accounts.google.com` ([OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)). Accept both and treat them as the same issuer when matching the administrator's `iss` + `sub`.
