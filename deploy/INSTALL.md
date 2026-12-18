# Installing MP CRM

## Install the application archive

Use a fresh directory for each installation, a dedicated Compose project name and unused loopback port. Requirements are Linux or WSL, Bash, Docker Engine with Compose v2.24.4 or newer, Python 3 and curl. Select a verified release that provides the application archive. Obtain the standalone [release.py](release.py) from its matching source revision and run `python3 release.py fetch <version> <empty-directory>`. With all three assets already downloaded, run `python3 release.py unpack <version> <assets-directory> <empty-directory>`. The installer verifies the archive checksum, release identity and image digest. It refuses to overwrite an existing installation.

Run `python3 release.py list` to see published versions with assets for the [current deployment protocol](../docs/RELEASING.md#application-image-and-deployment-archive). Use the scripts below for the application archive. A development checkout has its own [setup instructions](../docs/OPERATIONS.md#installing-from-a-branch). The interactive installer and `deploy/crm.sh` belong to earlier releases and expect their original Compose files.

Change to the extracted directory. Copy `.env.example` to a private `.env` and fill all seven settings. Use a unique `COMPOSE_PROJECT_NAME`, a dedicated `DB_NAME` and `DB_USER`, and independent random `DB_PASSWORD` and `REDIS_PASSWORD` values. Set `MP_CRM_HOST` to the hostname alone and `HTTP_TRUSTED_ORIGIN` to the exact browser origin. For local port 3200 these are `localhost` and `http://localhost:3200`. Add `HTTP_PORT` when choosing another local port. For external access terminate TLS on a trusted host proxy, preserve the public Host header and use the exact HTTPS origin. Restrict access during initial administrator registration.

```sh
docker compose pull
bash scripts/dev/test-up.sh
docker compose exec -T server mpcrm migrate status
```

The control socket opens after the authenticated data services become ready. Wait for `required` on a new installation, then run the following commands.

```sh
docker compose exec -T server mpcrm migrate --start
docker compose exec -T server mpcrm --output ndjson status
docker compose ps
```

After `applicationState` reaches `ready`, open the configured origin, register the first administrator and sign in. Use `bash scripts/dev/test-down.sh` to stop without removing data. Restart from the same directory with `bash scripts/dev/test-up.sh`. Keep the environment file, all three volumes and separate backups of file contents. Never attach these services to a different installation. The deployment archive supports fresh installation and restart of its pinned image. Cross-version migration requires a separately qualified release path.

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
