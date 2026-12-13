# MP CRM Go control interface

One `mpcrm` binary runs the application or sends a command to a running instance over a private Unix socket. Linux and WSL are supported. Application service requires working PostgreSQL and Redis connections and, when HTTP is explicitly enabled, a free listener port. Help, completion and offline status work without credentials or network services. The daemon checks the installation on startup. The [operator CLI](#migrations-and-maintenance) applies migrations and controls a persistent maintenance pause. A background worker repairs missing file copies.

For the compiled backend image and executable without the development stack, see the [Go backend preview](../docs/RELEASING.md#go-backend-preview).

## Development container

The Go development stack requires Linux or WSL, Bash, GNU core utilities, Docker Engine and Docker Compose v2.24.4 or newer. The first build needs access to Docker Hub, the Go module proxy/checksum service and the npm registry. Go, Node.js, PostgreSQL, Redis and Caddy come from versioned official images. Docker downloads the Go modules in `go.mod` and verifies them against `go.sum`. No host Go, Python, Node.js or database installation is required.

### Clean installation

Use a fresh checkout with only the tracked placeholders under `mpcrm-data`. Set a unique `COMPOSE_PROJECT_NAME` in the root `.env` for this installation. The name scopes Docker volumes and networks. The bind mount belongs to the checkout, so changing only the project name still reuses the same host files. Keep any existing installation and its data together.

From the **repository root**, copy `.env.example` to `.env` only if you do not already have one. Set `DB_PASSWORD` and `REDIS_PASSWORD` to private, nonempty values, and restrict file access with `chmod 600 .env`. Compose reads this root file. Each data service receives only its own connection settings. There is no module-local dotenv file or copy of the secrets in the image.

Choose an unused loopback `HTTP_PORT` in `.env`. Set `POSTGRES_PORT=0` and `REDIS_PUBLISH_PORT=0` for automatically assigned host ports if the defaults are in use. Start the stack and wait for the installer before checking readiness.

```bash
bash scripts/dev/test-up.sh
docker compose wait install
docker compose ps -a
docker compose exec server mpcrm status
docker compose exec server mpcrm postgres status
docker compose exec server mpcrm redis status
docker compose exec server mpcrm echo -t hello -n 1
```

Expect `install` to exit with code 0 and `server`, `web`, `db`, `redis` and `proxy` to be healthy. If startup stalls, run `docker compose logs install proxy web server db redis`. The [installation and readiness sequence](../docs/ARCHITECTURE.md#installation-readiness-and-development-builds) explains what each service is waiting for.

Keep access private until the first administrator has registered. On an empty installation `GET /api/web/iam/auth` returns `setup_required`. Use `docker compose down` to stop this stack while retaining its volumes. Always restart with the same project name and checkout.

To exercise the installation without creating a persistent instance, run `bash scripts/dev/test-go-container.sh --fresh-install` from the repository root with Python 3 available. It copies build inputs to a temporary directory, chooses a loopback port starting at 3300 in increments of 100, starts through `test-up.sh` and checks initial registration and record creation. It repeats startup, recreates the containers with the same data and verifies the keys, session, storage and record before removing the temporary project.

### Installation diagnostics

Use `docker compose logs install` for the latest installation report and `docker compose ps -a` for the exit status. Check the [readiness sequence](../docs/ARCHITECTURE.md#installation-readiness-and-development-builds) before investigating a timeout. If the server has yet to acknowledge the revision, inspect `docker compose logs db redis server`. If Go is ready but the HTTP check fails, inspect `docker compose logs proxy web server`. HTTP 401 on the anonymous session probe is expected.

From a running stack, use `docker compose exec server mpcrm` followed by the command in this table.

| Command | What it establishes |
| --- | --- |
| `--output ndjson status` | Look for `applicationState` equal to `ready`. The client can report an offline state successfully. |
| `postgres status` and `redis status` | Live checks through the daemon's own clients. |
| `metadata status` | Active catalog digest. This command makes no changes. |
| `storage status` | Inspect the primary and optional replica for each purpose. Review reachability, health and pending copies even when the report command succeeds. |
| `jobs status` | Counts by group and age of the oldest queued job. These counters do not establish that a specific job ran successfully. |

A successful installation does not create an administrator or test every application operation. The disposable clean installation check exercises the first browser session and a real record.

### Migrations and maintenance

Use the same runtime directory and OS account as the daemon. In Compose, prefix each command with `docker compose exec -T server`. Only `start` launches a process. A successful `start -d` means the private socket answers. Check the application state before sending traffic.

| State from `mpcrm status` | Operator action |
| --- | --- |
| `ready` | The application is running. To change the installation, pause first. |
| `migration_required` | Run `mpcrm migrate status`. If it prints `required`, run `mpcrm migrate --start`. The development installer does this automatically. |
| `migration_failed` | Read the failed stage in `mpcrm status` and the server log. Correct the cause and retry `mpcrm migrate --start`. Preserve the installation directory, keys and database together. |
| `start_pending` | An offline migration finished or startup after migration failed. Correct any reported error, then run `mpcrm maintenance leave`. |
| `maintenance` | The operator pause is in force. Only resume after the backup or other maintenance has ended. |
| `maintenance_failed` | The drain or persistence of the pause failed. Do not copy data. Check server logs and state directory access before restarting the daemon. Confirm the pause again. |

`mpcrm migrate status` checks the database, metadata and local installation state without applying changes. It returns `current` or `required`, or exits nonzero if it cannot decide. For automation, read the final result's `data.required` in NDJSON mode. An explicit `mpcrm migrate` without `--start` keeps the application offline. During manual maintenance use that form, followed by `mpcrm maintenance leave` once ready. The installer cannot lift a manual pause. If installation stopped, run `bash scripts/dev/test-up.sh` again after recovery so the installer can verify the proxy, record the revision and exit successfully.

#### Pausing for a backup

1. Run `mpcrm maintenance enter`. Wait for exit code 0 and `applicationState=maintenance` in `mpcrm --output ndjson status`. If the command disconnects, check status and repeat `enter` to confirm. Never start a copy during `draining`, on an error or while the socket is unavailable.
2. Keep the pause in place for the whole copy. Both reads and writes through this daemon stop. Its workers and data connections are closed. PostgreSQL, Redis and other writers are outside this command's control. Coordinate all independent writers and use the storage engines' supported backup tools. Include private state, custom files and storage with the database, and account for drafts in Redis. See [session storage recovery](#session-storage-recovery) for restore limitations.
3. During the copy use only `mpcrm status`. The CLI remains available after a restart with the same state directory. A failed healthcheck is expected while paused. After the copy run `mpcrm maintenance leave` and confirm `ready` and both connection probes.

For separate maintenance work, `mpcrm cache clear` opens a temporary Redis connection and reports removed session and preference cache keys for this installation. It preserves drafts, command receipts, other installations and durable logins. Older unscoped entries expire normally. `mpcrm migrate status` and `mpcrm migrate` open temporary PostgreSQL connections. The latter can change data. Run these commands outside the backup window. `mpcrm shutdown` ends the daemon and the CLI listener, preserving any manual pause.

### Development rebuilds

After editing Go code or container scripts, run `docker compose up -d --build`. A restart alone reuses the installed image. The daemon can apply compatible [metadata migrations](../docs/architecture/GO_METADATA.md#physical-storage-and-publication). Application downgrade and automatic rollback are unavailable. The installer rejects previously applied revisions. Compose may already have stopped the previous backend during replacement. If an update fails before installation is recorded, restore the source of the still-installed revision or fix the failed revision and rebuild. A successful update cannot be reverted through the installer.

### Server configuration and HTTP

Use the root `.env` from the checkout or Go module. For a native daemon elsewhere, export the settings or set `MPCRM_ENV_FILE` to the desired file. The [Go configuration contract](../docs/ARCHITECTURE.md#go-process-and-service-ownership) defines lookup, validation and precedence.

#### Environment variables

The three session settings are optional. A root `.env` copied from the template leaves them unset. To override a setting in Compose, add it to the root `.env` and recreate the server container. Its existing `env_file` passes the value to Go. For a native process, export the variable or set it in the root `.env`. A supplied empty string is invalid.

| Setting | Meaning |
| --- | --- |
| `DB_HOST`, `DB_PORT` | PostgreSQL endpoint, defaults to `db:5432` |
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Required database and login |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | Redis endpoint defaults to `redis:6379`. The password is required |
| `MP_CRM_HOST` | Hostname accepted by Caddy, defaults to `localhost`. Supply only the host, without scheme, port or path |
| `HTTP_PORT` | Host port published by Caddy on loopback, defaults to `3200` |
| `MAX_UPLOAD_SIZE_MIB` | Optional [file upload limit](../docs/architecture/GO_STORAGE.md#integration-api) in whole MiB, default `200`. Applies to new files only. |
| `METADATA_DIR` | Optional instance metadata directory. Set an explicit existing path to override discovery. Compose uses `/data/mpcrm/custom/metadata`, a native checkout uses `mpcrm-data/custom/metadata` and a standalone process uses a private custom metadata directory under its installation state. |
| `SESSION_TTL_MINUTES` | Positive whole number of minutes, default `1440`. Determines the lifetime of newly issued sessions. |
| `SESSION_IDLE_MINUTES` | Nonnegative whole number of minutes, default `60`. Reserved for a future PIN prompt. It does not expire or lock sessions today. |
| `SESSION_SLIDING_EXPIRATION` | `true` (default) or `false`. A sliding session renews from its latest activity. A fixed session expires relative to issuance. |
| `HTTP_ENABLED` | Native Go daemon HTTP switch, defaults to false. The Compose server sets it to true |
| `HTTP_TRUSTED_ORIGIN` | Optional exact public origin for browser mutations, for example `https://crm.example.com` behind TLS termination |
| `HTTP_TRUSTED_PROXY` | Optional immediate proxy allowed to supply a verified client IP. The native default is the direct peer and Compose uses Caddy. See [proxy configuration](../docs/architecture/AUTHENTICATION.md#client-address-behind-a-proxy). |
| `LOGIN_ACCOUNT_ATTEMPTS`, `LOGIN_IP_INITIAL_ATTEMPTS`, `LOGIN_IP_AFTER_HOUR_ATTEMPTS`, `LOGIN_IP_AFTER_DAY_ATTEMPTS` | Optional thresholds for consecutive failed sign-ins. See [defaults, escalation and reset](../docs/architecture/AUTHENTICATION.md#password-sign-in-limits-in-go). |

For example, adding just `SESSION_SLIDING_EXPIRATION=false` uses the default one-day lifetime measured from sign-in. Existing sessions keep the policy under which they were issued. See [session storage and renewal](../docs/ARCHITECTURE.md#durable-browser-sessions) for minute rounding and cache recovery.

With the default configuration the browser API is available at `http://localhost:3200`. Set up the first administrator before exposing a new installation to other people. The preinstalled System user can never sign in and does not occupy that slot. Register and then sign in using the [web IAM contract](../docs/ARCHITECTURE.md#browser-and-integration-api-contracts). The anonymous entry state changes from `setup_required` to `login_required` after setup. An anonymous `GET /api/web/iam/session` returns 401. Authorized operators issue integration keys through the web API. A human administrator assigns roles to their API users. Both record APIs are enabled with HTTP. Configure [object permissions and ownership](../docs/architecture/ACL.md) to grant data access to ordinary users and keys. The public API has no structure-management routes. See the [record API](../docs/architecture/RECORDS.md#go-record-api) for draft IDs, atomic saves and link operations.

Use `mpcrm status` for the daemon itself. Use `mpcrm postgres status` or `mpcrm redis status` for an up-to-date connection check. A failed service probe exits nonzero.

### Background jobs

See [background jobs](../docs/architecture/GO_JOBS.md) for queue groups, cron and recovery, and the [web API](../docs/architecture/GO_JOBS_API.md) for administration and running bulk imports and exports. The daemon runs jobs in its own process. Use `mpcrm jobs status` for a summary or `mpcrm jobs status bulk` for mass operations.

### File storage

See the [file storage guide](../docs/architecture/GO_STORAGE.md) for upload and download, administrator endpoints, adapter settings and disaster recovery. Run `mpcrm storage status` to inspect all assignments and `mpcrm storage status logs` to inspect one. Automated database backups and log rotation are separate from storing an artifact.

### Session storage recovery

The Go daemon keeps an installation identity and, after confirmed loss, a `recovery-required` marker separate from PostgreSQL. In Compose these are in the `install-state` volume under `statehome/mpcrm/sessions`. Native installations use `$XDG_STATE_HOME/mpcrm/sessions` or `~/.local/state/mpcrm/sessions`. Give independent native installations separate state homes. Preserve this directory along with database backups. Also preserve the [webhook encryption key](../docs/architecture/GO_WEBHOOKS.md#recovery) in the same installation state home for restores that include subscriptions. On the first upgrade, an existing Compose installation can adopt its intact legacy session table. A new native state directory with an empty database has no evidence of any earlier installation.

If browser IAM returns 503, check the server logs and PostgreSQL connectivity. The monitor retries automatically. A missing notification trigger or owned index can be repaired in place. If the server reports lost or replaced session storage, keep the installation state, stop external writers and restore a verified database containing the original guard and table identity. Do not initialize a blank table or delete the recovery marker to clear the alarm. When the original store returns, the daemon revokes pre-incident sessions, retains their history and resumes browser IAM. The public integration API has a separate credential boundary.

Automated backups, backup selection and importing a logical dump with new PostgreSQL OIDs are not implemented. Restoring deleted rows requires an independent copy. An authorized SQL delete or truncate changes session state and invalidates the cache. The guard cannot infer the operator's intent from those operations. It also cannot prove that a privileged administrator has not rewritten both the data and its evidence. Losing both the database and external installation state removes that evidence.

### Custom files and persistent data

A signed-in administrator can use the [web metadata manager](../docs/architecture/GO_METADATA.md#saving-an-object). Saving publishes object definitions under `./mpcrm-data/custom/metadata/definition/objects/` and [record access policies](../docs/architecture/ACL.md#managing-a-policy) under `./mpcrm-data/custom/metadata/acl/objects/`. Each file belongs to one object. Factory properties with no local change stay inherited. The daemon also needs write access to role and resource ACLs in the instance directory. The [role lifecycle](../docs/architecture/ACL.md#role-templates-creation-and-migration) describes initialization, editing and upgrades.

The private control socket offers the same publication mechanism to a trusted local operator. `mpcrm metadata view` shows available properties and permissions. `mpcrm metadata save <digest> '<object-map-json>'` saves one or more complete instance documents. For example, the object map `{"Note":{"fields":{"body":{"type":"long_text"}}}}` creates a Note object with the default audit fields. `mpcrm metadata status` prints the active digest. After editing files directly on the host, use `mpcrm metadata apply` to validate and publish them. Avoid editing the same files while a save is in progress. A rejected candidate does not become active. A failed installation check keeps the web API offline. See [archive, restore and operator removal of empty definitions](../docs/architecture/GO_METADATA.md#archiving-and-restoring-definitions).

Keep the metadata installation marker under `$XDG_STATE_HOME/mpcrm/metadata` (by default `~/.local/state/mpcrm/metadata`) with the corresponding database. Compose stores it on the installation-state volume. Preserve the custom metadata directory with that database and marker. The database alone cannot restore the ACL files. Keep instance files and secrets out of Git and retain independent backups outside the checkout.

`docker compose down` retains data. **Adding `-v` removes the named volumes, including the databases.** Reuse the same Compose project name to reuse those volumes. Set `COMPOSE_PROJECT_NAME` per checkout if directory names would collide on one Docker host.

Database ports are published only on 127.0.0.1. To avoid collisions, set `POSTGRES_PORT` and `REDIS_PUBLISH_PORT` per checkout, or use `0` for Docker-assigned ports. With default internal ports, `docker compose port db 5432` and `docker compose port redis 6379` show the host addresses. On an empty PostgreSQL volume, initialization creates the database named by `DB_NAME` and makes the login from `DB_USER` its owner. This login authenticates with `DB_PASSWORD` and has no cluster superuser privileges. Rotate its password in PostgreSQL before updating the matching setting.

`mpcrm` is installed in the container PATH. Run `docker compose exec server mpcrm shutdown` to stream graceful application shutdown. Only the server exits. PostgreSQL and Redis stay available. The file repair worker runs in the daemon process.

To check dependency installation from scratch, run `docker compose build --pull --no-cache install`. The build verifies the toolchain version against `go.mod` and compiles the CLI offline after downloading dependencies. The isolated suite `bash scripts/dev/test-go-container.sh` exercises the Compose lifecycle, file persistence and offline Go tests. It uses Python 3 on the test host to check structured output.

## Build and try it

From `mp-backend`, use the Go version in [go.mod](go.mod).

```sh
mkdir -p "$HOME/.local/bin"
go build -o "$HOME/.local/bin/mpcrm" ./cmd
export PATH="$HOME/.local/bin:$PATH"

mpcrm help
mpcrm help echo
mpcrm completion bash
mpcrm status
```

Add the export to your shell profile if needed in new terminals. For a build that stays in the checkout, use `go build -o bin/mpcrm ./cmd` and run `./bin/mpcrm`.

For a native daemon connecting to the Compose databases from the host, override `DB_HOST` and `REDIS_HOST` with `127.0.0.1`, set their ports to the published ports and set `HTTP_ENABLED=true` only if you also want application HTTP on `127.0.0.1:3200`. If Caddy already uses that host port, publish Caddy on another port first or leave native HTTP off. Run `mpcrm start` in one terminal and execute commands in another. Ctrl+C in the first terminal initiates an orderly shutdown. To run in the background:

```sh
mpcrm start -d
mpcrm status
# Only for migration_required, after confirming that the check prints required
mpcrm migrate status
# mpcrm migrate --start
# Continue once the application reports ready
mpcrm echo -t 'report {name}.zip' -n 3 --interval-ms 250
mpcrm --output ndjson echo -t hello -n 1
mpcrm shutdown
```

A successful detached start prints the child PID and log path. If offline `status` says the control interface is unavailable, the instance lock is held. Inspect the daemon log before starting another instance.

Use `--runtime-dir /absolute/path` consistently to address a separate instance. The default is `$XDG_RUNTIME_DIR/mpcrm`, falling back to `mpcrm-<uid>` under the temporary directory. Each instance has a private directory (0700), a socket named `control.sock`, a persistent `daemon.lock`, and an `app.log` for detached startup (0600).

## Following a command and extending a module

Follow [one echo command from main to the console](../docs/ARCHITECTURE.md#following-and-extending-an-operator-command) for the file reading order, command factory, service callback and extension contract.

## Protocol and lifecycle

See [Unix protocol and shutdown](../docs/ARCHITECTURE.md#unix-protocol-and-shutdown) for the versioned request and NDJSON examples, exit codes, stream limits, instance ownership and shutdown guarantees.

## Verification

The [backend workflow](../.github/workflows/go-backend.yml) uses disposable services. See [Go backend checks](../docs/TESTING.md#go-backend-checks) to run its groups locally. To capture a test database for a local reproduction before tearing down your own fixture, run `pg_dump --format=custom --no-owner --file="$HOME/mpcrm-fixture.dump" "$MPCRM_TEST_METADATA_DATABASE_URL"` with a matching client and a URL for that specific test database. Choose a new private output path. The default test URL points at the database used to provision separate test databases. Each test removes its own database at cleanup. Keep dumps outside the checkout.

```sh
gofmt -l .
go vet ./...
go test -count=1 ./...
go test -race -count=1 ./...
go test -v -count=1 ./cmd
```

With `MPCRM_TEST_METADATA_DATABASE_URL` set to a disposable PostgreSQL cluster, `go test -race -count=1 ./internal/migrations ./internal/postgres ./internal/app` also exercises migration integrity, registration, real browser login, metadata publication and record graph transactions. Set `MPCRM_TEST_DRAFT_REDIS_URL` to a disposable Redis URL as well to exercise the record lifecycle through both authenticated HTTP APIs and private creation drafts through the browser API. Include `./internal/core/drafts` for the draft workflow and `./internal/redis` to verify revision checks and expiry against Redis. Each test uses a separate Redis key namespace. The test role needs `CREATEDB`. Each database test creates and removes its own database.

Offline tests cover local commands, the TCP listener and the Unix control protocol. The Compose integration suite also runs `go test -count=1 ./cmd -services` against its fixture databases in an isolated container. With isolated PostgreSQL and Redis, `MPCRM_TEST_SESSION_STORAGE=1 go test -p 1 -count=1 ./internal/app ./internal/postgres ./internal/redis` exercises real persistence, restart recovery, cache expiry and revocation. These tests write fixture sessions. The CLI process tests exercise foreground and detached startup, failed credentials, HTTP bind conflicts, signals, shutdown, migration failure and retry, and a manual pause across process replacement.

## Upgrading record keys

Before starting the first server with [active record keys](../docs/architecture/GO_METADATA.md#composite-uniqueness-in-go), back up the database and accepted metadata together. Check for collection fields with `unique: true` and groups outside the documented bounds. Resolve these definitions explicitly on the previous version before upgrading. No collection interpretation or group removal is inferred. Stop every previous server and worker before applying the physical upgrade. Older writers do not maintain the trash marker and the metadata digest alone cannot distinguish them. Allow time and disk space to rebuild indexes. After the upgrade, run only the new binaries.

Physical version 3 builds [configured lookup and duplicate indexes](../docs/architecture/GO_METADATA.md#object-indexes) at publication, including default email and phone lookups. Allow for index creation under the publication lock even if no field definitions changed. Manager clients write `settings.indexes.fields` and `settings.indexes.groups`. Record clients read the [scoped indexes](../docs/architecture/QUERY_API_GO.md#record-schema-for-editors) in both APIs.
