# Manual production installation

Extract the verified deployment archive into a new directory.
Docker Engine and Docker Compose 2.24.4 or newer are required.
No source checkout or application build tools are needed.

Copy the production configuration template:

    cp .env.example .env
    chmod 600 .env

Keep the pinned MP_CRM_IMAGE value. Configure the database owner,
distinct runtime and publisher passwords, and the initial administrator.
Use a strong administrator password of at least 14 characters.

## Bundled PostgreSQL, Redis and HTTPS

Configure these settings in .env:

    COMPOSE_FILE=compose.yaml:compose.https.yaml
    COMPOSE_PROFILES=cache
    WEB_HOST=0.0.0.0
    WEB_PORT=443
    WEB_HTTP_PORT=80
    MP_CRM_WEB_ADDRESS=crm.example.com
    MP_CRM_AUTH_WEB_ORIGIN=https://crm.example.com
    MP_CRM_CACHE_REDIS_URL=redis://redis:6379/0

Point DNS at the server and allow inbound HTTP and HTTPS connections.

## Existing reverse proxy on the host

Use the base compose.yaml without the HTTPS overlay.
Keep WEB_HOST=127.0.0.1 and select an available WEB_PORT.
Set MP_CRM_AUTH_WEB_ORIGIN to the actual public HTTPS origin.

Configure the existing reverse proxy to forward all requests
to http://127.0.0.1:3200, adjusting the port if necessary.

## Existing Docker proxy, PostgreSQL and Redis

For an installation using existing private Docker networks:

    COMPOSE_FILE=compose.yaml:compose.external-postgres.yaml:compose.external-data.yaml:compose.external-proxy.yaml
    MP_CRM_PROXY_NETWORK=shared-web
    MP_CRM_WEB_PROXY_ALIAS=mp-crm-web
    MP_CRM_DATA_NETWORK=shared-data
    MP_CRM_AUTH_WEB_ORIGIN=https://crm.example.com
    MP_CRM_DATABASE_HOST=postgres.example.internal
    MP_CRM_DATABASE_PORT=5432
    MP_CRM_DATABASE_SSLMODE=disable
    MP_CRM_CACHE_REDIS_URL=redis://redis.example.internal:6379/0
    MP_CRM_CACHE_NAMESPACE=mp-crm-instance

Replace the example names with the actual network names and service
addresses. Use separate proxy and trusted data networks, a unique
web alias, unique database role names and a unique Redis namespace.

The database must be a dedicated empty PostgreSQL 18 database with
an owner permitted to create the required roles and extensions.
Select verify-full TLS for database connections across untrusted
networks. The disable example assumes a trusted private network.

Do not enable the bundled cache profile with an external Redis.
The external networks must already exist.

Point the existing HTTPS proxy at http://mp-crm-web:3200.
For example, with Caddy:

    crm.example.com {
        reverse_proxy mp-crm-web:3200
    }

The application keeps its internal web service for static files,
API routing, WebSockets and security headers. No application ports
are published to the host in this Docker proxy configuration.

## Start the application

    docker compose pull
    docker compose up -d --wait --wait-timeout 240
    docker compose ps -a

The install service prepares roles, schema and initial configuration.
It must exit successfully before the remaining services become ready.

Check the frontend and API through the actual public HTTPS origin,
then sign in as the initial administrator.

The manual Compose bootstrap credentials are sensitive. Remove them
from .env after successful initialization and recreate the install
container with the updated configuration. Keep database credentials.

For installations requiring guarded initialization of an external
database, backup, recovery and verified upgrades, prefer the supplied
deploy/crm.sh launcher with the corresponding topology options.
Do not replace an existing database or reuse another installation's roles.

The public Operations Guide documents these procedures in detail:
https://github.com/bob-hewer/mp-crm-public/blob/main/docs/OPERATIONS.md
