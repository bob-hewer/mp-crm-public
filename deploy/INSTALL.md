# Installing the MP CRM Go preview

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
