# Operating MP CRM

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

Next review the public protocol and enter the URL, then choose the reverse proxy, PostgreSQL and Redis. Production requires HTTPS; development offers HTTP or HTTPS. For each external service, choose Docker or a host. Redis can also be disabled. If any external service is in Docker, select one existing network shared by those services. Only then enter external connection details, optional S3 storage and the CRM administrator account, and review the confirmation summary. The installer generates internal database names, roles, passwords, cache namespaces and the web alias automatically.

The installer allocates the Compose project name, checks existing containers, networks and retained volumes, and picks a free suffix for additional instances. Production projects start with `mp-crm`, then `mp-crm-2`. Compose supplies the container names by appending the service and replica number, for example `mp-crm-app-1` and `mp-crm-web-1`; the installer does not set fixed container names. The Docker proxy alias follows the project name: `mp-crm-web` for `mp-crm`, or `mp-crm-2-web` for `mp-crm-2`. New development projects retain a unique `mp-crm-dev-` name with a random suffix so prepared checkouts remain isolated; their proxy alias adds only `-web` to that project name.

Enter a public domain to serve HTTPS through the bundled Caddy, or accept `localhost` to bind only to loopback. For a public domain, point DNS at the server and allow the HTTP challenge and HTTPS ports before starting. Local development defaults to HTTP. Local production uses HTTPS and writes Caddy’s public certificate to `.runtime/caddy-root.crt`. To trust this instance in a Windows browser, import that certificate into the current user’s Trusted Root Certification Authorities after checking that it came from your installation. Alternatively, choose an existing reverse proxy on the host or in Docker. The wizard generates its private HTTP upstream: a free loopback port for a host proxy, or a unique web alias on the selected Docker network.

PostgreSQL and Redis both run inside the project by default. Their ports stay private. For external PostgreSQL, the wizard creates a dedicated database and owner through a cluster administrator; application role names and passwords are generated per instance. Use the actual cluster administrator login configured on that server, which may differ from `postgres`. External Redis receives a unique cache namespace. Docker services use their network name or alias, such as `postgres` or `redis`, and their container port. For a service on the Docker host, use `host.docker.internal`; `localhost` inside a container refers to that container. See [External services](#external-services) for network and TLS configuration.

After the external service settings, choose local attachment storage or external S3-compatible storage. Choosing S3 opens the endpoint, bucket, region and credential prompts. Then enter the first CRM administrator’s email, login and display name. Type and confirm a password of 14–1024 characters, or press Enter to generate one. Review the summary. For production, confirm installation and startup, or cancel. The development installer prepares the configuration without starting application services.

The installer checks that an email has both parts. Application initialization
validates the first administrator’s address against the
[account address policy](architecture/IDENTITY.md). If the application rejects the
address, the installer asks for a replacement and retries with the chosen password.
For a prepared development checkout, this prompt appears when `pnpm dev` initializes
the application. A subdomain of `example.org` is suitable for local test accounts.

After confirmation, the installer checks external PostgreSQL and Redis from
disposable client containers on the selected networks before building the
application image. PostgreSQL must accept the supplied administrator credentials,
run major version 18, and allow creating databases and roles. Redis must answer
an authenticated `PING` when a password is configured. These checks do not create
database objects. A failed check identifies the endpoint and the relevant network,
credentials or compatibility problem without printing passwords or raw database
errors. Correct that configuration before continuing installation.

After the public site passes readiness, the installer displays a table with the URL and CRM administrator identity. It includes the password when supplied during that run or when a generated password is still awaiting delivery. The table is written directly to the controlling terminal; it does not enter redirected standard output or error. Save a generated password when it appears. A private file under `.runtime` retains it until terminal delivery completes, then the installer removes that file. A manually selected password is never persisted by the wizard. If verification is deferred to another run, the table identifies the account and instructs you to use the password you chose. Initial administrator passwords are excluded from `.env` and operational backups. The private `.env` holds ongoing service settings and secrets.

The image installer selects an exact published version and verifies the deployment archive and image identity. A trusted local set of the three release assets can be selected with `MP_CRM_RELEASE_ASSETS=/absolute/path` before invoking the installer. The version menu offers up to six suggestions and a manual entry for another version. Source builds show branches and tags. Development shows branches. Use manual entry for a ref outside the list. The wizard checks the selected revision before asking for network settings, services or credentials. If the revision is incompatible, it returns to the version menu. The default clone URL is the public project. `MP_CRM_SOURCE_REPOSITORY` selects a trusted mirror.

Run these commands from the installed directory:

```sh
bash deploy/crm.sh status
bash deploy/crm.sh diagnose
bash deploy/crm.sh stop
bash deploy/crm.sh start
```

The installer saves the selected topology in `.crm-options`. The launcher applies it to every command. Use `bash deploy/crm.sh compose ps` for direct Compose access with the same files, profiles, project and image. Verified release files are kept under `.runtime/releases/`; keep the active release link and `.runtime` with the instance.

If production installation is interrupted after saving the instance configuration, run `bash deploy/install-prod.sh` from that installation directory, accept the same directory and continue the unfinished step. Its local installer recognizes both release and source installations. It retains the configuration and volumes, and does not repeat the source clone or build. If administrator initialization has not finished, a manually chosen CRM password must be entered again; a generated password is recovered from the private pending file. The PostgreSQL administrator password may also be requested again because it is not saved. If initialization already succeeded, the existing CRM account remains in use.

For a prepared development checkout, rerun `pnpm dev` to finish initialization. An unrecognized nonempty production destination is rejected. Development can use an existing Git checkout without replacing its source or configuration. See [Development Environment](DEVELOPMENT.md#development-environment) for tool preparation and the separate startup steps. Manual installations can use the deployment archive, its production `.env.example`, and the included [installation guide](../deploy/INSTALL.md). Source checkouts also provide `deploy/prod.env.example`.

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

Set `MP_CRM_EXTERNAL_NETWORK` to one existing trusted network and enable
`--external-data-network` in the launcher, or add
`compose.external-data.yaml` when using Compose directly.

The installer, application, publisher, worker, restore service and database
tools join this network while retaining their private project network.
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

The interactive wizard creates a fresh PostgreSQL 18 database and its owner.
Provide a cluster administrator with permission to create roles and databases;
its password is used for provisioning and is not retained in the instance.

For manual installation, provision a fresh PostgreSQL 18 database and an
installer login that owns that database. The login needs privileges to create
and manage the dedicated application roles, grant role memberships and object
privileges, and create `pg_trgm`. Verify those capabilities with the selected
provider. Reserve unique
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
