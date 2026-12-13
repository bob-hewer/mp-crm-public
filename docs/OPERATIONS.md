# Operating MP CRM

The installation, upgrade and recovery procedures here cover the Python/Vue release stack. For local work on the Go rewrite, follow the [Go development container guide](../mp-backend/README.md#development-container) or the [standalone preview instructions](RELEASING.md#go-backend-preview). Source installation of the earlier stack requires its [matching Compose files](../README.md#quick-start).

For the Go daemon, follow the [migration, backup pause and cache instructions](../mp-backend/README.md#migrations-and-maintenance). See also the [storage operator commands and recovery procedure](architecture/GO_STORAGE.md#operator-commands) and the [queue status and scheduling guide](architecture/GO_JOBS.md#groups-and-queues). Storage configuration and queue administration are available through the internal browser API.

## Installation and topology

Start with the [production installer](../README.md#production-setup) in an interactive Linux or WSL 2 terminal. Run it as the account that will own the instance. The host check identifies the distribution and architecture, checks Compose and the local Linux daemon, and requests consent for any Ubuntu package or permission changes. Docker Desktop users can enable WSL integration and use the existing Engine. Source builds require Git and Buildx. Image installs use the published runtime and require neither tool.

To inspect a script first, download and open the entry point, then run it. Substitute `install-dev.sh` for development.

```bash
curl -fsSLO https://raw.githubusercontent.com/bob-hewer/mp-crm-public/main/deploy/install-prod.sh
less install-prod.sh
bash install-prod.sh
```

Production defaults to the latest stable release when available. Choose an exact public beta or preview explicitly, or build from source.

Use ↑ and ↓ to highlight an option and Enter to confirm. On a basic terminal, type the option number and press Enter. Choose the wizard language (English by default, or Russian), then the installation directory; its default is the current working directory. In production, choose a published release or a build from source, followed by its version or branch. If the release catalogue is empty, the wizard offers a source build. An explicit [branch argument](#installing-from-a-branch) supplies the source choice and branch without asking again.

The wizard asks for the public URL, reverse proxy, PostgreSQL, optional Redis and attachment storage. Production uses HTTPS. Development offers HTTP or HTTPS and prepares configuration without starting services. The wizard assigns a dedicated Compose project and uses `mp-crm` in production and a unique `mp-crm-dev-` name for development. It saves topology options in `.crm-options`. The launcher applies them to each command. For direct Compose commands, keep the same overlays and profiles in `COMPOSE_FILE` and `COMPOSE_PROFILES`.

A [manual installation](../deploy/INSTALL.md) uses the verified deployment archive and the `.env.example` included in that archive. Set `MP_CRM_IMAGE` to the repository, `MP_CRM_IMAGE_TAG` to an exact release tag and `MP_CRM_URL` to the public browser URL. Include the scheme and any non-default port. Leave the path and trailing slash out. Set all five database values. For bundled PostgreSQL, use `DB_HOST=db`, `DB_PORT=5432`, `DB_NAME=mp_crm` and `DB_USER=mp_crm` with your own `DB_PASSWORD`. The first boot of a new PostgreSQL volume creates that database and its ordinary owner. The application, installer and worker all connect with that owner. For an external database, supply an existing dedicated database and owner as described below.

Redis is optional. Configure `REDIS_HOST`, `REDIS_PORT` and `REDIS_PASSWORD` together for a typical connection. The port defaults to `6379`. For S3 attachments, fill in `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY` and `S3_SECRET_KEY`. Blank S3 settings keep attachments in the local volume.

The `install` service waits for PostgreSQL, applies installation changes and exits. Compose starts the app only after a successful exit. The web service and worker wait for the application's readiness check. Compose creates `./deploy` and mounts it writable in `install`. The directory holds immutable transition packages and stays visible on the host. Keep it with the instance across transitions. Run direct Compose commands in the installation directory. The PostgreSQL, configuration and attachment volumes hold the live data.

### Creating the first administrator

Once the stack is ready, open the site in your browser. A fresh installation with no human accounts opens the registration form. The first successful registration creates the administrator and closes initial registration. Sign in with the credentials you entered. The application applies the same validation used for invitations. [Identity policy](architecture/IDENTITY.md)

Upgrades and rollbacks retain existing accounts. Snapshot recovery restores accounts as of the selected snapshot. Registration credentials stay out of `.env`.

Use `bash deploy/crm.sh diagnose` to check the application and its configured services. For manual checks, visit `/__client_health` and `/api/health/ready` on the public URL. If installation was interrupted, run the installer again in the same directory or rerun `docker compose up -d` with the same settings. In development, use `pnpm dev`.

### Installing from a branch

Use `--branch NAME` when an unpublished change needs its own installer,
including development work. It selects both the installer and application
source. Production builds from that branch instead of a release image;
the installation source and branch/version questions are skipped.
Language, destination and instance configuration remain interactive.

For development, substitute the desired branch name for `develop`:

```bash
branch='develop'
curl -fsSL "https://raw.githubusercontent.com/bob-hewer/mp-crm-public/$branch/deploy/install-dev.sh" |
  bash -s -- --branch "$branch"
```

For production, use `install-prod.sh` in the same command. Download the entry
script from that branch too: an older entry script on `main` may not support
the option yet. The branch must have been pushed to the remote repository.

Find the name in GitHub's branch selector, or run `git branch --show-current`
in a local checkout. Without `--branch`, a new development checkout uses the
interactive branch menu; ordinary production keeps the release/source menu.
For an existing local checkout, `bash deploy/install-dev.sh` continues to use
its local installer and source, including uncommitted changes.

An explicit branch downloads the installer modules to a temporary directory
and pins them to one commit. A new source checkout uses that same commit,
even if the branch advances during the dialogue. Only that source checkout
is cloned; no separate full repository clone is needed to run the installer.
An unavailable or incompatible explicit branch stops installation instead
of falling back to another branch or reopening the version menu.

An existing checkout must already be on the requested branch. Its source,
configuration and uncommitted changes are preserved. For an existing source
installation, the normal resume confirmation is shown. `--branch` does not
switch branches or update an installed instance.

### TLS at an existing reverse proxy

Leave Caddy on its default HTTP listener, published on `127.0.0.1:3200`.
Point your HTTPS proxy at that listener. Preserve the request `Origin`
and configure the outer proxy to support WebSocket upgrades and stream SSE
and large request and response bodies. Configure HTTPS as the public origin
in MP CRM. If the external proxy is on a different machine, restrict access
to the Caddy listener to that proxy.

### Reverse proxy on an existing Docker network

Select the Docker reverse proxy option in the installer, or set
`MP_CRM_EXTERNAL_NETWORK` and `MP_CRM_WEB_PROXY_ALIAS` in a manual configuration.
Use `--external-proxy-network` with the launcher or include
`compose.external-proxy.yaml` in the direct Compose configuration.

The proxy overlay attaches the internal `web` service to that network. It keeps
its HTTP listener on port 3200 without publishing a host port. Use the unique
network alias printed by the installer, or assign one for a manual installation.

For example, for an upstream of `http://mp-crm-web:3200`, configure an
existing Caddy instance as follows:

    crm.example.com {
        reverse_proxy http://mp-crm-web:3200
    }

The public origin is `https://crm.example.com`. Replace the example alias with
the exact generated alias for this instance. Forward the whole site, including
API and WebSocket requests. Do not enable the built-in HTTPS overlay in this
configuration.

The installer does not modify the existing reverse proxy. After starting
the application, it displays the public URL and exact upstream address.
Apply the route in your proxy, then select **Check public URL now** to verify
the frontend, API and instance identity through that URL. **Finish verification
later** keeps the running services and saved configuration, and prints the
command to resume from this directory. A deferred check does not mark the
installation as ready.

### TLS at Caddy

Use the bundled `compose.https.yaml` override on each launcher invocation.
For a public installation, point the DNS hostname at the host, set
`MP_CRM_WEB_ADDRESS` to that hostname, and set `MP_CRM_URL`
to its HTTPS origin. Set `WEB_HOST` to the server's binding address,
`WEB_HTTP_PORT=80` for redirects and HTTP ACME challenges, and `WEB_PORT=443`
for HTTPS. The HTTP listener redirects to the configured public origin, including its non-default port. Allow inbound TCP on both ports. Caddy manages the certificates
and keeps them in the project-scoped `caddy-data` volume.

```sh
bash deploy/crm.sh --override compose.https.yaml start
bash deploy/crm.sh --override compose.https.yaml status
```

```sh
bash deploy/crm.sh stop
bash deploy/crm.sh start
```

`stop` retains named volumes. For diagnostics, inspect `docker compose ps -a`
and `docker compose logs install app worker web` with the
same environment file, project, and Compose overlays used by the launcher.
Keep logs and resolved Compose configurations private because operational
material may contain secret settings.

## External services

### Existing Docker data network

Set `MP_CRM_EXTERNAL_NETWORK` to one existing trusted network and enable
`--external-data-network` in the launcher, or add
`compose.external-data.yaml` when using Compose directly.

The installer, application, worker and database tools join this network while retaining their private project network.
The internal web service joins the same external network only when the
external Docker proxy overlay is also enabled.

Every external service selected as Docker-hosted, including the proxy, must
already be attached to this network. Docker service names and aliases resolve
within a shared network; listing a network in another Compose project does not
attach that project's containers to the CRM network. Preserve existing network
memberships when adding the shared network to the external services' Compose
files. External networks and services remain under the operator's control and
are not created, connected or removed by the installer.


### PostgreSQL

For external PostgreSQL, ask the database administrator to create a dedicated PostgreSQL 18 database and a login with sufficient privileges to create and own CRM objects and use `pg_trgm`. A database owner or an existing superuser can supply those capabilities. Set `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`. Keep the connection on a trusted private network or use verified TLS. Choose the external database option in the wizard or include `compose.external-postgres.yaml` with direct Compose.

```sh
bash deploy/crm.sh --external-postgres start
bash deploy/crm.sh --external-postgres status
```

On a trusted private Docker network without database TLS, explicitly select `MP_CRM_DATABASE_SSLMODE=disable`. On untrusted networks, use verified TLS. For verified TLS, set `MP_CRM_DATABASE_SSLMODE=verify-full` and
`MP_CRM_DATABASE_SSLROOTCERT=system` for a certificate chained to the
container's system certificate authorities. For a private CA, set the latter
variable to `/run/postgres-ca.pem` and pass `--override /path/to/postgres-tls.yaml`
on every launcher invocation. Supply the actual host path in a private overlay.

```yaml
x-ca: &ca
  - /path/to/postgres-ca.pem:/run/postgres-ca.pem:ro
services:
  app:
    volumes: *ca
  worker:
    volumes: *ca
  install:
    volumes: *ca
  db-tools:
    volumes: *ca
```

The settings map to libpq defaults for both psycopg and the PostgreSQL client
utilities. A standalone process can also use its own `MP_CRM_DATABASE_URL`
with libpq query parameters. See the [PostgreSQL connection parameters](https://www.postgresql.org/docs/18/libpq-connect.html).

The matching direct Compose configuration is `compose.yaml` plus
`compose.external-postgres.yaml`. Database backup uses the bundled PostgreSQL 18
client against the configured database. The login must have access to dump and
restore the instance's CRM objects. Use a separate PostgreSQL cluster for external recovery.

### Redis

For bundled Redis, set `REDIS_HOST=redis` and enable the `cache` Compose profile or use `--cache` with the launcher. For external Redis, set the connection fields or use `MP_CRM_CACHE_REDIS_URL` for advanced DSNs such as `rediss://`. Managed installs automatically persist a short hexadecimal cache namespace. Set `MP_CRM_CACHE_NAMESPACE` only to override it explicitly. The installer checks ownership on shared Redis and cleans the complete previous prefix, including permanent keys, when the endpoint or namespace changes. It saves the previous endpoint and retries interrupted cleanup before admitting writers.

If the new Redis settings fail, correct them in `.env` or restore the last
working settings and rerun Compose. A newly reserved prefix has a ten-minute
TTL until the installation confirms ownership. The installer can restore an
evicted ownership marker for the endpoint and namespace already registered in
PostgreSQL. A marker belonging to another installation blocks that prefix.
Changing only Redis credentials or TLS mode keeps the same Redis database and
uses the new connection. A concurrent version change still invalidates the
existing cache.

For an external Redis login with a restricted ACL, allow cache keys under
`mp-crm:<namespace>:*` and the ownership marker at
`mp-crm-namespace-owner:v1:<namespace>`. The installer uses `GET`, `SET`,
`SCAN`, `EVAL` and `UNLINK` to verify ownership and clear the affected prefix.
Keep the corresponding rights on the previous namespace until cleanup succeeds.

To disable caching, remove the connection settings and deselect the `cache`
profile or `--cache` launcher option if enabled. When recovering into a
different instance, use a fresh namespace or leave Redis disabled until
validation is complete. Redis is derived state and is excluded from the backup.

### Attachment storage

The disk backend uses a Compose volume. The S3-compatible backend uses a
private bucket and uses the `S3_*` settings. The database retains
attachment metadata and references in either mode. A database dump or
application configuration export alone cannot recover external file content.

## Backup and recovery

For disk-based attachments, the launcher stops the web, API, worker and installer before making a PostgreSQL custom-format dump
and archiving the configuration and attachment volumes. It checks that the
configured database endpoint and data mounts agree with the running application
before pausing it. Keep those bindings stable during an update. Allow a
maintenance window and quiesce any out-of-band writers first. PostgreSQL stays available
for the dump. A verified backup includes the local environment, the identity
of the application image that wrote the state, and any stored deployment
packages under `./deploy/packages`.

```sh
backup="$HOME/mp-crm-backups/crm-$(date +%Y%m%d-%H%M%S)"
mkdir -p -m 700 -- "$(dirname -- "$backup")"
bash deploy/crm.sh backup "$backup"
bash deploy/crm.sh verify "$backup"
bash deploy/crm.sh start
```

The destination must be new. A failed backup leaves the writers stopped if
quiescence had already begun. Inspect the error, and retry with a new
location. The backup contains credentials and business data. Keep it outside
the checkout, restrict its permissions, encrypt off-host copies, and retain the
exact application image or its pullable digest. Keep any private Compose
overlays and trust certificates needed to rebuild the configuration. The
checksum verifies file integrity. Restore only snapshots from trusted storage.

Recover into a **new Compose project** in a separate installation directory
using an environment file derived from `settings.env`. Keep the CRM database
name. Set a new
project name, web port, origin and cookie name, and point at the exact source
image. When using external dependencies, choose a separate empty PostgreSQL
cluster and a fresh cache namespace. Never use the active installation as a
rehearsal target. With the production profile use an alternate HTTPS origin for
browser verification.

```sh
bash deploy/crm.sh --env-file /path/to/recovery.env restore "$backup"
bash deploy/crm.sh --env-file /path/to/recovery.env status
```

The restore command verifies the backup and source image before writing. It
rejects a project with existing containers or volumes and requires a database
without application tables. It restores the dump in one transaction using the
new database owner and expands configuration and attachments into empty
volumes. If the backup contains deployment packages, it restores them into an
unused `./deploy/packages` directory before starting the application. Confirm
readiness, existing sign-in, metadata publication, attachment
reads, expected record counts and a representative write before switching the
proxy. Leave the old instance stopped during the switch to prevent divergence.
If recovery fails, diagnose the isolated target and repeat in another clean
project using the same backup. Preserve the source and backup while testing.

### Coordinated object storage snapshots

For S3-backed installations, provide an executable hook from your storage provider or operations team. Keep the executable, provider credentials and snapshot retention policy outside the public checkout. Use the same hook for backup, verification and recovery. The launcher stops writers, captures the database and local volumes (including encryption keys under `.secrets/`), calls the hook, and records the immutable provider snapshot identifier in the checksummed `storage.json`.

```sh
bash deploy/crm.sh --storage-hook /opt/backup/crm-bucket backup "$backup"
bash deploy/crm.sh --storage-hook /opt/backup/crm-bucket verify "$backup"
bash deploy/crm.sh start
```

The launcher runs the executable with one operation argument and a JSON object on standard input. Each storage descriptor contains `endpoint`, `bucket` and `region`. Obtain credentials from the hook's own private configuration.

| Operation | Input fields | Required result |
| --- | --- | --- |
| `backup` | `source` | Create the provider snapshot while writers are stopped. Print its immutable identifier on one line. |
| `verify` | `source`, `snapshot` | Confirm the identified snapshot is available and recoverable. |
| `restore` | `source`, `snapshot`, `target` | Verify the physical target is independent and empty, then restore and verify the snapshot. |

Return zero only on success. A hook failure aborts the operation. For recovery, use a fresh database and project. The recovered app needs the exact original logical endpoint and bucket because its attachment records include a hash of those values. Isolate the backing storage through an independent account or network/DNS routing with the same logical names. The hook must refuse to restore over the active source bucket. Run the following in the recovery installation, then verify existing attachment reads.

```sh
bash deploy/crm.sh --storage-hook /opt/backup/crm-bucket restore "$backup"
```

The administrator's in-application backup feature serves its own application
archive contract. Consult the corresponding architecture documentation for
that operation. It does not replace the operator's recovery drill for the
entire instance.

## Updating and rolling back

For `alpha.1` and `alpha.2`, first follow the
[legacy upgrade procedure](#upgrading-from-alpha1-or-alpha2).

Read the target release's compatibility notes and keep the same Compose project, overlays, database, configuration and attachment volumes. Change `MP_CRM_IMAGE_TAG` in the installed `.env` and run these commands from the installation directory.

```sh
docker compose pull && docker compose up -d
docker compose ps -a
docker compose logs install
```

Use the same procedure with the earlier tag for a supported rollback. Keep the
installation's `./deploy` directory along with its live volumes. The installer
checks the selected version against the live database and applies the supported
migrations before the application starts. Resolve any installer error and retry
with the required image. Check public readiness and account access after startup.

A regular deploy and supported rollback preserve the current data, including
changes made since the previous deployment. Routine updates run without an
automatic snapshot or a backup path. Use the separate
[backup and recovery procedures](#backup-and-recovery) to create a snapshot or
restore one into a new project.

The installed version label in the application includes update availability and the number of newer published releases in its stable, beta, or preview channel when the release feed is available. The application leaves image selection and Compose operations to the administrator.

### Upgrading from alpha.1 or alpha.2

`0.1.0-alpha.3` starts the maintained deployment chain and has no supported
rollback target. The Compose files, `.env` settings and split-role PostgreSQL
layout from `alpha.1` and `alpha.2` are incompatible with the new deployment.
Switching only the image tag from one of those legacy installations is unsupported.

For a standard legacy installation, use the
[one-time conversion to alpha.3](../deploy/INSTALL.md#converting-alpha1-or-alpha2).
Alternatively, create a fresh instance and import supported configuration
sections using a [configuration archive](architecture/CONFIGURATION_TRANSFER.md).
Review which records and related data the selected archive contains before
retiring the old installation.
