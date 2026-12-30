# MP CRM Go backend

Use this guide to [install the development stack](#clean-installation), [run a native binary](#build-and-try-it), [pause for a backup](#pausing-for-a-backup) or [troubleshoot installation](#installation-diagnostics). For a standalone image and executable, see the [Go backend preview](../docs/RELEASING.md#go-backend-preview).

The **[operator CLI reference](../docs/architecture/GO_CLI.md)** covers all commands, flags, application states, return values and errors. The same `mpcrm` executable runs the daemon and sends commands over a private Unix socket on Linux or WSL. The daemon owns the HTTP APIs, jobs, session monitor and data connections. The control socket remains available during manual maintenance.

## Choosing an API

| Client | Starting point | Working with records |
| --- | --- | --- |
| Browser | Use a [session](../docs/architecture/AUTHENTICATION.md#browser-sign-in) under `/api/web`. Generate the [browser OpenAPI document](../docs/architecture/API.md) locally. | Load an [editor schema or layout](../docs/architecture/LAYOUTS.md#loading-an-editor), keep a [creation draft](../docs/architecture/RECORDS.md#editing-a-server-side-draft) or subscribe to [live values](../docs/architecture/LIVE_UPDATES.md#live-pages) for saved records. |
| Integration | Use a dedicated API user and bearer key under `/api/v1`. Request [OpenAPI for the key](../docs/architecture/GO_OPENAPI.md). | Submit a [record graph](../docs/architecture/RECORDS.md#saving-a-draft-graph) directly, [upsert by unique key](../docs/architecture/RECORDS.md#integration-intake) or receive [signed webhooks](../docs/architecture/GO_WEBHOOKS.md) configured through the browser API. |

Both APIs support [record queries](../docs/architecture/QUERY_API_GO.md) and [versioned edits](../docs/architecture/RECORDS.md#go-record-api). The server checks [permissions](../docs/architecture/ACL.md) for each operation. Follow the [architecture guide](../docs/ARCHITECTURE.md#go-core-and-adapters) to find the Go package responsible for each contract.

## Development container

The development stack requires Linux or WSL, Bash, GNU core utilities, Docker Engine and Docker Compose v2.24.4 or newer. The first build needs access to Docker Hub, the Go module proxy/checksum service and the npm registry. Go, Node.js, PostgreSQL, Redis and Caddy come from versioned official images. Docker downloads the Go modules in `go.mod` and verifies them against `go.sum`. No host Go, Python, Node.js or database installation is required.

### Clean installation

Use a fresh checkout with only the tracked placeholders under `mpcrm-data`. Set a unique `COMPOSE_PROJECT_NAME` in the root `.env` for this installation. The name scopes Docker volumes and networks. The bind mount belongs to the checkout, so changing only the project name still reuses the same host files. Keep any existing installation and its data together.

From the **repository root**, copy [`.env.example`](../.env.example) to `.env` only if you do not already have one. Add `COMPOSE_PROJECT_NAME` if absent. Set `DB_PASSWORD` and `REDIS_PASSWORD` to private, nonempty values, and restrict file access with `chmod 600 .env`. Compose reads this root file. Each data service receives only its own connection settings. There is no module-local dotenv file or copy of the secrets in the image.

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

Use `docker compose logs install` for the latest installation report and `docker compose ps -a` for the exit status. The `server` container starts the daemon. The [installer](../deploy/go-dev/entrypoint.sh) checks its state over a shared private socket. It calls `mpcrm migrate status` only in `migration_required` and `mpcrm migrate --start` only after a `required` response. It leaves a manual pause in place.

The installer checks the anonymous session endpoint through the proxy, probes the daemon's PostgreSQL and Redis connections and reads the active metadata digest before recording success. On first installation it also requests a storage report. An unavailable storage report is a warning.

Check the [readiness sequence](../docs/ARCHITECTURE.md#installation-readiness-and-development-builds) before investigating a timeout. If the server has yet to acknowledge the revision, inspect `docker compose logs db redis server`. If Go is ready but the HTTP check fails, inspect `docker compose logs proxy web server`. HTTP 401 on the anonymous session probe is expected.

For manual checks, run `docker compose exec -T server mpcrm` followed by a command from the table.

| Command | What it establishes |
| --- | --- |
| `--output ndjson status` | Look for `applicationState` equal to `ready`. The client can report an offline state successfully. |
| `postgres status` and `redis status` | Live checks through the daemon's own clients. |
| `metadata status` | Active catalog digest. This command makes no changes. |
| `storage status` | Inspect the primary and optional replica for each purpose. Review reachability, health and pending copies even when the report command succeeds. |
| `jobs status` | Counts by group and age of the oldest queued job. These counters do not establish that a specific job ran successfully. |

### Migrations and maintenance

Run commands as the daemon's OS account using the same runtime directory. In Compose, prefix each command with `docker compose exec -T server`. Start with `mpcrm status` and use the [state table](../docs/architecture/GO_CLI.md#application-states) to choose the next action.

- In `migration_required`, run `mpcrm migrate status`. If the check reports `required`, run `mpcrm migrate --start`. Verify `ready`.
- In `migration_failed`, check the reported stage and server logs. Correct the cause before retrying. In `start_pending`, use `mpcrm maintenance leave` to activate the migrated installation.
- On a running installation, use `mpcrm maintenance enter` before applying changes. Run `mpcrm migrate` without `--start` while paused. Check the result before `mpcrm maintenance leave`.

If the development installer stopped, rerun `bash scripts/dev/test-up.sh` after recovery. Wait for `docker compose wait install` to complete successfully. See [migration and maintenance](../docs/architecture/GO_CLI.md#migration-and-maintenance) for retry behavior and cache clearing.

#### Pausing for a backup

For a standard Compose installation, use the [host backup CLI](../docs/OPERATIONS.md#backup-and-recovery) to manage the pause, create a physical copy and verify an isolated recovery. The backup excludes storage contents. For manual maintenance use the following steps.

1. Run `mpcrm maintenance enter`. Wait for exit code 0 and `applicationState=maintenance` in `mpcrm --output ndjson status`. If the command disconnects, check status and repeat `enter` to confirm. Never start a copy during `draining` or `maintenance_failed`, on an error or while the socket is unavailable.
2. Keep the pause in place for the whole copy. Both reads and writes through this daemon stop. Its workers and data connections are closed. PostgreSQL, Redis and other writers are outside this command's control. Coordinate all independent writers. Preserve the private state, custom metadata, database and drafts in Redis. See [session storage recovery](#session-storage-recovery) for restore limitations.
3. During the copy use only `mpcrm status`. The CLI remains available after a restart with the same state directory. A failed healthcheck is expected while paused. After the copy run `mpcrm maintenance leave` and confirm `ready` and both connection probes.

Commands such as `mpcrm migrate status` and `mpcrm cache clear` can open temporary connections. Keep those actions outside the copy window.

### Development rebuilds

After editing Go code or container scripts, run `bash scripts/dev/test-up.sh --build` and wait for `docker compose wait install`. A restart alone reuses the installed image. The installer requests compatible [metadata migrations](../docs/architecture/GO_METADATA.md#physical-storage-and-publication) through the CLI.

The development installer rejects a return to a retired revision. Compose may stop the running server during replacement. If the update fails before the installer records success, review the logs, correct the cause and rebuild. There is no automatic rollback.

### Server configuration and HTTP

A native daemon started in the checkout root or `mp-backend` discovers the root `.env`. Elsewhere, export the settings or set `MPCRM_ENV_FILE` to the desired file. Process environment values take precedence. Restart the daemon after changing its configuration. Leaving maintenance reuses the settings already loaded. The [Go configuration contract](../docs/ARCHITECTURE.md#go-process-and-service-ownership) defines lookup, validation and precedence.

#### Environment variables

Administrators can search [Environment variables](../docs/ARCHITECTURE.md#installation-variables) in **Administration → System**. The table shows the application settings below, including defaults for optional inputs. Compose supplies the installation file as process environment. The operator manages [Compose settings](#compose-settings) separately.

For OAuth, enter only the values you want to change and select **Save**. A blank input keeps the current setting. Choose **Use original source** to stage a reset. An OAuth-only save updates the active client immediately. When other edits require a restart, the OAuth settings take effect with them. A replacement takes precedence over the process and file values. Reset restores their normal precedence. Neither operation edits `.env`. The status reports whether both credentials are present. The form never displays a stored secret.

For [PostgreSQL and Redis](../docs/OPERATIONS.md#changing-data-connections), enter any combination of connection settings, including a single password. **Save** checks the proposal before restarting CRM. **Use original source** resets a single setting. These changes affect CRM clients only. Prepare the target and its credentials separately.

For direct workflow requests, enter the allowed HTTPS origins in `WORKFLOW_HTTP_ORIGINS` or select **Disable direct requests**. **Use original source** removes an override. Save checks the full batch and restarts CRM services. Leave the page open for the result. If CRM cannot start, check [installation diagnostics](../docs/OPERATIONS.md#installation-diagnostics).

Set or reset the optional upload, session and sign-in limits in the same table. **Save** checks all edits and restarts CRM services when required. The reserved idle threshold alone needs no restart. The new limits apply to new uploads, new sessions and subsequent sign-in failures. Existing files, sessions and active restrictions keep their original policies. Empty limit values in the process or file are invalid. For `HTTP_TRUSTED_PROXY`, [prepare the forwarding route](../docs/architecture/AUTHENTICATION.md#client-address-behind-a-proxy) first.

Rows marked **Installation operator only** are read-only. Select the environment file, private state, control socket, certificate paths, local storage, metadata, HTTP listener and default public route at startup. Prepare compatible files, volumes and permissions before moving any directory. Use `HTTP_TRUSTED_ORIGIN` in CRM to change the effective browser origin without changing the deployed route.

| Setting | Meaning |
| --- | --- |
| `MPCRM_ENV_FILE` | Path to a native dotenv file. If unset, use checkout discovery as described above. |
| `XDG_STATE_HOME` | Absolute base directory for private [installation state](../docs/architecture/GO_STORAGE.md#installation-and-backup). Defaults to `~/.local/state`. |
| `XDG_RUNTIME_DIR` | Absolute base for the [operator socket](../docs/architecture/GO_CLI.md). Without an explicit runtime directory or this variable, use a private per-user directory under the system temporary directory. |
| `SSL_CERT_FILE`, `SSL_CERT_DIR` | CA bundle path and colon-separated CA directories passed to [storage adapters](../docs/architecture/STORAGE_ADAPTERS.md). System trust applies by default. |
| `DB_HOST`, `DB_PORT` | PostgreSQL endpoint, defaults to `db:5432` |
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Required database and login |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | Redis endpoint defaults to `redis:6379`. The password is required |
| `MP_CRM_HOST` | Hostname for the default trusted browser origin. Defaults to `localhost`. Supply only the host, without scheme, port or path. An explicit `HTTP_TRUSTED_ORIGIN` takes precedence. |
| `HTTP_PORT` | Port for the default trusted browser origin, normally `3200`. An explicit `HTTP_TRUSTED_ORIGIN` takes precedence and is required for browser mutations if the port is `0`. |
| `HTTP_HOST` | Go HTTP bind address. Native default `127.0.0.1`, development container `0.0.0.0`. Go listens on port `3200` independently of `HTTP_PORT`. |
| `STORAGE_DIR` | Absolute [local storage path](../docs/architecture/GO_STORAGE.md#installation-and-backup). Compose uses `/data/mpcrm/storage`. |
| `MP_EXPRESSION_MAX_HOPS` | Optional number of relationship hops in [expression paths](../docs/architecture/CALCULATIONS.md#relationship-depth), whole number 0–2147483647, default `2`. After restart, the deepest active saved path raises the effective limit if needed. |
| `MAX_UPLOAD_SIZE_MIB` | Optional [file upload limit](../docs/architecture/GO_STORAGE.md#integration-api) in whole MiB (1–8589934591), default `200`. Applies to new files only. |
| `METADATA_DIR` | Optional instance metadata directory. Set an explicit existing path to override discovery. Compose uses `/data/mpcrm/custom/metadata`, a native checkout uses `mpcrm-data/custom/metadata` and a standalone process uses a private custom metadata directory under its installation state. |
| `SESSION_TTL_MINUTES` | Whole minutes (1–153722867), default `1440`. Determines the lifetime of newly issued sessions. |
| `SESSION_IDLE_MINUTES` | Whole minutes (0–153722867), default `60`. Reserved for future use. It does not expire or lock sessions today. |
| `SESSION_SLIDING_EXPIRATION` | `true` (default) or `false`. A sliding session renews from its latest activity. A fixed session expires relative to issuance. |
| `MP_KANBAN_IN_REQUIRED` | Optional boolean, `true` by default. Checks [required fields](../docs/architecture/GO_PRESENTATION.md#required-fields) on creation and entry, including existing pipeline stage requirements. Set `false` to hide and suspend this group. |
| `MP_KANBAN_OUT_REQUIRED` | Optional boolean, `false` by default. Set `true` to edit and check required fields when leaving a column or stage. Both switches retain saved lists. Route requirements, task outcomes and field rules remain active. |
| `MP_KANBAN_IN_COND` | Optional boolean, `true` by default. Checks [entry conditions](../docs/architecture/GO_PRESENTATION.md#column-conditions) on creation and every arrival at a value or stage. Set `false` to hide and suspend them. |
| `MP_KANBAN_OUT_COND` | Optional boolean, `false` by default. Set `true` to show and check exit conditions on leaving a value or stage, including previously saved pipeline stage conditions. |
| `MP_KANBAN_IN_AUTO` | Optional boolean, `true` by default. Set `false` to hide and suspend [entry automations](../docs/architecture/GO_WORKFLOWS.md#column-automations), including on creation. |
| `MP_KANBAN_OUT_AUTO` | Optional boolean, `false` by default. Set `true` to show and run exit automations when leaving a column. Both switches retain saved bindings and leave [pipeline transition automations](../docs/architecture/GO_PIPELINES.md#transition-rules) and independent triggers enabled. |
| `MP_KANBAN_TRANS` | Optional boolean, `false` by default. Set `true` to edit and enforce [allowed transitions](../docs/architecture/GO_PRESENTATION.md#allowed-transitions) on single-select and task boards. Set `false` to suspend these restrictions while keeping the configuration. Pipeline transitions and task constraints always apply. |
| `HTTP_ENABLED` | Native Go daemon HTTP switch, defaults to false. The Compose server sets it to true |
| `HTTP_TRUSTED_ORIGIN` | Optional exact public origin for browser mutations, for example `https://crm.example.com` behind TLS termination. Defaults to HTTP with `MP_CRM_HOST` and `HTTP_PORT`. Replacing or resetting this value in CRM requires [administrator sign-in](../docs/OPERATIONS.md#browser-access-and-proxies) when the effective origin changes. |
| `HTTP_TRUSTED_PROXY` | Optional immediate proxy allowed to supply a verified client IP. The native default is the direct peer and Compose uses Caddy. See [proxy configuration](../docs/architecture/AUTHENTICATION.md#client-address-behind-a-proxy). |
| `WORKFLOW_HTTP_ORIGINS` | Optional comma-separated list of exact HTTPS origins for [direct workflow requests](../docs/architecture/GO_WEBHOOKS.md#direct-workflow-requests) and [standalone outgoing webhooks](../docs/architecture/GO_WEBHOOKS.md#standalone-rules). Use lowercase DNS names without a port, path, credentials or trailing slash. Empty or unset disables direct requests. Invalid entries prevent startup. |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | Optional [Google Drive sign-in](../docs/architecture/STORAGE_ADAPTERS.md#google-sign-in) application identifier and secret. Each accepts 1–1024 printable ASCII characters without spaces. Both default to empty. An empty or missing value disables the shared OAuth client. |
| `YANDEX_OAUTH_CLIENT_ID`, `YANDEX_OAUTH_CLIENT_SECRET` | Optional Yandex OAuth application identifier and secret. Each accepts 1–1024 printable ASCII characters without spaces. Both default to empty. An empty or missing value disables the shared OAuth client. |
| `LOGIN_ACCOUNT_ATTEMPTS`, `LOGIN_IP_INITIAL_ATTEMPTS`, `LOGIN_IP_AFTER_HOUR_ATTEMPTS`, `LOGIN_IP_AFTER_DAY_ATTEMPTS` | Optional thresholds in consecutive failed sign-ins (1–2147483647 each). See [defaults, escalation and reset](../docs/architecture/AUTHENTICATION.md#password-sign-in-limits-in-go). |

For example, adding just `SESSION_SLIDING_EXPIRATION=false` uses the default one-day lifetime measured from sign-in. Existing sessions keep the policy under which they were issued. See [session storage and renewal](../docs/ARCHITECTURE.md#durable-browser-sessions) for minute rounding and cache recovery.

The seven Kanban switches accept only lowercase `true` and `false`. Omit a setting to use its default. Administrators can override individual switches under **System → Environment variables**. Changes take effect after the [checked restart](../docs/ARCHITECTURE.md#installation-variables). A disabled feature keeps its configuration, hides its controls and skips the corresponding rule lookup, check or workflow launch during record changes. Publication still validates the complete metadata. Independent field rules, task constraints and the rules of each pipeline transition remain active.

**Upgrading with stage exit conditions.** Set `MP_KANBAN_OUT_COND=true` in the server environment [before starting the upgraded server](../deploy/INSTALL.md#preserve-pipeline-exit-conditions) to preserve enforcement from the first write. Re-enabling a rule later affects future writes only. For [ZIP v1 imports](../docs/architecture/GO_LEGACY_IMPORT.md#pipeline-stages-and-transitions), check `MP_KANBAN_OUT_REQUIRED` separately.

#### Compose settings

The following inputs are used only by Compose and the installer. CRM omits them from application settings and saved replacements. The shipped proxy also uses `MP_CRM_HOST` and `HTTP_PORT` from the operator configuration. Changing the trusted origin in CRM does not publish a port or reconfigure the proxy.

| Setting | Meaning |
| --- | --- |
| `COMPOSE_PROJECT_NAME` | Required by the shipped stacks. Choose a unique project name per installation. |
| `COMPOSE_FILE` | Compose manifest path. Source installations select `compose.yaml`. Otherwise Compose uses its normal discovery rules. |
| `MP_CRM_IMAGE_REPOSITORY`, `MP_CRM_IMAGE_TAG` | Production image repository and tag. Both come from the release or source installer. No fallback. |
| `POSTGRES_PORT`, `REDIS_PUBLISH_PORT` | Optional host port overrides for development. They leave the internal service ports unchanged. |

The default Compose endpoint is `http://localhost:3200`. Use the [web IAM contract](../docs/ARCHITECTURE.md#browser-and-integration-api-contracts) for first registration and login. The System user has no login and leaves the first administrator slot open. Anonymous `GET /api/web/iam/auth` changes from `setup_required` to `login_required` after registration.

Authorized operators issue integration keys through the web API. A human administrator assigns roles to API users. Configure [object permissions](../docs/architecture/ACL.md) for ordinary users and keys. See the [record API](../docs/architecture/RECORDS.md#go-record-api) for draft IDs, atomic saves and link operations.

### Background jobs

See [background jobs](../docs/architecture/GO_JOBS.md) for queue groups, cron and recovery, and the [web API](../docs/architecture/GO_JOBS_API.md) for administration and running bulk imports and exports. The daemon runs jobs in its own process. Use `mpcrm jobs status` for a summary or `mpcrm jobs status bulk` for mass operations.

### File storage

See the [file storage guide](../docs/architecture/GO_STORAGE.md) for upload and download, administrator endpoints, adapter settings and disaster recovery. Run `mpcrm storage status` to inspect all assignments and `mpcrm storage status logs` to inspect one. Automated database backups and log rotation are separate from storing an artifact.

### Session storage recovery

The Go daemon keeps an installation identity and, after confirmed loss, a `recovery-required` marker separate from PostgreSQL. In Compose these are in the `install-state` volume under `statehome/mpcrm/sessions`. Native installations use `$XDG_STATE_HOME/mpcrm/sessions` or `~/.local/state/mpcrm/sessions`. Give independent native installations separate state homes. Preserve this directory along with database backups. Also preserve the [webhook encryption key](../docs/architecture/GO_WEBHOOKS.md#recovery) in the same installation state home for restores that include outgoing rules or subscriptions. A new native state directory with an empty database has no evidence of any earlier installation.

If browser IAM returns 503, check the server logs and PostgreSQL connectivity. The monitor retries automatically. A missing notification trigger or owned index can be repaired in place. If the server reports lost or replaced session storage, keep the installation state, stop external writers and restore a verified database containing the original guard and table identity. Do not initialize a blank table or delete the recovery marker to clear the alarm. When the original store returns, the daemon revokes pre-incident sessions, retains their history and resumes browser IAM. The public integration API has a separate credential boundary.

[Isolated recovery](../docs/OPERATIONS.md#recover-to-a-new-installation) preserves PostgreSQL object identifiers and marks browser sessions for revocation. A logical dump with new PostgreSQL OIDs is unsupported. Restoring deleted rows requires an independent copy. An authorized SQL delete or truncate changes session state and invalidates the cache. The guard cannot infer the operator's intent from those operations. It also cannot prove that a privileged administrator has not rewritten both the data and its evidence. Losing both the database and external installation state removes that evidence.

### Custom files and persistent data

A signed-in administrator can use the [web metadata manager](../docs/architecture/GO_METADATA.md#saving-an-object). Saving publishes object definitions under `./mpcrm-data/custom/metadata/definition/objects/` and [record access policies](../docs/architecture/ACL.md#managing-a-policy) under `./mpcrm-data/custom/metadata/acl/objects/`. Each file belongs to one object. Factory properties with no local change stay inherited. The daemon also needs write access to role and resource ACLs in the instance directory. The [role lifecycle](../docs/architecture/ACL.md#role-templates-creation-and-migration) describes initialization, editing and upgrades.

The [metadata commands](../docs/architecture/GO_CLI.md#metadata) let a trusted local operator inspect and publish definitions. Avoid editing files during a manager save. After an intentional file edit on a running installation, use `mpcrm metadata apply`. If pending changes block startup, follow the [migration procedure](#migrations-and-maintenance).

Keep the metadata installation marker under `$XDG_STATE_HOME/mpcrm/metadata` (by default `~/.local/state/mpcrm/metadata`) with the corresponding database. Compose stores it on the installation-state volume. Preserve the custom metadata directory with that database and marker. Preserve the complete installation state, including the keys in `filestore` and `webhooks`. A SQL dump alone cannot restore the installation. Keep instance files and secrets out of Git and retain independent backups outside the checkout.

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

Configure a dedicated PostgreSQL database and Redis service. Use separate private state, metadata and local storage for each installation. For local services set `DB_HOST` and `REDIS_HOST` to `127.0.0.1` and supply their listening ports and credentials. Avoid running two daemons against the same installation. Set `HTTP_ENABLED=true` to serve the APIs on `127.0.0.1:3200`. HTTP is off by default for a native process.

Run `mpcrm start` in the foreground and issue commands in another terminal. Ctrl+C starts an orderly shutdown. To run in the background instead, use the following commands.

```sh
mpcrm start -d
mpcrm status
```

Detached startup confirms that the control socket answered. The application can still require migration or be paused. Follow [migrations and maintenance](#migrations-and-maintenance) if needed. Once `status` shows `ready`, check connectivity and try streaming a response.

```sh
mpcrm postgres status
mpcrm redis status
mpcrm --output ndjson echo -t hello -n 1
mpcrm shutdown
```

The [CLI reference](../docs/architecture/GO_CLI.md#global-options) explains runtime directory selection, log paths and how to address the same instance from another terminal.

## Following a command and extending a module

Follow [one echo command from main to the console](../docs/ARCHITECTURE.md#following-and-extending-an-operator-command) for the file reading order, command factory, service callback and extension contract.

## Protocol and lifecycle

Use [output and exit codes](../docs/architecture/GO_CLI.md#output-and-exit-codes) for scripts. See [Unix protocol and shutdown](../docs/ARCHITECTURE.md#unix-protocol-and-shutdown) for the transport contract, instance ownership and shutdown guarantees.

## Verification

The [shared test groups](../.github/workflows/check-suites.yml) use disposable services. See [Go backend checks](../docs/TESTING.md#go-backend-checks) to run its groups locally. Keep any diagnostic dumps outside the checkout. Use a disposable PostgreSQL cluster and separate Redis instance for integration checks.

```sh
gofmt -l .
go vet ./...
go test -count=1 ./...
go test -race -count=1 ./...
go test -v -count=1 ./cmd
```

With `MPCRM_TEST_METADATA_DATABASE_URL` set to a disposable PostgreSQL cluster, tests create and drop their own databases. The test role needs `CREATEDB`. Set `MPCRM_TEST_DRAFT_REDIS_URL` to a disposable Redis URL for draft and HTTP lifecycle checks.

For session persistence, expiry, revocation and restart recovery, prefer the [isolated Go test groups](../docs/TESTING.md#go-backend-checks). They configure disposable services for the session tests as well as the record tests.

For a manual run, the session tests call the [application configuration loader](internal/config/config.go). The two test URLs above leave the session connections unchanged. Set `MPCRM_ENV_FILE` to a separate test file and verify that the effective `DB_*` and `REDIS_*` settings point exclusively to disposable services. Exported variables take precedence over the file. Only then run `MPCRM_TEST_SESSION_STORAGE=1 go test -p 1 -count=1 ./internal/app ./internal/postgres ./internal/redis`.

The [Compose suite](../scripts/dev/test-go-container.sh) also exercises foreground and detached startup, failed credentials, HTTP bind conflicts, signals, shutdown, migration failure and retry, and manual maintenance across process replacement.

## Upgrading record keys

Before changing [active record keys](../docs/architecture/GO_METADATA.md#composite-uniqueness-in-go), [pause the application](#pausing-for-a-backup), stop independent writers and back up the database, metadata and installation state together. Check for collection fields with `unique: true` and groups outside the documented bounds. Resolve incompatible definitions explicitly. Schema changes can rebuild indexes even when the effective metadata digest is unchanged. Allow for the required time and disk space.

Physical version 3 builds [configured lookup and duplicate indexes](../docs/architecture/GO_METADATA.md#object-indexes) at publication, including default email and phone lookups. Allow for index creation under the publication lock even if no field definitions changed. Manager clients write `settings.indexes.fields` and `settings.indexes.groups`. Record clients read the [scoped indexes](../docs/architecture/QUERY_API_GO.md#record-schema-for-editors) in both APIs.
