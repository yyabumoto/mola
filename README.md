# mola

A personal registry for publishing and sharing static web artifacts, running on Cloudflare Workers with D1 and R2.

The specifications and design decisions are in [`docs/spec/`](docs/spec/), starting with [`docs/spec/overview.md`](docs/spec/overview.md).

## Local development

Development runs in Docker containers defined in [`compose.yaml`](compose.yaml). Node and npm do not need to be installed on the host.

| Service | Image | Used for |
|---|---|---|
| `app` | Node | Install, lint, format, type check, the Worker tests, the build, local migrations and `wrangler dev` |
| `browser` | The official Playwright image, with Chromium | The admin UI tests and the end-to-end tests |

The two services keep separate `node_modules` volumes, so dependencies are installed in each service that is used.

### Requirements

- Docker with Docker Compose

npm installs packages through the Takumi Guard registry (`https://npm.flatt.tech/`), set in [`.npmrc`](.npmrc).

Commands run from the repository root.

### Setup

```sh
docker compose build
docker compose run --rm app npm ci
```

Run `npm ci` again in the service after `package-lock.json` changes.

### Lint, format, type check, build and tests

```sh
docker compose run --rm app npm run lint
docker compose run --rm app npm run format
docker compose run --rm app npm run typecheck
docker compose run --rm app npm run test:worker
docker compose run --rm app npm run build
docker compose run --rm app npm run check:build
docker compose run --rm app npm run test:check-build
```

- `npm run format` rewrites files in place. `npm run lint` checks formatting as well and changes nothing.
- `npm run build` builds the admin UI into `dist/`.
- `npm run check:build` checks the build output in `dist/`, so it runs after `npm run build`. `npm run test:check-build` runs the tests of that check. See [Files and commands](docs/spec/admin-ui.md#files-and-commands) in admin-ui.md.

### Browser tests

The admin UI tests and the end-to-end tests need Chromium, so they run in the `browser` service. Install the dependencies in that service first:

```sh
docker compose run --rm browser npm ci
docker compose run --rm browser npm run test:admin-ui
docker compose run --rm browser npm run test:e2e
```

The end-to-end tests start their own `wrangler dev` with a fresh local database inside the container. What each test command covers is in [Testing](docs/spec/admin-ui.md#testing) in admin-ui.md.

### Running the Worker locally

Apply the migrations to the local D1 database, then start the Worker:

```sh
docker compose run --rm app npm run db:migrate:local
docker compose run --rm -p 127.0.0.1:8787:8787 app npm run dev
```

- `npm run dev` builds the admin UI and starts `wrangler dev`. The admin UI is at <http://127.0.0.1:8787/manage/>.
- The port is published only by this command, and only on `127.0.0.1` of the host. The other commands publish no port.
- The local D1 and R2 data are kept in `.wrangler/state`. See [Migrations](docs/spec/database.md#migrations) in database.md.
- Secrets the Worker reads are kept in `.dev.vars` for local development, which git ignores. See [Secrets](docs/spec/deployment.md#secrets) in deployment.md.

Deployment is described in [`docs/spec/deployment.md`](docs/spec/deployment.md).
