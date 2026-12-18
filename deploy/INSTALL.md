# Installing MP CRM

## Interactive installation

Use Linux or WSL with Bash, Python 3.10+, curl, a local Docker Engine and Compose v2.24.4 or newer. From a current source checkout run `bash deploy/install-prod.sh`. Select an empty destination outside that checkout. Choose a published release or a source build. With `--source` the wizard goes directly to branch or tag selection. Source builds require Git and Buildx.

Choose a free loopback port and local access or an external HTTPS address. For HTTPS, terminate TLS on the host and forward to the displayed loopback address, preserving the public Host header. Keep the installation private until you register the first administrator in the browser.

On confirmation the wizard prepares a dedicated Compose project and a private `.env` with independent database and cache passwords. For a release, it verifies the deployment archive and uses its pinned image. For a source build, it builds the production image from the selected commit and selects the production Compose file in that checkout. Both paths start the application and check the local proxy. Check external routing and TLS separately. The wizard never requests or saves CRM user credentials.

To retry after an interrupted start, run the wizard again and select the same directory. It checks the saved project and image and reuses the configuration. For development, `bash deploy/install-dev.sh` prepares a checkout and optional local settings. Start development services separately with `pnpm dev`.

## Install the application archive

For a manual installation, run `python3 deploy/release.py list` from the current checkout. Select a published version with assets for the [current deployment protocol](../docs/RELEASING.md#application-image-and-deployment-archive). Run `python3 deploy/release.py fetch <version> <empty-directory>`. With all three assets already downloaded, run `python3 deploy/release.py unpack <version> <assets-directory> <empty-directory>`. The installer verifies the archive checksum, release identity and image digest. It refuses to overwrite an existing installation.

Change to the extracted directory. Copy `.env.example` to a private `.env` and fill all seven settings. Use a unique `COMPOSE_PROJECT_NAME`, a dedicated `DB_NAME` and `DB_USER`, and independent random `DB_PASSWORD` and `REDIS_PASSWORD` values. Set `MP_CRM_HOST` to the hostname alone and `HTTP_TRUSTED_ORIGIN` to the exact browser origin. For local port 3200 these are `localhost` and `http://localhost:3200`. Add `HTTP_PORT` when choosing another local port. For external HTTPS follow the proxy instructions above.

```sh
chmod 600 .env
bash scripts/dev/test-up.sh --wait --wait-timeout 600
docker compose ps -a
docker compose exec -T server mpcrm status
```

The one-shot `install` service initializes the database automatically. Expect it to exit with code 0 and the four other services to be healthy. If startup fails, inspect `docker compose logs install server db redis proxy` and `docker compose exec -T server mpcrm status`. A maintenance pause requires operator action. Keep access private while registering the first administrator in the browser.

Use `bash scripts/dev/test-down.sh` to stop without removing data. Restart from the same directory with the start command above. Keep the environment file, PostgreSQL, Redis and state volumes together, plus separate backups of file contents. The control volume holds local runtime files. Never attach these services to a different installation.

## Standalone backend preview

The Linux amd64 preview contains a Go executable and a container image. It provides the API, workers and local operator CLI. It has no bundled frontend, development installer, public release channel or automated upgrade path. Use a new isolated installation. To run the React client and backend together, use the [development project](../docs/OPERATIONS.md#installing-from-a-branch).

## Verify the artifact

Download the [preview artifact](../docs/RELEASING.md#go-backend-preview) from a successful GitHub Actions run. Check its commit against the intended source revision. Extract the artifact into an empty directory and verify both archives before using them.

```sh
sha256sum -c SHA256SUMS
tar -xzf mpcrm-linux-amd64.tar.gz
./mpcrm version
docker image load -i mpcrm-go-image-linux-amd64.tar.gz
```

Expect `mpcrm version preview-<commit>` and the image tag `mpcrm-go:preview-<commit>` with the same full Git SHA.

The executable archive also includes the [Compose backup CLI](../docs/OPERATIONS.md#backup-and-recovery) with its scripts. Leave the unpacked `deploy/` and `scripts/` directories together. The CLI uses dedicated local Compose services. Independent PostgreSQL and Redis installations need their own snapshot procedures.

## Check the image with disposable services

Use Linux or WSL with Bash, Docker Engine, Docker Compose v2.24.4 or newer and Python 3. From the root of a clean checkout at the artifact's exact commit, run the following command after loading the image.

```bash
bash scripts/ci/test-go-production.sh "mpcrm-go:preview-$(git rev-parse HEAD)"
```

The [test project](../scripts/ci/go-production.compose.yaml) supplies authenticated PostgreSQL and Redis, a private state volume and a loopback API port. The script starts the backend through `scripts/dev/test-up.sh`, applies the first migration through the CLI, exercises browser API requests and checks restart and maintenance behavior. It removes its own containers and data on exit.

## Configure an independent instance

Give the backend its own PostgreSQL database and Redis service. The test configuration uses PostgreSQL 19 and Redis 8. The application login owns its database. Configure a persistent Redis dataset for drafts. Supply the following [service settings](../mp-backend/README.md#environment-variables) privately.

| Settings | Purpose |
| --- | --- |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | PostgreSQL endpoint and application credentials. The default endpoint is `db:5432`. |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | Authenticated Redis endpoint. The default is `redis:6379`. |
| `HTTP_TRUSTED_ORIGIN` | Exact browser origin, including scheme and any non-default port. For a loopback mapping to host port 3300, use `http://127.0.0.1:3300` if the client uses that address. |

The image starts `mpcrm start` as UID and GID 10001. Give that user a private persistent mount at `/var/lib/mpcrm` and a writable private runtime directory at `/run/mpcrm` with mode `0700`. With a read-only root filesystem also supply writable temporary space at `/tmp`. The image listens on port 3200. Publish only to loopback for local access. See the [Compose example](../scripts/ci/go-production.compose.yaml) for mounts and networking. The control socket is local to the container.

For native execution supply CA certificates, timezone data and `rclone` on the host. Use a dedicated account, private `XDG_STATE_HOME` and `XDG_RUNTIME_DIR` and a private settings file selected by `MPCRM_ENV_FILE`. Point service hosts at reachable addresses. Enable native HTTP with `HTTP_ENABLED=true` to listen on `127.0.0.1:3200` by default. Start `./mpcrm start` in the foreground and run `./mpcrm` commands in a second terminal with the same account and runtime directory.

## Start and create the first administrator

Start the container with its default command. A new installation opens the CLI first. The application healthcheck will fail until the installation is ready. Set the shell variable `container` to the running container name. For native execution use `./mpcrm` in place of `docker exec "$container" mpcrm`.

```sh
docker exec "$container" mpcrm --output ndjson status
docker exec "$container" mpcrm migrate status
```

When the state is `migration_required` and the check prints `required`, run `docker exec "$container" mpcrm migrate --start`. If the check reports `current`, inspect the application state. An existing healthy installation starts automatically. A manual maintenance pause requires a deliberate `maintenance leave` after the work is finished.

```sh
docker exec "$container" mpcrm status
docker exec "$container" mpcrm postgres status
docker exec "$container" mpcrm redis status
docker exec "$container" mpcrm metadata status
docker exec "$container" mpcrm storage status
```

Confirm `ready` and successful service probes. Keep access private and use the [first administrator registration procedure](../docs/OPERATIONS.md#creating-the-first-administrator). The backend image serves API routes only. Use the [operator CLI](../docs/architecture/GO_CLI.md) for diagnostics, migrations and maintenance. Keep the complete [backup set](../docs/OPERATIONS.md#backup-and-recovery) together when retaining or restoring this installation.
