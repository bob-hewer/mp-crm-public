# Installing MP CRM

## Interactive installation

Use Linux or WSL with Bash, Python 3.10+, curl, a local Docker Engine and Compose v2.24.4 or newer. From a current source checkout run `bash deploy/install-prod.sh`. Select an empty destination outside that checkout. Choose a published release or a source build. With `--source` the wizard goes directly to branch or tag selection. Source builds require Git and Buildx.

Choose a free loopback port and local access or an external HTTPS address. For HTTPS, terminate TLS on the host and forward to the displayed loopback address, preserving the public Host header. Keep the installation private until you register the first administrator in the browser.

On confirmation the wizard prepares a dedicated Compose project and a private `.env` with independent database and cache passwords. For a release, it verifies the deployment archive and checks the tagged image against the published digest. For a source build, it builds the production image from the selected commit and selects the production Compose file in that checkout. Both paths start the application and check the local proxy. Check external routing and TLS separately. The wizard never requests or saves CRM user credentials.

For new installations of alpha.3 and alpha.4 the current wizard uses the current production template and management tools with the selected release image. Direct extraction of those published archives preserves their original Docker volumes. Retrying an existing installation preserves its layout.

To retry after an interrupted start, run the wizard again and select the same directory. It checks the saved project and image and reuses the configuration. For development, `bash deploy/install-dev.sh` prepares a checkout and optional local settings. Start development services separately with `pnpm dev`.

## Install the application archive

For a script-free installation, download the deployment archive and its checksum from the same GitHub release. In the download directory, verify and extract the package into a new directory. This example uses the beta.2 archive once published.

```sh
sha256sum -c mp-crm-0.1.0-beta.2-deployment.tar.gz.sha256
mkdir mp-crm
tar -xzf mp-crm-0.1.0-beta.2-deployment.tar.gz -C mp-crm
cd mp-crm
cp .env.example .env
```

