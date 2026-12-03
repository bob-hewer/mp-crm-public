# Operating MP CRM

## Installation and topology

Run the Compose client on Linux or WSL 2 with access to a Linux Docker Engine.
[DEVELOPMENT.md](DEVELOPMENT.md#development-environment) lists client
requirements. Obtain the files for the exact release you are installing and
pin its `MP_CRM_IMAGE` to the verified release image digest, or build and label
the image from that release's source. Follow [RELEASING.md](RELEASING.md) for
artifact provenance and compatibility.

```sh
cp deploy/prod.env.example .env
chmod 600 .env
# Fill .env with this installation's values before starting.
bash deploy/crm.sh start
bash deploy/crm.sh status
```

Assign one Compose project name per instance. Assign three different database
passwords for the installer, runtime, and configuration publisher. On first
installation set `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD` with a
valid email and a password of at least 14 characters. After confirming access,
remove the initial administrator password from the environment file. Subsequent
installation preserves the existing administrator.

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

### TLS at an existing reverse proxy

Leave Caddy on its default HTTP listener, published on `127.0.0.1:3200`.
Point your HTTPS proxy at that listener. Preserve the request `Origin`
and configure the outer proxy to support WebSocket upgrades and stream SSE
and large request and response bodies. Configure HTTPS as the public origin
in MP CRM. If the external proxy is on a different machine, restrict access
to the Caddy listener to that proxy.

### TLS at Caddy

Use the bundled `compose.https.yaml` override on each launcher invocation.
For a public installation, point the DNS hostname at the host, set
`MP_CRM_WEB_ADDRESS` to that hostname, and set `MP_CRM_AUTH_WEB_ORIGIN`
to its HTTPS origin. Set `WEB_HOST` to the server's binding address,
`WEB_HTTP_PORT=80` for redirects and HTTP ACME challenges, and `WEB_PORT=443`
for HTTPS. Allow inbound TCP on both ports. Caddy manages the certificates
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

For verified TLS, set `MP_CRM_DATABASE_SSLMODE=verify-full` and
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

The default empty `MP_CRM_CACHE_REDIS_URL` disables Redis. Supply `--cache` on
all launcher invocations to start Compose's optional, nonpersistent Redis
service. For external Redis, set `MP_CRM_CACHE_REDIS_URL` to the provider's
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

For S3-backed installations, first create a private backup directory and
prepare the Compose command with the deployment's environment file, project,
and overlays. The launcher only automates disk-backed backup and restore. Use
these commands with the configured installation during the maintenance window.

```bash
compose=(docker compose --env-file .env -f compose.yaml)
"${compose[@]}" stop web worker app publisher restore install
"${compose[@]}" run --rm --no-deps -T db-tools pg_dump --format=custom > "$backup/database.dump"
"${compose[@]}" run --rm --no-deps -T --entrypoint tar app -czf - -C /data/configuration . > "$backup/configuration.tar.gz"
"${compose[@]}" run --rm --no-deps -T --entrypoint tar app -czf - -C /data/files . > "$backup/files.tar.gz"
```

Keep PostgreSQL available while dumping the database. Quiesce any out-of-band
writers and keep the application stopped while taking a bucket snapshot or
replicating object versions using the provider's tools. Record the snapshot
identifiers, exact image identity, environment and archive checksums together.
Keep the files archive alongside the bucket snapshot. The local files volume
contains encryption keys under `.secrets/` even when attachment bytes are in S3.

For recovery, use a **new** project with the original owner and role names.
Restore the bucket snapshot and make it available under the original
`MP_CRM_S3_ENDPOINT` and `MP_CRM_S3_BUCKET` values. Attachment rows retain a
storage identifier derived from those values. Isolated rehearsals need an
isolated bucket view with the same endpoint and bucket identity. Changing
either value requires rebinding existing attachment references before cutover.
Prepare the empty database and restore both volumes before first startup.

```bash
"${compose[@]}" run --rm --no-deps -T install mp-crm-database-roles --prepare
"${compose[@]}" run --rm --no-deps -T db-tools sh -ec \
  'exec pg_restore --single-transaction --exit-on-error -d "$PGDATABASE"' < "$backup/database.dump"
"${compose[@]}" run --rm --no-deps -T --entrypoint tar app -xzf - -C /data/configuration < "$backup/configuration.tar.gz"
"${compose[@]}" run --rm --no-deps -T --entrypoint tar app -xzf - -C /data/files < "$backup/files.tar.gz"
```

Restore only trusted archives into empty volumes. Start the new project with
the launcher options used for its dependencies and TLS settings. Verify that
several attachment references resolve to the original bytes before cutover.

The administrator's in-application backup feature serves its own application
archive contract. Consult the corresponding architecture documentation for
that operation. It does not replace the operator's recovery drill for the
entire instance.

## Updating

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
