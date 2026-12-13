# Operating MP CRM

## Installation and topology

The [development Compose project](../docker-compose.yaml) runs the Go backend and the React development client on one machine. The [Linux amd64 preview](../deploy/INSTALL.md) runs only the Go backend. These are development and verification environments. A public deployment package, automatic upgrades and managed backups are outside the current preview.

| Service | Responsibility |
| --- | --- |
| `install` | One-shot installer. Prepares directories, coordinates the requested backend revision and uses the private CLI for migrations and checks. |
| `db`, `redis` | PostgreSQL and Redis with authenticated readiness checks and separate persistent volumes. |
| `server` | Runs `mpcrm start`, owns the private control socket and starts application services when the installed state permits it. |
| `web` | Serves the React development client through Vite. |
| `proxy` | Caddy exposes the loopback browser URL. It routes `/api` and `/api/*` to Go on port 3200 and other paths to Vite on port 3201. |

### Installing from a branch

Use a fresh checkout with only the tracked placeholders in `mpcrm-data/`. Follow the [environment setup](DEVELOPMENT.md#local-environment) for host requirements, the root `.env`, credentials, project name and ports. Use one checkout and Compose project per installation. Run these commands from the checkout root.

```bash
bash scripts/dev/test-up.sh --build
docker compose wait install
docker compose ps -a
docker compose logs install
docker compose exec -T server mpcrm --output ndjson status
```

Confirm that `install` exited with code 0, the other five services are healthy and the final status reports `applicationState` as `ready`. The private control socket can be available before the application is ready. Stop the project with `bash scripts/dev/test-down.sh`. Keep the volumes and bind mount together and reuse the same name on the next start.

### Creating the first administrator

Keep the installation private until registration is complete. There is no preconfigured administrator. With the development client, open the configured browser URL (default `http://localhost:3200`). On an empty installation the [React router](../mp-frontend/src/App.tsx) opens `/register`. Enter the administrator login and password, register and then sign in at `/login`.

The [registration handler](../mp-backend/internal/api/web/register.go) also serves clients of the backend-only preview. Before registration, `GET /api/web/iam/auth` reports `setup_required` and `GET /api/web/iam/register` returns `firstAdminAvailable: true`. Send `POST /api/web/iam/register` with the configured `Origin`, `Content-Type: application/json` and a JSON object containing `login` and `password`. Omit `invitationKey` for the first administrator. HTTP 201 creates the account. The next anonymous auth check reports `login_required`. Registration does not issue a session. Further accounts require invitations. See [authentication](architecture/AUTHENTICATION.md).

### Installation diagnostics

The [entrypoint](../deploy/go-dev/entrypoint.sh) serializes installation with a lock, prepares the bind mount and records the requested revision. After authenticated database checks, the server accepts that revision and starts the daemon. The installer observes the matching server through `mpcrm --output ndjson status`. For `migration_required` it confirms `required` via `mpcrm migrate status` before invoking `mpcrm migrate --start`. A manual maintenance pause requires operator action.

Once the application reports ready, the [proxy probe](../deploy/go-dev/probe-proxy.sh) expects HTTP 401 for anonymous `GET /api/web/iam/session` through Caddy. This verifies the route without creating a user. The installer then checks `status`, `postgres status`, `redis status` and `metadata status` through `mpcrm`. It also requests `storage status` on first installation. An unavailable storage report is a warning. Inspect storage independently before relying on file operations. Only after the required checks pass does the installer record the installed revision.

If startup stalls, run `docker compose logs install server db redis web proxy`. Compare the last reported stage with `docker compose ps -a`. If the server is running, use the [CLI reference](architecture/GO_CLI.md#migration-and-maintenance) and [state recovery table](../mp-backend/README.md#migrations-and-maintenance). The following commands inspect a running application.

```sh
docker compose exec -T server mpcrm status
docker compose exec -T server mpcrm postgres status
docker compose exec -T server mpcrm redis status
docker compose exec -T server mpcrm metadata status
docker compose exec -T server mpcrm storage status
docker compose exec -T server mpcrm jobs status
```

A failed service probe exits nonzero. A failed application healthcheck is expected during maintenance or before migration. Never remove state markers or initialize replacement volumes to clear an error. After correcting the cause and resuming service, rerun `bash scripts/dev/test-up.sh` if installation was interrupted.

### Inspecting resource use

From the checkout and environment of the running project, use `docker compose stats --no-stream` for one sample, or `docker compose stats` for a continuous view. Check the names against `docker compose ps`. The installer normally exits and consumes no memory after setup. In development the `web` service runs Vite and the `server` image includes the Go toolchain. A standalone preview has a compiled server and no frontend service.

Read CPU percentages per logical processor. A multithreaded service can exceed 100%. The memory limit column can show the same host limit on several services. Do not sum those limits. Inspect usage at the same instant, then compare it with a quiet period. Container totals exclude the host, Docker daemon and local browser. For repeatable throughput, latency and resource measurements on a temporary backend use the [table benchmark](TESTING.md#concurrent-browser-table-benchmark).

### Browser access and proxies

The [development proxy](../deploy/go-dev/Caddyfile) listens over HTTP. Compose publishes it on `127.0.0.1` at `HTTP_PORT`. Use the configured `MP_CRM_HOST` without scheme, port or path. The default trusted browser origin is built from that hostname and port. With `HTTP_PORT=0` an explicit `HTTP_TRUSTED_ORIGIN` is needed for browser mutations. Supply the precise origin, including scheme and any non-default port, when the public address differs.

The Go listener uses port 3200 inside the container. Native HTTP defaults to disabled and uses `127.0.0.1:3200` when enabled with the default host. Compose sets `HTTP_TRUSTED_PROXY=proxy` and Caddy replaces incoming forwarded client addresses. For a separate proxy, configure only the immediate trusted peer and ensure that it supplies the verified client address. Keep the backend and control socket private. See the [service settings](../mp-backend/README.md#environment-variables).

## External services

### PostgreSQL

The development service initializes `DB_NAME` with `DB_USER` as its owner on an empty volume. The application login has no cluster superuser privileges. Editing `.env` alone cannot rotate a password already stored in PostgreSQL. Coordinate database credentials and service configuration. The default internal port is 5432. For a Docker-assigned host port use `docker compose port db 5432`.

### Redis

The bundled service authenticates with `REDIS_PASSWORD` and uses append-only persistence with an every-second sync policy. The default internal port is 6379. Use `docker compose port redis 6379` to find the loopback mapping. Redis contains draft data in addition to reconstructible caches. Preserve its data as part of the installation. For separate service endpoints, use the [native or preview settings](../mp-backend/README.md#environment-variables). The root development project starts its own services and depends on their healthchecks.

### Attachment storage

The local development store is `mpcrm-data/storage/`. Preserve its hidden volume marker and the full directory contents. Check assignments with `mpcrm storage status`. Account for all configured providers, replicas and staging space. The [storage guide](architecture/GO_STORAGE.md#installation-and-backup) covers credential encryption, volume binding, provider roots and repair. A backup storage assignment stores artifacts. It does not schedule or create database backups.

## Backup and recovery

The CLI manages the pause and restart of application services. Operators create, verify and restore snapshots with the tools for each storage engine. A [record export or configuration import](architecture/RECORD_EXCHANGE.md) covers selected CRM data. Recovery of a running installation also depends on the matching database, private state, Redis and file storage described below.

### Pause application traffic

Use the CLI of the running installation. In Compose, run the following commands.

```sh
docker compose exec -T server mpcrm maintenance enter
docker compose exec -T server mpcrm --output ndjson status
```

Require a successful `enter` and `applicationState` equal to `maintenance`. If the command disconnects, inspect status and confirm the pause again. Do not copy data during `draining`, after a failed pause or while the socket is unavailable. The pause stops application reads, writes and background workers and closes the daemon's data connections. The control socket remains available. The pause survives restart with the same installation state.

Coordinate any other writers separately. PostgreSQL, Redis and external file services continue to run. Use only `mpcrm status` during the copy. A migration check can open a PostgreSQL connection. An actual migration can modify data. Cache clearing temporarily reconnects to Redis. Run these operations outside the backup window.

### Capture a consistent installation

Use the storage engines' supported backup or snapshot procedures while writers are paused. Preserve a matching set from one point in time. Record the source revision, image identity, configuration and restore procedure with the copy. Protect the backup and secrets separately from the live installation.

| Data | What to keep |
| --- | --- |
| PostgreSQL | The complete database and its original installation and session identities. Use a recoverable physical backup preserving PostgreSQL object identifiers. A logical dump restored with new table OIDs is unsupported for the session guard. |
| Redis | The persistent dataset, including drafts and command receipts. Account for persistence and expiry when verifying recovery. |
| Private state | The development `install-state` volume, including revision history and `statehome/mpcrm/` with installation markers, session identity, maintenance state and encryption keys. For the preview image preserve `/var/lib/mpcrm`. Native installations use `$XDG_STATE_HOME/mpcrm` or `~/.local/state/mpcrm`. |
| Instance files | The entire `mpcrm-data/` bind mount, including custom definitions, access policies and storage. Include separately configured metadata and storage directories. Preserve permissions, ownership and hidden files. |
| External storage | All retained provider roots and replicas referenced by the catalog. Keep the corresponding [storage keys](architecture/GO_STORAGE.md#installation-and-backup) and [webhook key](architecture/GO_WEBHOOKS.md#recovery). |

Record the effective `DB_HOST`, `DB_PORT` and `DB_NAME` alongside the Redis snapshot. The [daemon](../mp-backend/internal/app/services.go) uses these values to identify the [draft namespace](../mp-backend/internal/redis/draft_store.go). Changing even the database hostname makes existing drafts unreachable through the new namespace. For a recovery drill, reproduce the original names and ports inside an isolated network and verify that they resolve to the restored services. Draft expiry still applies.

The control socket and runtime lock are local to the running process. Recreate the runtime directory when restoring. Do not copy a live database directory as a substitute for an engine-consistent backup.

### Coordinated object storage snapshots

Keep provider-side changes paused until all corresponding snapshots are complete. Include revision or snapshot identifiers for each root, including objects used by retained backup sets. A replica can reflect the same unwanted change as the primary. Keep independent historical copies. Verify that the catalog, keys, volume markers and actual file bytes agree during a restore drill.

### Resume and verify

After the copy, resume service and confirm `ready` and successful dependency probes.

```sh
docker compose exec -T server mpcrm maintenance leave
docker compose exec -T server mpcrm status
docker compose exec -T server mpcrm postgres status
docker compose exec -T server mpcrm redis status
docker compose exec -T server mpcrm storage status
```

Exercise recovery on a separate, isolated installation using the same build and matching state. Prevent access to live external services, including outbound jobs and production storage. Restore the complete set before starting the daemon. Expect the saved manual pause to remain in effect. Confirm the pause and the restored configuration before resuming. Verify sign-in, permissions, representative records, files, drafts that should still be valid and worker health. Check a controlled write and read it back.

If IAM reports lost or replaced session storage, keep the recovery marker and follow [session storage recovery](../mp-backend/README.md#session-storage-recovery). Restoring the original store after confirmed loss revokes pre-incident sessions. A fresh empty database or a deleted marker cannot recover them.

### Clearing caches

For cache maintenance outside a backup, enter maintenance, run `docker compose exec -T server mpcrm cache clear` and resume as above. The result reports the removed session and preference cache keys for this installation. Durable sessions, drafts, receipts and other installations remain intact. Do not flush the Redis database.

## Updating and rolling back

For a development rebuild use `bash scripts/dev/test-up.sh --build` with the original project and data. A container restart alone reuses its image. The installer distinguishes an unchanged revision from a new build and refuses a return to a previously installed revision. Replacement may already have stopped the previous server when installation fails. Inspect the failed stage and correct the cause before retrying.

For the backend-only preview follow [manual installation](../deploy/INSTALL.md). Migrations run explicitly through the CLI. The development installer and the preview provide no automatic rollback or supported cross-version upgrade matrix. Keep verified backups before changing persistent state. See [migration compatibility](RELEASING.md#migrations-and-version-compatibility) for the public release requirements.