Alternatively, run `python3 deploy/release.py list` from the current checkout. Select a published version with assets for the [current deployment protocol](../docs/RELEASING.md#application-image-and-deployment-archive). Run `python3 deploy/release.py fetch <version> <empty-directory>`. With all three assets already downloaded, run `python3 deploy/release.py unpack <version> <assets-directory> <empty-directory>`. The installer verifies the archive checksum, release identity and image digest. It refuses to overwrite an existing installation.

Change to the extracted directory. If needed, copy `.env.example` to a private `.env`. Keep the repository and version tag supplied by the release and fill the seven blank settings. Use a unique `COMPOSE_PROJECT_NAME`, a dedicated `DB_NAME` and `DB_USER`, and independent random `DB_PASSWORD` and `REDIS_PASSWORD` values. Set `MP_CRM_HOST` to the hostname alone and `HTTP_TRUSTED_ORIGIN` to the exact browser origin. For local port 3200 these are `localhost` and `http://localhost:3200`. Add `HTTP_PORT` when choosing another local port. For external HTTPS follow the proxy instructions above.

```sh
chmod 600 .env
docker compose pull && docker compose up -d --wait --wait-timeout 600
docker compose ps -a
docker compose exec -T server mpcrm status
```

The current template runs `prepare` to set up the data directories. The one-shot `install` service initializes the database automatically. Expect each one-shot service to exit with code 0 and the four other services to be healthy. If startup fails, inspect `docker compose logs` and `docker compose exec -T server mpcrm status`. A maintenance pause requires operator action. Keep access private while registering the first administrator in the browser.

Use `docker compose down` to stop without removing data. Restart in the same directory. Keep `.env` and the installation's data together. The current production template stores PostgreSQL in `data/postgres`, Redis in `data/redis`, private keys and installation state in `data/state` and local file contents in `data/storage` beside `compose.yaml`. The control socket in `data/control` is temporary. Preserve Linux permissions, numeric owners and hidden files. Use the [backup procedure](../docs/OPERATIONS.md#backup-and-recovery) and back up file storage separately.

## Builds with PostgreSQL metadata

New source builds keep definitions and role policies in PostgreSQL. An update from file-based builds converts the existing catalog automatically. For a packaged upgrade, use the [beta.2 instructions](#update-to-beta2). Keep the original project, configuration, state and mounts throughout the update. Follow the [catalog migration procedure](../docs/OPERATIONS.md#catalog-migration), including a verified backup with the current tool and independent file store copies. Recovery to an earlier image requires the pre-upgrade backup.

## Update to beta.2

Use this procedure **only after release validation and publication of 0.1.0-beta.2**. The [upgrade checks](../docs/RELEASING.md#beta2-upgrade) cover direct upgrades from alpha.3 through beta.1. All upgrades are forward-only. Beta.1 keeps its existing PostgreSQL catalog and schema. For alpha sources the installer moves accepted metadata to PostgreSQL and adds `Task.reminderOffsets` while retaining existing `reminderMinutes` values.

1. Keep the original project, configuration and mounts. Keep a custom `METADATA_DIR` accessible at the same path. On alpha.3 and alpha.4, first review the [access changes](#update-to-alpha6) and [pipeline settings](#preserve-pipeline-exit-conditions).
2. Block traffic, save the Compose files, private configuration and original images, then run `docker compose exec -T server mpcrm maintenance enter`. Use the verified beta.2 archive's `deploy/go-backup.py` in a separate directory to [back up and verify](../docs/OPERATIONS.md#backup-and-recovery) the original installation. **Copy all file stores separately during the same pause.** Back up external services and nonstandard layouts independently.
3. After verifying recovery, run `docker compose exec -T server mpcrm maintenance leave` and confirm `ready` with `docker compose exec -T server mpcrm status`. Keep traffic blocked.
4. For an original alpha.3 archive, replace its pinned image using the [alpha.6 image selection instructions](#select-the-image-1). Keep the existing repository and set `MP_CRM_IMAGE_TAG=0.1.0-beta.2` once in the original `.env`. Run the following commands in that installation directory.

```sh
docker compose pull && docker compose up -d --wait --wait-timeout 600
docker compose ps -a
docker compose logs install
docker compose exec -T server mpcrm version
docker compose exec -T server mpcrm migrate status
docker compose exec -T server mpcrm metadata status
docker compose exec -T server mpcrm status
docker compose exec -T server mpcrm storage status
```

Expect `install` to exit with code 0, version `0.1.0-beta.2`, migration status `current`, the accepted metadata revision and state `ready`. Check storage, sign-in, custom definitions, role permissions, records, attachments and existing task reminders before reopening traffic.

If interrupted, keep all state and source files in place. Follow [catalog migration recovery](../docs/OPERATIONS.md#catalog-migration) and retry with the same project and beta.2 tag. **Do not point an older image at the upgraded data.** To return to the source version, [restore the verified backup](../docs/OPERATIONS.md#recover-to-a-new-installation) with the original images and matching file stores into a separate installation. Reconcile later writes before switching traffic.

## Update to alpha.7

If you are reading the extracted archive, open the [online alpha.7 installation guide](https://github.com/bob-hewer/mp-crm-public/blob/v0.1.0-alpha.7/deploy/INSTALL.md#update-to-alpha7) to follow links to the release notes and supporting documents.

You can upgrade directly from alpha.3, alpha.4, alpha.5 or alpha.6. Alpha.3 and alpha.4 still require the one-way database and metadata migration introduced in alpha.5; alpha.5 and alpha.6 require no new database migration. **Back up every source installation and copy file stores separately. Rollback to an earlier release is not supported.** Formula settings introduced in alpha.7 may not be understood by earlier clients. Recovery requires restoring the pre-upgrade backup and matching file stores into a separate installation; do not run an earlier image against alpha.7 data.

Keep the same installation directory, Compose project name, credentials and mounts. Review the alpha.3/alpha.4 preparation steps in [Update to alpha.6](#update-to-alpha6) before upgrading those versions. Use the [backup and recovery procedure](../docs/OPERATIONS.md#backup-and-recovery), including the [settings and backup credential requirements](#settings-and-backup-credentials).

### Before the update

1. Schedule downtime and block incoming traffic outside the application. Save `.env`, `compose.yaml` and any overrides privately. Keep the existing application, PostgreSQL and Redis images available.
2. Enter maintenance with `docker compose exec -T server mpcrm maintenance enter` in the original installation. Use `deploy/go-backup.py` from the verified alpha.7 archive in a separate directory to back up and verify PostgreSQL, Redis and private state. The tool refuses external PostgreSQL or Redis connections; arrange independent, consistent backups for those services and private state if applicable.
3. Copy file stores separately during the same maintenance window, including local and remote content, replicas, hidden volume markers and earlier destinations that still hold files.
4. Confirm the backups are recoverable. Run `docker compose exec -T server mpcrm maintenance leave` in the original installation and confirm `ready` with `docker compose exec -T server mpcrm status` before replacing the image. Keep incoming traffic blocked.

### Select the image

If the original alpha.3 archive pins a digest in `x-crm-image`, use the [image selection steps in the alpha.6 guide](#select-the-image-1) to replace the pin. Alpha.4, alpha.5, alpha.6 and installations already using the image variables need no Compose edits. Set the following values once in the existing `.env`, keeping the current repository value if it already matches.

```dotenv
MP_CRM_IMAGE_REPOSITORY=ghcr.io/bob-hewer/mp-crm-public
MP_CRM_IMAGE_TAG=0.1.0-alpha.7
```

### Apply and verify

Run these commands in the existing installation directory. The installer checks the current migration state and applies only migrations required by the source installation.

```sh
docker compose pull && docker compose up -d --wait --wait-timeout 600
docker compose ps -a
docker compose logs install
docker compose exec -T server mpcrm version
docker compose exec -T server mpcrm migrate status
docker compose exec -T server mpcrm status
docker compose exec -T server mpcrm storage status
```

Expect `install` to exit with code 0, version `0.1.0-alpha.7`, migration status `current` and application state `ready`. Verify storage health, sign-in, records and attachments before reopening traffic. Check the field manager and test a representative formula, including a stored calculation if one is configured.

### Interrupted update and recovery

Keep traffic paused. Inspect `docker compose ps -a`, `docker compose logs install server` and the [application state](../docs/architecture/GO_CLI.md#application-states). If replacement stopped before the installer ran, repeat the update in the same project with the alpha.7 tag. Resolve any reported migration or activation failure before retrying.

Keep the previous application offline after the upgrade. There is no supported rollback path. To recover, [restore the verified pre-upgrade backup into a separate installation](../docs/OPERATIONS.md#recover-to-a-new-installation) with its original images and matching file stores. Reconcile changes made since the backup before switching traffic. Keep the two installations from writing to the same storage.

## Update to alpha.6

If you are reading the extracted archive, open the [online alpha.6 installation guide](https://github.com/bob-hewer/mp-crm-public/blob/v0.1.0-alpha.6/deploy/INSTALL.md#update-to-alpha6) to follow links to the release notes and supporting documents.

You can upgrade directly from alpha.3, alpha.4 or alpha.5. Alpha.5 requires no new database migration. Earlier versions apply the one-way database and metadata migration introduced in alpha.5. **Back up every source installation.** Older clients cannot read the new quick entry settings. Returning to a previous version requires recovery from the backup.

Keep the same installation directory, Compose project name, credentials and mounts. If you also want to [move Docker volumes into `data/`](#move-existing-docker-volumes-into-data), do that separately while keeping the application version fixed.

### Before the update

1. **From alpha.3 or alpha.4**, review [task list membership](../docs/architecture/GO_TASKS.md#visibility-and-assignments) with list owners. Invite administrators and API Users who need continued access to personal lists. An empty member list on a shared list admits everyone with the required permissions. Selecting members restricts access to those users, even for administrators.
2. **From alpha.3 or alpha.4**, review [role changes](../CHANGELOG.md#010-alpha5) and record any custom restrictions on General before its object permissions reset. Check delegated permissions for jobs, API keys, automations, manual actions and outgoing webhooks. Check which assignees need CRM access to keep their tasks and reservations.
3. Schedule downtime and block incoming traffic outside the application. Save `.env`, `compose.yaml` and any overrides privately. Keep the existing application, PostgreSQL and Redis images available.
4. Enter maintenance with `docker compose exec -T server mpcrm maintenance enter` in the original installation. **Use `deploy/go-backup.py` from the verified alpha.6 archive** in a separate directory for this upgrade and subsequent backups. Follow the [alpha.6 operations guide](https://github.com/bob-hewer/mp-crm-public/blob/v0.1.0-alpha.6/docs/OPERATIONS.md#backup-and-recovery) to back up and verify the original project's PostgreSQL, Redis and private state. The tool refuses external PostgreSQL or Redis connections. In that case, arrange independent, consistent backups of the selected services and private state before proceeding.
5. **Copy file stores separately** during the same maintenance window. Include local and remote content, replicas, hidden volume markers and earlier destinations that still hold files. The backup tool excludes file contents.
6. Confirm that the backups are recoverable. Run `docker compose exec -T server mpcrm maintenance leave` in the original installation and confirm `ready` with `docker compose exec -T server mpcrm status` before replacing the image. The installer respects a manual pause. Keep incoming traffic blocked.

### Settings and backup credentials

Use a new, private `--secrets` directory outside the installation and the backup. This is **required** if the server receives an OAuth secret or settings have ever been saved in CRM, even after a reset. Keep this directory separately and supply the matching one to `verify` and `restore`. It holds `environment.json` with service credentials and, for saved settings, the original `settings-key/key`. The backup includes the encrypted `settings/accepted` when present and excludes `settings/trial`. Older installations need no settings file or key to upgrade.

### Preserve pipeline exit conditions

**Starting with alpha.5, saved stage exit conditions are disabled by default.** If you rely on them, set `MP_KANBAN_OUT_COND=true` once in the existing private `.env` before the first start. The bundled Compose project passes this file to `server`. For a custom deployment, pass the setting to the server process. A later change cannot prevent moves made in the meantime. Rules on [individual transitions](../docs/architecture/GO_PIPELINES.md#transition-rules) continue to apply independently of the stage settings.

### Select the image

If the original alpha.3 archive pins a digest in `x-crm-image`, remove that anchor line from `compose.yaml`. Replace each `image: *crm-image` under `server`, `install` and `proxy` with the following line, keeping its indentation.

```yaml
image: ${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}
```

Alpha.4, alpha.5 and installations already using those two variables need no Compose edits. Set the following values once in the existing `.env`. Keep the existing repository value if it already matches.

```dotenv
MP_CRM_IMAGE_REPOSITORY=ghcr.io/bob-hewer/mp-crm-public
MP_CRM_IMAGE_TAG=0.1.0-alpha.6
```

### Apply and verify

Run these commands in the existing installation directory. The one-shot `install` service checks for pending changes and runs `mpcrm migrate --start` before the proxy starts.

```sh
docker compose pull && docker compose up -d --wait --wait-timeout 600
docker compose ps -a
docker compose logs install
docker compose exec -T server mpcrm version
docker compose exec -T server mpcrm migrate status
docker compose exec -T server mpcrm status
docker compose exec -T server mpcrm storage status
```

Expect `install` to exit with code 0, version `0.1.0-alpha.6`, migration status `current` and application state `ready`. Verify storage health, sign-in, records, attachments, task lists and API access before reopening traffic. Confirm that existing workflow buttons and API actions still use their original keys. Check signed subscriptions, storage assignments and **System → Environment variables**. Review **Unassigned** and the resource calendar. When an assignee loses access, the system clears the assignment and releases any synchronized performer allocation.

Check the effective [Kanban settings](../docs/OPERATIONS.md#kanban-and-saved-views) in **System → Environment variables**. If you enforce stage exits, [preview a transition](../docs/architecture/GO_PIPELINES.md#read-and-transition-a-card) that fails a saved exit condition. Confirm that CRM refuses the move because of the stage exit (`pipeline_exit` in the API response) before reopening traffic.

### Interrupted update and recovery

Keep traffic paused. Inspect `docker compose ps -a`, `docker compose logs install server` and the [application state](../docs/architecture/GO_CLI.md#application-states). If replacement stopped before the installer ran, repeat the update in the same project with the alpha.6 tag. Resolve any reported migration or activation failure before retrying.

Keep the previous application offline after the upgrade. To recover the previous version, [restore the verified pre-upgrade backup into a separate installation](../docs/OPERATIONS.md#recover-to-a-new-installation) with its original images and matching file stores. Reconcile changes made since the backup before switching traffic. Keep the two installations from writing to the same storage.

## Update to alpha.5

For that release only, follow the [archived alpha.5 instructions](https://github.com/bob-hewer/mp-crm-public/blob/v0.1.0-alpha.5/deploy/INSTALL.md#update-to-alpha5). For the current version use [Update to alpha.7](#update-to-alpha7).

## Move existing Docker volumes into data

Changing the image tag alone keeps the existing mounts. **Do not replace an installed Compose file with the new template over empty directories.** Use the current source checkout or a deployment package containing `deploy/migrate-data.py` in a separate directory. Keep the original installation running and use the same release throughout the move. For a digest-only alpha.3 installation, complete the [update to alpha.7](#update-to-alpha7) or the [update to alpha.4](#update-from-alpha3) first.

Make a verified backup, including independent copies of file stores and `.env`. Allow space for a second copy of the local data. Run these commands from the directory containing the current tools, substituting the original installation path.

```sh
python3 -I deploy/migrate-data.py --check /srv/mp-crm
python3 -I deploy/migrate-data.py /srv/mp-crm
python3 -I deploy/migrate-data.py --check /srv/mp-crm
```

The first check verifies the standard project, volume ownership, running images and free space without downtime. Schedule the second command during a quiet period. Keep traffic, updates and other operators away until verification finishes. It stops this project, copies and compares the files, updates the mounts and management helpers, then restarts the same images. The final check verifies the running installation. Confirm access to the browser and attachments. Future updates still use `docker compose pull && docker compose up -d`.

The original volumes remain on the host. A failed transfer attempts to restart them automatically. If interrupted, inspect `docker compose ps -a` in the installation. To return to the original snapshot before accepting any new writes, run `python3 -I deploy/migrate-data.py --rollback /srv/mp-crm` from the tools directory. The rollback archives the transferred copy under `.runtime/rollback-*`. It cannot merge subsequent changes into the original volumes. Keep the original volumes and the private `.runtime/volume-migration` directory until you have verified the move and a new backup.

## Update from alpha.3

This procedure covers only the reversible transition between alpha.3 and alpha.4. For the current release, follow [Update to alpha.7](#update-to-alpha7).

Back up the installation and file storage first. In the existing alpha.3 directory keep the project name, credentials, mounts and other settings. If the original archive uses `x-crm-image`, remove that line and replace each `image: *crm-image` under `server`, `install` and `proxy` with the following line at the same indentation.

```yaml
image: ${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}
```

Add or update these two lines in `.env` without duplicating keys. Use the version without a leading `v`.

```dotenv
MP_CRM_IMAGE_REPOSITORY=ghcr.io/bob-hewer/mp-crm-public
MP_CRM_IMAGE_TAG=0.1.0-alpha.4
```

Apply the selected release in the installation directory.

```sh
docker compose pull && docker compose up -d
docker compose ps -a
docker compose exec -T server mpcrm version
```

Wait for the installer to exit successfully and the other services to become healthy. If interrupted, repeat the commands in the same directory. To roll back this pair, set only the tag to `0.1.0-alpha.3` and repeat. Both versions use the same schema. Keep the volumes in place. Check release notes before any other version change.

The alpha.4 archive also includes an optional `bash deploy/crm.sh update` command that pulls the selected images and waits for readiness. Use `--local-image update` with images already loaded. The two Compose commands work without this helper on the original alpha.3 installation.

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

Confirm `ready` and successful service probes. Keep access private and use the [first administrator registration procedure](../docs/OPERATIONS.md#creating-the-first-administrator). The backend image serves API routes only. Use the [operator CLI](../docs/architecture/GO_CLI.md) for diagnostics, migrations and maintenance. Keep the complete [backup set](../docs/OPERATIONS.md#backup-and-recovery) and protect its [settings key and credentials separately](../docs/OPERATIONS.md#preserve-the-settings-key-separately).
