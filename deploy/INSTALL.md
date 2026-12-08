# Manual production installation

Extract the verified deployment archive into a new directory. You need Docker Engine and Docker Compose 2.24.4 or newer. Run the following commands in the directory containing `compose.yaml`.

```sh
cp .env.example .env
chmod 600 .env
```

Set `MP_CRM_IMAGE` and `MP_CRM_IMAGE_TAG` to the repository and version tag from the selected release. Set `MP_CRM_URL` to your public HTTPS URL and generate a strong `DB_PASSWORD`. The bundled PostgreSQL initializes the `mp_crm` database and its `mp_crm` login on an empty volume. `DB_NAME` and `DB_USER` can override those defaults on a fresh install.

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

To update or roll back within a supported release chain, change `MP_CRM_IMAGE_TAG` and run the same `pull` and `up -d` commands with the same project and storage settings. Check the target release notes for support. Use the separate backup and recovery commands to recover a snapshot.
