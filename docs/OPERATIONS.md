# Operating MP CRM

## Installation and topology

Start with the [production installer](../README.md#production-setup) in an interactive Linux or WSL 2 terminal. Run them as the account that will own the instance. The host check identifies the distribution and architecture, checks Compose and the local Linux daemon, and requests consent for any Ubuntu package or permission changes. Docker Desktop users can enable WSL integration and use the existing Engine. Source builds require Git and Buildx. Image installs use the published runtime and require neither tool.

To inspect a script first, download and open the entry point, then run it. Substitute `install-dev.sh` for development.

```bash
curl -fsSLO https://raw.githubusercontent.com/bob-hewer/mp-crm-public/main/deploy/install-prod.sh
less install-prod.sh
bash install-prod.sh
```

Production defaults to the latest stable release when available. Choose an exact public beta or preview explicitly, or build from source.

Use ↑ and ↓ to highlight an option and Enter to confirm. On a basic terminal, type the option number and press Enter. Choose the wizard language (English by default, or Russian). In production, choose a published release or a build from source. If the release catalogue is empty, the wizard offers to continue with a source build. Accept the suggested installation directory or enter your own. The installer allocates the Compose project name, checks existing containers, networks and retained volumes, and picks a free suffix for additional instances. Production projects start with `mp-crm`, then `mp-crm-2`. New development projects use a unique `mp-crm-dev-` name with a random suffix. Compose appends the service name and replica number to each container name. You can override the proposed web ports.

Enter a public domain to serve HTTPS through the bundled Caddy, or accept `localhost` to bind only to loopback. For a public domain, point DNS at the server and allow the HTTP challenge and HTTPS ports before starting. Local development uses HTTP. Local production uses HTTPS and writes Caddy’s public certificate to `.runtime/caddy-root.crt`. To trust this instance in a Windows browser, import that certificate into the current user’s Trusted Root Certification Authorities after checking that it came from your installation. Alternatively, choose an existing reverse proxy on the host or in Docker. The installer asks for the public HTTPS origin and either a private HTTP port or an existing Docker network and a unique web alias.

PostgreSQL and Redis both run inside the project by default. Their ports stay private. Accept the defaults to generate service passwords, or choose to customize the database name, owner, passwords, internal ports and Redis namespace. A blank namespace uses the application's default in a dedicated Redis. When sharing an external Redis, the installer allocates a unique prefix if you leave it blank. An external PostgreSQL instance needs a dedicated empty database and an owner with role provisioning privileges. External database and cache clients can join an existing trusted Docker data network. The PostgreSQL TLS mode is selected independently of the application's HTTPS configuration.

Enter the first administrator’s email, login and display name. Type and confirm a password of 14–1024 characters, or press Enter to generate one. Near the end the wizard offers external S3-compatible file storage. Press Enter to keep attachments on a local volume. Choosing S3 opens the endpoint, bucket, region and credential prompts. Review the summary. For production, press Enter to install and start, or choose No to cancel. The development installer prepares the configuration without starting services.

A generated administrator password appears once in the terminal after the public site passes readiness. Save it then. A private file under `.runtime` retains the generated password until delivery, so you can resume an interrupted installation. The wizard removes the file immediately after display. The initial password is excluded from `.env` and operational backups. The private `.env` holds ongoing service settings and secrets.

The image installer selects an exact published version and verifies the deployment archive and image identity. A trusted local set of the three release assets can be selected with `MP_CRM_RELEASE_ASSETS=/absolute/path` before invoking the installer. The version menu offers up to six suggestions and a manual entry for another version. Source builds show branches and tags. Development shows branches. Use manual entry for a ref outside the list. The wizard checks the selected revision before asking for network settings, services or credentials. If the revision is incompatible, it returns to the version menu. The default clone URL is the public project. `MP_CRM_SOURCE_REPOSITORY` selects a trusted mirror.

Run these commands from the installed directory:

```sh
bash deploy/crm.sh status
bash deploy/crm.sh diagnose
bash deploy/crm.sh stop
bash deploy/crm.sh start
```

The installer saves the selected topology in `.crm-options`. The launcher applies it to every command. Use `bash deploy/crm.sh compose ps` for direct Compose access with the same files, profiles, project and image. Verified release files are kept under `.runtime/releases/`; keep the active release link and `.runtime` with the instance.

If production installation is interrupted, rerun the same installer, select the same distribution and directory, and confirm resume. For a prepared development checkout, rerun `pnpm dev` to finish initialization. Once configuration has been committed, it is retained along with the project volumes. If the bootstrap had already succeeded, the original password still applies. An unrecognized nonempty production destination is rejected. Development can use an existing Git checkout without replacing its source or configuration. See [Development Environment](DEVELOPMENT.md#development-environment) for tool preparation and the separate startup steps. Manual installations can use the deployment archive, its production `.env.example`, and the included [installation guide](../deploy/INSTALL.md). Source checkouts also provide `deploy/prod.env.example`.

See the [complete environment reference](../.env.example) for optional Compose
settings, their defaults, and variables accepted by standalone processes.

The bundled PostgreSQL 18 instance has no published port. The one-shot
installer creates dedicated login roles, checks the migration plan, applies
schema and factory metadata changes, and applies grants before the runtime
starts. The API and worker use the runtime role. The internal publisher and
restore services have separate privileges. The restore service's generated
password lives in a separate named volume.

The Caddy `web` service is the entry point for the browser and the API.
Check `/__client_health` and `/api/health/ready` through the public origin
before admitting users. Set `MP_CRM_AUTH_WEB_ORIGIN` to the exact public URL
without a path or trailing slash, including its scheme and non-default port.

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
`MP_CRM_PROXY_NETWORK` and `MP_CRM_WEB_PROXY_ALIAS` in a manual configuration.
Use `--external-proxy-network` with the launcher or include
`compose.external-proxy.yaml` in the direct Compose configuration.

Only the internal `web` service joins the proxy network. It keeps its
HTTP listener on port 3200 without publishing a host port. Use a unique
network alias for each installation.

For example, configure an existing Caddy instance as follows:

    crm.example.com {
        reverse_proxy mp-crm-web:3200
    }

The public origin is `https://crm.example.com`. Do not enable the built-in
HTTPS overlay in this configuration.

The installer does not modify the existing reverse proxy. After starting
the application, it displays the upstream address and asks whether the
proxy is configured. If it is not ready, the installation can be resumed
later without losing configuration or administrator credentials.

### TLS at Caddy

Use the bundled `compose.https.yaml` override on each launcher invocation.
For a public installation, point the DNS hostname at the host, set
`MP_CRM_WEB_ADDRESS` to that hostname, and set `MP_CRM_AUTH_WEB_ORIGIN`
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
and `docker compose logs install app publisher restore worker web` with the
same environment file, project, and Compose overlays used by the launcher.
Keep logs and resolved Compose configurations private because operational
material may contain secret settings.

## External services

### Existing Docker data network

Set `MP_CRM_DATA_NETWORK` to an existing trusted network and enable
`--external-data-network` in the launcher, or add
`compose.external-data.yaml` when using Compose directly.

The installer, application, publisher, worker, restore service and database
tools join this network while retaining their private project network.
The internal web service does not join the data network.

Database and cache endpoints must resolve inside their client containers.
Use separate proxy and data networks. External networks remain under the
operator's control and are not created or removed by the installer.


### PostgreSQL

Provision a fresh PostgreSQL 18 database and an installer login that owns that
database. The installer needs privileges to create and manage the dedicated
application roles, grant role memberships and object privileges, and create
`pg_trgm`. Verify those capabilities with the selected provider. Reserve unique
role names per instance on shared clusters. Use a trusted private network
between Compose and the database. Configure the database side to enforce TLS
and the client side to verify the server on networks you do not control.

Set `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`,
`MP_CRM_DATABASE_HOST`, and `MP_CRM_DATABASE_PORT`. Configure the runtime and
publisher role names and passwords separately. The hostname must resolve inside
the containers. Use `--external-postgres` consistently so Compose omits its
bundled database.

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
  publisher:
    volumes: *ca
  restore:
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
restore the instance's CRM objects. Recovery into an external server requires a
separate cluster because restoring grants and preparing roles must not change
passwords on the source cluster.

### Redis

The wizard enables bundled Redis and saves `--cache` in `.crm-options`. For manual configuration, an empty `MP_CRM_CACHE_REDIS_URL` disables Redis. Use `--cache` to start the nonpersistent Compose service. For external Redis, set `MP_CRM_CACHE_REDIS_URL` to the provider's
`redis://` or `rediss://` URL, configure a distinct `MP_CRM_CACHE_NAMESPACE`, and
omit `--cache`. When recovering into a different instance, use a fresh namespace
or leave Redis disabled until validation is complete. Redis is derived state and
is excluded from the backup.

### Attachment storage

The disk backend uses a Compose volume. The S3-compatible backend uses a
private bucket and is configured with `MP_CRM_S3_*`. The database retains
attachment metadata and references in either mode. A database dump or
application configuration export alone cannot recover external file content.

## Backup and recovery

For disk-based attachments, the launcher stops the web, API, worker, publisher,
restore service, and installer before making a PostgreSQL custom-format dump
and archiving the configuration and attachment volumes. It checks that the
configured database endpoint and data mounts agree with the running application
before pausing it. Keep those bindings stable during an update. Allow a
maintenance window and quiesce any out-of-band writers first. PostgreSQL stays available
for the dump. A verified backup includes the local environment and the identity
of the application image that wrote the state.

```sh
backup="$HOME/mp-crm-backups/before-update-$(date +%Y%m%d-%H%M%S)"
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

Recover into a **new Compose project** using an environment file derived from
`settings.env`. Keep the database owner and application role names. Set a new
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
without application tables. It prepares the database roles, restores the dump
in one transaction, expands configuration and attachments into empty volumes,
and starts the application. The restore login key is generated for the new
instance. Confirm readiness, existing sign-in, metadata publication, attachment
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

## Updating

For an image installation, choose the exact target version and a new backup directory. The launcher verifies and stages the target bundle before pausing writers, backs up the active release, then activates the matching files and starts migrations. Preserve the earlier release and snapshot until recovery has been rehearsed.

```sh
bash deploy/crm.sh --release 0.1.1 update "$backup"
bash deploy/crm.sh verify "$backup"
bash deploy/crm.sh diagnose
```

For offline staging add `--release-assets /path/to/verified-assets` and `--local-image` if the exact digest is already available in Docker. For an S3-backed instance, also pass `--storage-hook /path/to/hook` to coordinate the pre-update snapshot. For manually configured or source-built installations, use the following procedure.

Review the target release notes and verify the corresponding image. Preserve
the previously deployed image and its matching Compose configuration. Prepare
the updated environment file, keeping the project and database credentials
consistent with the existing installation. Use a new backup directory.

```sh
bash deploy/crm.sh --env-file /path/to/update.env update "$backup"
```

The command pulls the candidate, pauses the writers, captures the actual
source state and runs the one-shot installer with the candidate. To use a
verified image already loaded into the Engine, add the `--local-image` option
before `update`. A failed
installer keeps dependent services stopped. Diagnose failure from installer
logs and the release compatibility contract. Use an isolated recovery if
schema or data restoration is required. After startup verify health, account
access, and a representative read and write before admitting regular traffic.
Once users start writing to an updated instance, restoring the earlier backup
would discard those writes. Keep the failed instance for diagnosis and plan
how to preserve or reconcile the intervening data before cutover.
