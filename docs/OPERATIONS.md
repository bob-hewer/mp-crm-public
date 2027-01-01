# Operating MP CRM

## Installation and topology

The [application archive](../deploy/INSTALL.md#install-the-application-archive) contains a separate [production Compose file](../deploy/go-production/compose.yaml). Its `proxy` serves the compiled client and forwards the API to `server`. Only the loopback proxy port is published. The [production data directories](../deploy/INSTALL.md#install-the-application-archive) belong to one installation. Older packages can [move their named volumes](../deploy/INSTALL.md#move-existing-docker-volumes-into-data) separately from image updates. The [interactive installer](../deploy/INSTALL.md#interactive-installation) prepares the environment and Compose file. Starting Compose directly also runs the one-shot `install` service. It initializes the application before the proxy starts. Check `docker compose ps -a` for exit code 0 and `docker compose logs install server` for errors. The [backup procedure](#backup-and-recovery) excludes file storage contents, which require an independent copy. Check the [supported upgrade and recovery paths](#updating-and-rolling-back) before changing images. Backups must be scheduled separately.

### Development topology

The [development Compose project](../docker-compose.yaml) runs the Go backend and the React development client on one machine. The [Linux amd64 preview](../deploy/INSTALL.md) runs only the Go backend. These are development and verification environments. A public deployment package, automatic upgrades and scheduled backups are outside the current preview.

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

Keep the installation private until registration is complete. There is no preconfigured administrator. Open the configured browser URL (default `http://localhost:3200` for development). On an empty installation the [React client](architecture/CLIENT_RUNTIME.md#entry-and-navigation) opens `/register`. Enter your full name, email address, username and password. Select **Remember me** if you want to keep the session across browser restarts. Submit once. The client signs you in and opens the workspace.

If the account was created but automatic sign-in failed, go to `/login` and use the username or email address and the password you just chose. Do not register again. If the client asks you to retry the session check, that action only checks the current session.

The [registration handler](../mp-backend/internal/api/web/register.go) also serves clients of the backend-only preview. Before registration, `GET /api/web/iam/auth` reports `setup_required` and `GET /api/web/iam/register` returns `firstAdminAvailable: true`. Send `POST /api/web/iam/register` with the configured `Origin`, `Content-Type: application/json` and the [registration payload](architecture/IDENTITY.md#first-administrator). Omit `invitationKey` for the first administrator. HTTP 201 creates the account. The next anonymous auth check reports `login_required`. Registration does not issue a session. Further accounts require invitations. See [authentication](architecture/AUTHENTICATION.md).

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

For [changes that restart CRM](ARCHITECTURE.md#installation-variables), keep the settings tab open. If the API remains offline, run `docker compose exec -T server mpcrm --output ndjson status`. Check the [application state](architecture/GO_CLI.md#application-states), restart result and any recovery failure. For `start_pending`, restore the missing service or resource, then run `docker compose exec -T server mpcrm maintenance leave`. A lost browser connection alone requires no restart. Never restore or activate `settings/trial`.

### Inspecting resource use

From the checkout and environment of the running project, use `docker compose stats --no-stream` for one sample, or `docker compose stats` for a continuous view. Check the names against `docker compose ps`. The installer normally exits and consumes no memory after setup. In development the `web` service runs Vite and the `server` image includes the Go toolchain. A standalone preview has a compiled server and no frontend service.

Read CPU percentages per logical processor. A multithreaded service can exceed 100%. The memory limit column can show the same host limit on several services. Do not sum those limits. Inspect usage at the same instant, then compare it with a quiet period. Container totals exclude the host, Docker daemon and local browser. For repeatable throughput, latency and resource measurements on a temporary backend use the [table benchmark](TESTING.md#concurrent-browser-table-benchmark).

### Browser access and proxies

The [development proxy](../deploy/go-dev/Caddyfile) listens over HTTP. Compose publishes it on `127.0.0.1` at `HTTP_PORT`. Use the configured `MP_CRM_HOST` without scheme, port or path. The default trusted browser origin is built from that hostname and port. With `HTTP_PORT=0` an explicit `HTTP_TRUSTED_ORIGIN` is needed for browser mutations. Supply the precise origin, including scheme and any non-default port, when the public address differs.

The Go listener uses port 3200 inside the container. Native HTTP defaults to disabled and uses `127.0.0.1:3200` when enabled with the default host. Compose sets `HTTP_TRUSTED_PROXY=proxy` and Caddy replaces incoming forwarded client addresses. For a separate proxy, configure only the immediate trusted peer and ensure that it supplies the verified client address. Keep the backend and control socket private. See the [service settings](../mp-backend/README.md#environment-variables).

Before changing `HTTP_TRUSTED_ORIGIN` in **Administration → System → Environment variables**, prepare the new public route to this installation, including TLS if needed. Preserve the public `Host` header and any non-default port. Keep the previous route available for progress and recovery. Check that the client opens on the new route. CRM only changes its trusted browser origin. It leaves the installation file, published ports and proxy configuration untouched.

Enter the full origin without a trailing slash or path, or select **Use original source**. Select **Save**. If the effective address changes, ordinary API traffic and workers pause until confirmation. Check the destination, follow the link and sign in with an administrator account. Even a return to a previously used address requires a fresh sign-in. The new session opens **Environment variables** with the accepted settings.

If the tab closes, check [`mpcrm status`](architecture/GO_CLI.md#status). In `awaiting_address_login`, open `settingsLoginOrigin` and sign in. There is no automatic timeout. To abandon an unconfirmed address when the route cannot be used, restart the daemon. It starts the accepted version and reports the attempt as `interrupted`. An interrupted attempt restores the previous CRM settings, including any connection changes saved with the address.

## External services

### PostgreSQL

The development service initializes `DB_NAME` with `DB_USER` as its owner on an empty volume. The application login has no cluster superuser privileges. Editing `.env` alone cannot rotate a password already stored in PostgreSQL. Coordinate database credentials and service configuration. The default internal port is 5432. For a Docker-assigned host port use `docker compose port db 5432`.

### Redis

The bundled service authenticates with `REDIS_PASSWORD` and uses append-only persistence with an every-second sync policy. The default internal port is 6379. Use `docker compose port redis 6379` to find the loopback mapping. Redis contains draft data in addition to reconstructible caches. Preserve its data as part of the installation.

### Changing data connections

Prepare the target services on a trusted network reachable from the CRM server. PostgreSQL must have compatible metadata and schema, the same [session guard](ARCHITECTURE.md#durable-browser-sessions) and the current administrator session and permissions. Check data currency and coordinate independent writers before switching. Preserve Redis drafts separately. The draft namespace includes the PostgreSQL host, port and database name, so changing any of these can make earlier drafts unavailable.

Under **Administration → System → Environment variables**, enter only the [connection settings](../mp-backend/README.md#environment-variables) that should change. A new host will receive the credentials selected for that service. Use a replacement password if the target requires it. Select **Save** and wait for the result. The check and restart use the entire proposed configuration. CRM never copies data or changes service accounts or passwords. A failed launch restores the previous settings. Keep both services available until the result is confirmed.

Check `mpcrm status`, `mpcrm postgres status` and `mpcrm redis status` in the server container. Compose still starts and checks its bundled services. Their health indicators describe only those containers. The daemon and the installer use the accepted endpoints. Older Compose files can still require healthy bundled services at startup. Keep their local volumes intact.

### Attachment storage

The local store is `data/storage/` in current production deployments and `mpcrm-data/storage/` in development. Preserve its hidden volume marker and the full directory contents. Check assignments with `mpcrm storage status`. Account for all configured providers, replicas and staging space. The [storage guide](architecture/GO_STORAGE.md#installation-and-backup) covers credential encryption, volume binding, provider roots and repair. A backup storage assignment stores artifacts. It does not schedule or create database backups.

## Transfer a system

Use this procedure for a preset, a fresh installation or a deliberate replacement. For selected changes, use the [selective configuration procedure](architecture/RECORD_EXCHANGE.md#export-a-selection). Keep an independent [backup](#backup-and-recovery) of a populated destination. Importing a complete system replaces accounts as well as data.

1. Install the same CRM release on the receiving host. Sign in with a human administrator on each installation. Configure the receiving file store if the source has attachments. Let running jobs finish and avoid edits during transfer.
2. In **Administration → Data transfer → Export**, select the full system and enter a new package password. Store it separately from the downloaded file and confirm you have credentials for a source administrator. Check [limits and host-specific resources](architecture/RECORD_EXCHANGE.md#encrypted-system-transfer) before moving the file.
3. In **Import** on the destination choose the encrypted JSON and enter its password. Start the transfer. If the review identifies losses, inspect their counts and details. Cancel to keep the destination unchanged, confirm replacement, or open differences to retain specific items. If dependencies are missing, resolve the named problem before repeating. A changed destination requires a fresh review.
4. Sign in with a restored administrator. Verify the relevant users and permissions, a linked record, its discussion and downloaded attachments. Check automation publications and external destinations before resuming ordinary work. If the final response was lost, check sign-in and the restored data before retrying. A new preview compares the current state with the package.

## Backup and recovery

The [host CLI](../deploy/go-backup.py) captures one Go Compose installation. **It excludes all file storage.** PostgreSQL retains the file catalog, bindings, checksums, encrypted provider settings and repair jobs. The backup includes no local or remote provider content, hidden provider markers, replicas, attachments, images, thumbnails, temporary uploads, log files or stored backup files. Arrange independent recovery of the file stores. A [configuration or record transfer](architecture/RECORD_EXCHANGE.md) has a different scope.

### Create and verify a backup

Use Linux or WSL with Python 3.10+, Bash and access to the local Docker Engine and Compose. Run the commands from the current checkout or the unpacked deployment or executable archive. Use the current `deploy/go-backup.py` for database-backed catalogs. The tool also reads and creates the earlier file-based format for older releases. Keep the helper scripts in their original relative locations. The CRM containers need no access to the Docker socket. Use a private, trusted directory outside the installation on a filesystem with enough space for uncompressed copies and temporary recovery volumes.

Use the standard [production](../deploy/go-production/compose.yaml), development or [Go preview](../scripts/ci/go-production.compose.yaml) layout with dedicated PostgreSQL 19 and Redis 8 services. The tool supports production data directories and older project-owned volumes. It preserves the server environment setting `MP_EXPRESSION_MAX_HOPS` even when a separate settings file overrides other values. The tool rejects external databases and unsupported installation paths. It checks the [daemon’s active selection](architecture/GO_CLI.md#status) before maintenance and again before copying. If either endpoint or the database name differs from the dedicated services, arrange a separate backup of the selected PostgreSQL and Redis data. This also applies to custom aliases. Do not share either data service. Exclude independent writers, filesystem edits and competing operator commands throughout capture. Schedule downtime for application traffic, workers and both database services. Keep the exact server, PostgreSQL and Redis images available locally by image ID for verification and recovery.

```sh
python3 -I deploy/go-backup.py create --project my-crm /private/backup-001 --secrets /vault/keys-001
python3 -I deploy/go-backup.py verify /private/backup-001 --secrets /vault/keys-001
```

Choose a **new path** for each backup. The command enters maintenance, stops the two data services, copies their physical files and selected private state, then restarts the services. A source previously in maintenance remains paused. A ready source resumes before the recovery drill. If interrupted, check the source containers and `mpcrm status` before retrying. Start any stopped database service first and resolve startup errors before resuming the source. Never rely on a partial directory or a failed command as evidence of recoverability.

The private directory contains a versioned manifest, SHA-256 checksums, database archives and the following installation state.

- PostgreSQL keeps its original object identifiers, installation identity, record and relation data, queues, workflow waits, named actions, accepted launch settings, history, file references, catalog and access rules. Restoring a logical dump with new table OIDs is unsupported.
- Redis keeps its persistent dataset, including draft data and command receipts. The restored database hostname, port and name preserve the [draft namespace](../mp-backend/internal/redis/draft_store.go). Original expiration deadlines continue to apply.
- The state archive preserves installation and maintenance markers, session identity, credential encryption keys and volume binding. Development installations also include the revision history. The tool checks the catalog revision against the accepted database schema before stopping the data services. A database-backed catalog uses `mpcrm-go-compose-v2`. Only `metadata/installed` and `metadata/maintenance` are selected from the metadata state directory. A file-based installation uses `mpcrm-go-compose-v1`, including its journals and working sources in `state.tar` or, for development, `custom.tar`.
- For [installation variable replacements](ARCHITECTURE.md#installation-variables), the daemon produces an encrypted `settings/accepted` with the current accepted revision. The archive omits `settings/trial`, restart outcomes and the separate settings key. Wait for any change in progress to finish before starting maintenance.
- The manifest records image IDs, catalog revision and selected CRM process inputs, including the original [Kanban switches](../mp-backend/README.md#environment-variables), workflow origins and OAuth client IDs. Resetting a restored override returns to its original input. Host deployment settings and the original `.env` require independent preservation.

#### Preserve the settings key separately

Use `--secrets` with a **new, separate directory** outside the installation and backup. The CLI requires it when a saved settings file exists, including after a reset, or the server environment supplies a nonempty OAuth secret. It writes the original `settings-key/key` for the encrypted settings and an `environment.json` for the database passwords and any OAuth secrets supplied by the process. Restrict each directory to mode `0700` and each file to `0600`. Keep these files in separate protected storage and retain the pairing with the backup.

For installations without either condition, omitting `--secrets` preserves the original single-directory format **with database passwords in the manifest**. Older backups still use the original commands without this option. A restored Compose file also contains unencrypted process credentials. Protect all directories with encrypted storage and transport. SHA-256 detects accidental damage. Restore only trusted copies.

Both `create` and `verify` check integrity and actually restore to fresh temporary volumes on an isolated internal network with no published ports. The check confirms the saved maintenance pause, PostgreSQL publication revision, catalog storage format, authenticated Redis connectivity and `mpcrm migrate status`. No application workers or external file providers are activated. The temporary project and its volumes are removed after the check. Success does not establish that independent provider contents are available or that every business operation will succeed.

### Recover to a new installation

```sh
python3 -I deploy/go-backup.py restore /private/backup-001 /private/recovery-001 --secrets /vault/keys-001
```

First retrieve the matching [private directory](#preserve-the-settings-key-separately) if one was created. Pass it unchanged to both `verify` and `restore`. Missing, exposed or mismatched files stop recovery before a project is created. Restore the original files or correct their permissions and repeat verification. A new key cannot decrypt the accepted settings. The CLI installs the key under the private state directory with daemon ownership and mode `0600` before starting CRM. The paused daemon authenticates the settings and the CLI checks the accepted revision and absence of a pending restart.

The target directory must not exist. Recovery uses the same checks and images, preserves the successful project and prints its generated name. The new directory contains its own Compose configuration. A backup from a production installation using local directories restores to its own `data/` tree with an empty `storage/` directory. Backups from volume-based installations restore to dedicated volumes. No existing instance is overwritten. On failure the tool attempts to remove the new containers and volumes. Check the reported error before using a new target path.

The recovered backend remains in **maintenance** on an internal network without published ports, frontend or reverse proxy. Inspect it from the new directory in a shell without source-project Compose overrides. Review restored accounts, integration credentials, pending deliveries, timers and changes made after the snapshot. Restored browser sessions are revoked when application services resume. Reconcile any changes since the backup separately.

For a v1 archive, first verify recovery under the original image. Keep the restored working sources and the matching state together for the [catalog migration](#catalog-migration).

Before switching traffic, supply the matching [file storage](architecture/GO_STORAGE.md#installation-and-backup) independently, including its original volume marker. Verify provider access and pending repairs. Keep the original and restored installations from modifying the same storage or sending duplicate notifications. Configure the intended network, proxy and loopback mapping before enabling access. Resume only after these checks.

```sh
docker compose exec -T server mpcrm maintenance leave
docker compose exec -T server mpcrm status
docker compose exec -T server mpcrm postgres status
docker compose exec -T server mpcrm redis status
docker compose exec -T server mpcrm storage status
```

Verify sign-in, permissions, representative records, files, drafts that should still be valid and worker health. Check accepted values and credential presence in **System → Environment variables**. To verify their sources, inspect the [administrator API response](ARCHITECTURE.md#installation-variables). Check a controlled write and read it back.

If IAM reports lost or replaced session storage, keep the recovery marker and follow [session storage recovery](../mp-backend/README.md#session-storage-recovery). Restoring the original store after confirmed loss revokes pre-incident sessions. A fresh empty database or a deleted marker cannot recover them.

### Clearing caches

For cache maintenance outside a backup, enter maintenance, run `docker compose exec -T server mpcrm cache clear` and resume as above. The result reports the removed session, preference and catalog cache keys for this installation. Durable sessions, drafts, receipts and other installations remain intact. Do not flush the Redis database.

## Updating and rolling back

For production installations, follow the [alpha.7 upgrade instructions](../deploy/INSTALL.md#update-to-alpha7). Alpha.3 and alpha.4 require the [installation migration](RELEASING.md#application-image-and-deployment-archive); alpha.5 and alpha.6 need no new database migration. Earlier clients may not understand alpha.7 formula settings, and rollback to any earlier release is unsupported. Recovery requires [restoring the pre-upgrade backup](#recover-to-a-new-installation) and independently restoring matching file stores in a separate installation. The reversible [alpha.3 to alpha.4 transition](../deploy/INSTALL.md#update-from-alpha3) applies only when neither installation has been upgraded to alpha.5 or later.

For a development rebuild use `bash scripts/dev/test-up.sh --build` with the original project and data. A container restart alone reuses its image. The installer distinguishes an unchanged revision from a new build and refuses a return to a previously installed revision. Replacement may already have stopped the previous server when installation fails. Inspect the failed stage and correct the cause before retrying.

For the backend-only preview follow [manual installation](../deploy/INSTALL.md). Migrations run explicitly through the CLI. The development installer and the preview provide no automatic rollback or supported cross-version upgrade matrix. Keep verified backups before changing persistent state. See [migration compatibility](RELEASING.md#migrations-and-version-compatibility) for the public release requirements.

The first update with [global search fields](architecture/GO_METADATA.md#global-search-fields) adds the registered `mpcrm_records.search_documents` table during [database migration](#installation-diagnostics). Include it in database backups. Additional search fields start empty. Selecting a formatted field prepares text for existing records during publication. Allow time for this operation on large objects. If verification reports a replaced search table, restore a verified backup. The [Task policy](architecture/GO_METADATA.md#factory-protection) now permits configuring search fields and opening cards from calendars and boards while retaining its system field protections.

The first update with [named workflow actions](architecture/GO_WORKFLOWS.md#named-actions) requires a [database migration](#installation-diagnostics). Take a [verified backup](#backup-and-recovery) first. The migration adds the action store and space for accepted launch settings. The [standalone action migration](../mp-backend/internal/postgres/outgoing_actions.go) also updates the constraint on existing action tables. A new action can exist before any workflow or [outgoing rule](architecture/GO_WEBHOOKS.md#named-actions) subscribes. Existing direct references retain their foreign keys. The migration stops if the original constraint is missing or has an unexpected definition. The registered `mpcrm_records.outgoing_launches` table keeps webhook receipts and input snapshots for pending jobs and replay, including receipts for removed rules. Keep it with the action store, workflow runs and queue during recovery. The first start for a standalone action records the handler list for replay. Existing subscriptions retain their own delivery settings. Existing workflow versions, unfinished drafts and queued runs remain in place. Embedded commands keep their workflow key until first saved separately, so the new action table can be empty. Earlier receipts resolve against the original published version. No republication or import is needed. Confirm the existing commands in **Workflow actions** and check the launch catalog for each configured client. An older backend ignores independent settings and can expose the original embedded placements again. Reconcile any later changes separately during recovery.

The [storage migration](architecture/GO_STORAGE.md#storage-provider-sign-in) keeps existing destinations and assignments. Verify access to both current storage and earlier file locations. Confirm the effective OAuth client and workflow origins in **System → Environment variables**. [Settings saved in CRM](ARCHITECTURE.md#installation-variables) override the original inputs without changing `.env`. Preserve the [matching settings key and credentials](#preserve-the-settings-key-separately) separately on each subsequent backup.

### Catalog migration

The first update from a file-based installation to a build with PostgreSQL metadata is one-way. Keep the original images, a [verified backup](#backup-and-recovery) and a separate copy of all file stores. Retain the original Compose project, settings and mounts. Keep traffic blocked during the update. A custom `METADATA_DIR` must remain available at its original path. Back up nonstandard layouts independently.

The [installer](#installation-diagnostics) requests migration through the private socket. It loads factory definitions and protection, converts the installation sources, then verifies the accepted catalog against the database schema. Check `mpcrm migrate status` for `current`, `mpcrm status` for `ready` and `mpcrm metadata status` for the accepted revision. Verify sign-in, representative data, translations, role permissions and attachment access before reopening traffic. Later starts and edits use PostgreSQL. A cache miss does not require the old files.

If conversion fails, keep the source files and installation state. Inspect `docker compose logs server install` for the failed stage and affected source. Correct the cause before retrying the same update. After database activation the accepted revision takes precedence, including on retry after interrupted cleanup. To return to a file-based release, [recover the pre-upgrade backup](#recover-to-a-new-installation) and its file stores separately.

Cleanup targets only verified legacy sources. The standard layouts have no metadata-only Docker volume. In development `mpcrm-data/` also holds files and local storage. In production `data/state/` or the older `state` volume holds keys, settings and session identity. The nested `storage-data` mount is independent. The `custom` volume of a restored development installation is the whole data root. Preserve all of these mounts. The installer has no Docker socket access and cannot establish ownership of operator-defined volumes. The backup tool rejects unrecognized nested mounts.

### Kanban and saved views

[Before the first upgraded start](../deploy/INSTALL.md#preserve-pipeline-exit-conditions), check for pipeline stages with saved exit conditions. Both fresh and upgraded installations skip those checks by default. Set `MP_KANBAN_OUT_COND=true` in the server environment to keep them active from the first write, including work started by background jobs. Existing routes, role restrictions and field changes remain in place. For a new [ZIP v1 import](architecture/GO_LEGACY_IMPORT.md#pipeline-stages-and-transitions), check stage exit requirements separately.

In **System → Environment variables**, verify the effective [Kanban switches](../mp-backend/README.md#environment-variables). An administrator can change them and wait for the [checked restart](ARCHITECTURE.md#installation-variables). Saved overrides take precedence over startup inputs. Re-enabling a rule applies it to subsequent changes only. Use [transition preview](architecture/GO_PIPELINES.md#read-and-transition-a-card) with the intended account or API key to check an allowed move and an expected refusal without submitting either. Check the reported issue to distinguish a stage exit (`pipeline_exit`), a route condition (`pipeline_transition`) and a stage entry (`pipeline_entry`). Permissions, required fields and capacity still apply at commit.

Existing [transition hooks](architecture/GO_PIPELINES.md#capacity-history-and-workflow-requests) appear under **After saving**. They require no migration by the operator. Changing the workflow selection saves both phases in `automations`. When publishing metadata directly, include each process key once across `hooks` and `automations` on the same transition.

The [migration](architecture/GO_PRESENTATION.md#column-conditions) adds an empty `mpcrm_records.task_column_rules` table without rewriting existing task columns. Include it in full database backups. The installer also publishes the optional [column color and per-assignee limit](architecture/GO_TASKS.md#task-board-columns) fields. Existing boards keep their overall limits. Columns without a custom color continue to use their action color. Configuration exports omit named task columns and their rules. If verification reports a missing or replaced registered table, [recover a verified backup](#recover-to-a-new-installation).

Open a previously filtered tab under its usual account. A built-in CRM tab copies a readable [linked filter](architecture/RECORD_VIEWS.md#view-filters-and-smart-filters) to a personal view on first use when permitted. Check the selection before changing or removing the original filter. If the link is unavailable before the copy succeeds, the tab pauses. Restore access or have an authorized editor review and replace the conditions. Clear them only if the wider selection is intended. Other tabs remain available.
