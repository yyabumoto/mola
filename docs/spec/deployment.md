# Artifact Registry — Deployment

This document specifies the Cloudflare resources of the registry, how they are defined in the repository, the deployment pipeline, where secrets are kept and the one-time setup. Like [platform.md](platform.md), it is specific to the current vendor.

## Resources

| Resource | Name | Defined in |
|---|---|---|
| Worker | `mola` | `name` in `wrangler.jsonc` |
| D1 database | `mola`, bound as `DB` | `d1_databases` in `wrangler.jsonc` ([database.md](database.md)) |
| R2 bucket | `mola`, bound as `BUCKET` | `r2_buckets` in `wrangler.jsonc` |
| Host name | `mola.<account-subdomain>.workers.dev` | `workers_dev` in `wrangler.jsonc` |
| Static assets | The admin UI built into `dist/`, served under `/manage/` | `assets` in `wrangler.jsonc` ([Serving on Cloudflare](admin-ui.md#serving-on-cloudflare) in admin-ui.md) |

- `workers_dev` is `true`. It is already true by default when the Worker has no routes, but it is set so that the host is defined in the repository; a change made in the dashboard is reverted by the next deploy ([workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)).
- `preview_urls` is `false`, so that version preview URLs do not run old code against the production D1 and R2 on another host name ([preview URLs](https://developers.cloudflare.com/workers/configuration/previews/), [The workers.dev subdomain](platform.md#the-workersdev-subdomain)). The key is kept explicit because omitting it leaves the current setting unchanged.
- Cloudflare provides TLS on workers.dev. There is no certificate to manage.
- There is no custom domain ([Decision](platform.md#decision) in platform.md).

## What is kept out of the repository

The account ID, the D1 database ID and the account subdomain are not written in the repository.

- The account ID is passed to wrangler in the environment variable `CLOUDFLARE_ACCOUNT_ID`.
- The D1 database is resolved by `database_name`. `wrangler d1 migrations apply --remote` looks the database up by name through the API. `wrangler deploy` gets the ID from the name through automatic provisioning and does not write it back to the configuration file in CI ([Automatic provisioning](https://developers.cloudflare.com/workers/wrangler/configuration/)).

## Deployment pipeline

The pipeline is the `CI` workflow in `.github/workflows/ci.yml`.

| Job | Runs on | Does |
|---|---|---|
| `check` | Every pull request and every push to `main` | Lint, type check, the admin UI build, the check of the build output and the Worker tests |
| `browser` | Every pull request and every push to `main`, in parallel with `check` | The admin UI tests and the end-to-end tests, in the official Playwright image ([Testing](admin-ui.md#testing) in admin-ui.md) |
| `latest` | Pushes to `main`, after `check` and `browser` succeed | Compares the head of `main` with the commit of the run and outputs whether they are the same |
| `deploy` | When `latest` outputs that the commit is the head of `main` | Builds the admin UI, applies migrations to the remote D1, then deploys the Worker with the static assets |

- Pull requests are never deployed. Every push to `main` whose checks pass is deployed, so code merged into `main` runs on the public host right away. A feature that needs authentication is merged together with its authentication.
- `deploy` runs `npm run build`, then `npm run db:migrate:remote`, then `npm run deploy`. `wrangler deploy` uploads `dist/` and stops when it does not exist, so the admin UI is built first. The build comes before the migrations, so a failed build changes nothing. If the migration step fails, the Worker is not deployed.
- `npm run deploy` runs `wrangler deploy --experimental-provision`. The flag enables the automatic provisioning that resolves the D1 database by name. It is on by default, and it is passed so that a change of the default does not break the resolution; if the flag is removed, the deploy fails as an unknown argument.
- Runs on `main` are not cancelled by newer pushes, so a migration or a deploy is not stopped halfway. Runs for pull requests are cancelled by newer pushes to the same pull request. Only one `deploy` job runs at a time (concurrency group `deploy-production`).
- Only the head of `main` is deployed. `latest` reads the head with `git ls-remote`; the repository is public, so no credentials are needed. When the commit of the run is not the head (the earlier run when pull requests are merged one after another, or a re-run of an old run), `latest` leaves a notice and succeeds, and `deploy` is skipped. The run for the head deploys the newer code. When the head cannot be read, `latest` fails.
- On a re-run attempt, `deploy` checks the head again as its first step and fails if the commit is no longer the head. Re-running failed jobs or a specific job keeps the outputs of the jobs that are not re-run from the earlier attempt ([Re-running workflows and jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)), so without this check an old run could reuse an earlier output of `latest` and deploy old code. The first attempt of a run does not check again: if a newer commit is pushed after `latest`, its run waits in the workflow concurrency group until this run ends, and then deploys the newer commit.
- `latest` has no environment and receives no secrets. A skipped run is therefore not recorded as a deployment of the `production` environment.
- `check` and `browser` run in containers pinned by digest: the Node image for `check`, and the Playwright image, whose version matches the `playwright` and `@playwright/test` packages, for `browser`. Neither has an environment or receives secrets, so the tests run with no Cloudflare credentials, against the local D1 and R2 only.

### When a run fails

| Failure | State | What to do |
|---|---|---|
| `check` or `browser` | Nothing changed | Fix the code. |
| Admin UI build in `deploy` | Nothing changed | Fix the cause. The same build runs in `check` first. |
| `latest` cannot read the head of `main` | Nothing changed | Re-run the run. A skip because the commit is not the head is not a failure and needs nothing: the run for the head deploys. |
| Migration (database not found, permissions, SQL error) | Migrations before the failed one are applied. The failed migration is rolled back and not recorded in `d1_migrations` ([wrangler d1 commands](https://developers.cloudflare.com/workers/wrangler/commands/d1/)). The Worker is unchanged. | Fix the failed migration file, or delete it and add the change under a new number, and merge into `main`. Keeping the failed file and adding a new one makes every later deploy fail on the old file first. See [Migrations](database.md#migrations) in database.md. |
| Deploy | Migrations are applied. The Worker and its static assets are unchanged. | Re-run the run for the head of `main` (the migration step finds nothing to apply). Re-running an older run deploys nothing: it is skipped by `latest` or fails at the check of the head in `deploy`. |

In both migration and deploy failures, a new schema can be left with the old Worker. Migrations therefore must not break the Worker deployed at the time ([Migrations](database.md#migrations) in database.md).

### Rollback

A change is rolled back by reverting its commit and merging the revert into `main`, which deploys again through the same pipeline. A revert restores only the Worker code: migration files that were applied stay in `migrations/`, and a schema change is undone with a new migration that reverses it. The rules are in [Migrations](database.md#migrations) in database.md.

## Secrets

The deployment secrets are in the GitHub environment `production`, whose deployment branches are limited to `main`. Workflows on other branches cannot use them.

| Secret | Value | Used for |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | The Cloudflare API token described below | Authenticating wrangler |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID | The account wrangler works on |
| `CLOUDFLARE_D1_DATABASE_ID` | The ID of the D1 database `mola` | Masking the logs only |
| `CLOUDFLARE_WORKERS_SUBDOMAIN` | The account subdomain (`<sub>` in `<sub>.workers.dev`) | Masking the logs only |

`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are passed only to the steps that run wrangler against the account (`npm run db:migrate:remote` and `npm run deploy`), not to the whole `deploy` job. The other steps, such as `npm ci` and the admin UI build, run the code of dependencies that do not need the token, and do not get it in their environment, so a dependency that reads only the environment does not see it. This does not isolate them: they run in the same container before the wrangler steps, so a compromised dependency could still change the files that those steps run.

The Cloudflare API token is a custom token for this account only, with these permissions:

- Account / Workers Scripts / Edit
- Account / D1 / Edit
- Account / Workers R2 Storage / Read

R2 is kept at Read so the pipeline cannot create or delete buckets. R2 has no versioning, so a deleted bucket cannot be restored ([Point-in-time recovery and object storage](platform.md#point-in-time-recovery-and-object-storage)). Because the token cannot create buckets, the bucket is created in the one-time setup.

Secrets used by the Worker itself, such as the OIDC client secret ([Configuration](platform.md#configuration) in platform.md), are Worker secrets. They are set with `npx wrangler secret put <NAME>` from the development container, after logging in as in the one-time setup. `wrangler deploy` keeps existing Worker secrets. For local development they are in `.dev.vars`, which git ignores.

## Logs

Actions logs of a public repository are public. wrangler prints the D1 database ID and the host name with the account subdomain, so both values are registered as secrets and masked before any wrangler step runs. If either secret is missing, `deploy` fails before wrangler runs, because masking an empty value hides nothing.

## One-time setup

Done once by the administrator before the first push to `main` that contains the pipeline. Commands run from the repository root. Secret values are entered only where the commands ask for them.

1. **Cloudflare account and workers.dev subdomain**: create the account and register the account subdomain under Workers & Pages in the dashboard. wrangler cannot register it in CI.
2. **R2**: enable R2 Object Storage in the dashboard.
3. **D1 database and R2 bucket**: start a shell in the development container:

   ```sh
   docker compose run --rm app bash
   ```

   Inside the container, run one line at a time:

   ```sh
   npx wrangler login --device
   npx wrangler d1 create mola --location apac --update-config=false
   npx wrangler r2 bucket create mola --location apac --update-config=false
   npx wrangler d1 list
   npx wrangler r2 bucket list
   npx wrangler logout
   exit
   ```

   - `--update-config=false` keeps wrangler from offering to add the bindings to `wrangler.jsonc`, which already has them.
   - If `login --device` fails, run it again before going on. Without a login, the next commands start a browser login on `localhost`, which cannot complete from the container.
   - After the login, if a line fails, the remaining lines can still be run; always run `logout`, which revokes the OAuth token. The container is started with `--rm`, so the login is also removed when it exits. After fixing the cause, start again from the line that failed.
   - If `d1 create` or `r2 bucket create` fails because the resource already exists, that resource is done.
   - Note the ID of `mola` shown by `d1 list` for `CLOUDFLARE_D1_DATABASE_ID`. Check that `r2 bucket list` shows `mola`.
   - The location hint `apac` is used because the administrator and the expected viewers are in Japan. It takes effect only when the resource is created.
4. **API token**: create a custom token under Account API tokens in the dashboard, with the permissions in [Secrets](#secrets), for this account only.
5. **GitHub environment and secrets**: create the environment `production`, limit its deployment branches to `main`, and set the four secrets in [Secrets](#secrets). With `gh`, each `gh secret set` asks for the value:

   ```sh
   gh api -X PUT repos/yyabumoto/mola/environments/production -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
   gh api -X POST repos/yyabumoto/mola/environments/production/deployment-branch-policies -f name=main -f type=branch
   gh secret set CLOUDFLARE_API_TOKEN --env production --repo yyabumoto/mola
   gh secret set CLOUDFLARE_ACCOUNT_ID --env production --repo yyabumoto/mola
   gh secret set CLOUDFLARE_D1_DATABASE_ID --env production --repo yyabumoto/mola
   gh secret set CLOUDFLARE_WORKERS_SUBDOMAIN --env production --repo yyabumoto/mola
   ```

6. **Worker secrets**: set when a feature needs them, as described in [Secrets](#secrets).
