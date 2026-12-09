# Manual production installation

Place `compose.yaml` and `.env` in a new directory. The verified deployment archive provides the Compose definition, an environment template and optional tooling. You need Docker Engine and Docker Compose 2.24.4 or newer. Run the commands from the installation directory. If you extracted the archive, create `.env` from the template.

```sh
cp .env.example .env
chmod 600 .env
```

Set `MP_CRM_IMAGE` and `MP_CRM_IMAGE_TAG` to the repository and version tag from the selected release. Set `MP_CRM_URL` to your public HTTPS URL. Supply all five database settings. To use the bundled PostgreSQL, start from this example and replace the password with a strong secret.

```dotenv
DB_HOST=db
DB_PORT=5432
DB_NAME=mp_crm
DB_USER=mp_crm
DB_PASSWORD=<operator-supplied-password>
```

The bundled PostgreSQL creates the configured database and login on an empty
volume. Use a dedicated login such as `mp_crm` for a new bundled database.
The bundled image reserves `postgres` for its cluster administrator. For
external PostgreSQL, add `compose.external-postgres.yaml` and supply the
existing database and login authorised to own CRM objects and create new ones.

## Bundled HTTPS

```dotenv
COMPOSE_FILE=compose.yaml:compose.https.yaml
WEB_HOST=0.0.0.0
WEB_PORT=443
WEB_HTTP_PORT=80
MP_CRM_WEB_ADDRESS=crm.example.com
MP_CRM_URL=https://crm.example.com
```

Point DNS at the server and allow inbound HTTP and HTTPS connections. With a reverse proxy on the host, use only `compose.yaml` and bind the web listener to `127.0.0.1:3200`. Set `MP_CRM_URL` to the proxy's public URL. See [External services](https://github.com/bob-hewer/mp-crm-public/blob/main/docs/OPERATIONS.md#external-services) for external databases and Docker networks.

To use bundled Redis, set `COMPOSE_PROFILES=cache`, `REDIS_HOST=redis` and a strong `REDIS_PASSWORD`. The default Redis port is `6379`. Leave `REDIS_HOST` blank to disable the cache. Fill out the `S3_*` group to use an S3-compatible bucket for attachments.

## Start and create the first administrator

```sh
docker compose pull && docker compose up -d
docker compose ps -a
```

After `install` exits successfully and the application becomes healthy, open the site in a browser. The first successful registration creates the administrator and closes initial registration. Sign in with the credentials you entered.

Compose creates the visible `deploy/` directory. The installer stores portable migration packages there. Keep this directory with the installation when moving it or preserving rollback material.

To update or roll back within a supported release chain, change `MP_CRM_IMAGE_TAG` and run the same `pull` and `up -d` commands with the same project and storage settings. Check the target release notes for support. Use the separate backup and recovery commands to recover a snapshot.

## Converting alpha.1 or alpha.2

`0.1.0-alpha.3` starts the maintained deployment chain. `alpha.1` and
`alpha.2` use incompatible Compose files, `.env` settings and database roles.
For a standard legacy split-role installation, use this one-time conversion.

Keep the legacy project available and leave its Compose files and `.env` in
their original directory. In a separate directory, prepare the maintained
Compose definition and a `.env` selecting `0.1.0-alpha.3`. Select the same
bundled or external PostgreSQL topology and retain the HTTPS, reverse proxy and
network overlays needed by the instance. The converter reads the live legacy
configuration, writes the existing database owner credentials into the target
`.env`, and uses the original Compose project name and volumes.

```sh
python3 /path/to/maintained/deploy/legacy-convert.py /path/to/legacy /path/to/maintained
```

The converter stops legacy CRM services, transfers ownership to the retained
database login, retires the legacy application roles, and starts the maintained
deployment. If interrupted, rerun it with the same directories. Custom database
or storage layouts, or an external Redis prefix whose ownership cannot be
verified, require a separate conversion.

This is a one-way conversion. Keep the old directory as a record of the
original configuration. Use the maintained directory for subsequent Compose
operations. The converted database requires the maintained deployment. To
recover an earlier installation, use a matching pre-conversion backup and
image as a separate recovery operation.
