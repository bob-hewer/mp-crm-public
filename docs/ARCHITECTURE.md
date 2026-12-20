# MP CRM Architecture

MP CRM is a metadata-driven application. Factory and custom objects share record, relation, access and presentation mechanisms. Factory features such as identity, tasks and resource planning add domain rules to those mechanisms. [Product requirements](REQUIREMENTS.md) and the [roadmap](ROADMAP.md) describe the intended behavior and direction. See the [backend overview](../mp-backend/README.md) for a runnable entry point and the [implementation map](#data-model-and-configuration) for individual contracts.

The [glossary](../GLOSSARY.md) defines the shared language of the product. The chapters below describe current mechanisms and contracts. [Architecture decision records](adr/) explain consequential choices and the trade-offs behind them.

## Runtime Boundaries

### Go and React development stack

For this stack, start with [browser access](#browser-access-and-frontend-development), [Go services](#go-process-and-service-ownership), [the path of a command](#following-and-extending-an-operator-command), [the wire protocol](#unix-protocol-and-shutdown), [installer readiness](#installation-readiness-and-development-builds) or [persistent storage](#persistent-data-and-job-boundaries).

HTTP clients reach the Go listener through Caddy. Browsers and integrations use [separate authentication and transport contracts](#browser-and-integration-api-contracts). An operator runs `mpcrm` under the daemon's OS account and reaches the daemon over a Unix socket. The browser has no route to the control socket.

| Caller | Destination | What crosses the boundary |
| --- | --- | --- |
| Browser | `localhost:${HTTP_PORT}` → `proxy:80` | UI, API, live records and Vite hot reload on one origin |
| Caddy | `server:3200` | Requests for `/api` and `/api/*`, including [WebSocket upgrades](architecture/LIVE_UPDATES.md#go-browser-protocol) on `/api/web/live`, with the original path |
| Caddy | `web:3201` | Browser routes, static assets and the Vite hot-reload WebSocket |
| CLI or installer | `control.sock` | One operator command and its private response stream |
| Go daemon | `db` and `redis` | Authenticated PostgreSQL and Redis connections owned by their respective services |

The [Compose file](../docker-compose.yaml) is the runnable topology. See the [backend guide](../mp-backend/README.md#development-container) for starting it and the [frontend guide](../mp-frontend/README.md) for running the client on its own. For native startup, detached mode and container management see [the operator command reference](architecture/GO_CLI.md).

### Browser access and frontend development

`MP_CRM_HOST` is the accepted public hostname, without scheme, path or port. `HTTP_PORT` is the **host port published by Caddy**, defaulting to 3200 on loopback. The matching backend port number is incidental. An operator can put two checkouts on different host ports while both keep the same internal service addresses. Neither Go nor Vite publishes a browser port in Compose. PostgreSQL and Redis have separate loopback publications so developers can use native database tools.

The [development Caddyfile](../deploy/go-dev/Caddyfile) rejects other hosts with HTTP 421. It removes client-supplied `X-Forwarded-For` before the reverse proxy adds its peer address. Unknown API paths, including `/api/`, return 404. Other paths reach the React client so that browser routes work on direct visits and reloads. The [proxy probe](../deploy/go-dev/probe-proxy.sh) sends the configured Host header to the web session endpoint and expects its anonymous 401 through Caddy. This exercises the upstream connection without introducing a public health endpoint. A wrong host or an unreachable upstream fails the probe. It does not check database operations or whether the browser can render the page.

Caddy gives the browser a single origin for UI, API and hot reload. The current configuration deliberately serves plain HTTP in development. It relies on Vite to serve assets from source. Serving a built React bundle directly from Caddy and terminating public HTTPS are production deployment options. Neither is configured by this development Compose file. An external TLS proxy may forward to the loopback HTTP port, so that port alone does not determine the public URL.

The [web image](../mp-frontend/Dockerfile) installs dependencies from the frontend lockfile. Compose mounts the source, translations, public assets, HTML entry and [Vite configuration](../mp-frontend/vite.config.ts) read-only. React Fast Refresh applies component edits in the browser without an image rebuild. Changing dependencies requires rebuilding the image. Vite receives the configured hostname and no database credentials. It uses a fixed internal port and exits if that port is occupied. Compose checks that Vite can serve `/` before starting Caddy. This check can succeed even if client JavaScript fails in the browser.

The [React client runtime](architecture/CLIENT_RUNTIME.md#react-development-client) describes the connected application and the components available to feature screens. [Storybook](../mp-frontend/README.md#component-previews) runs separately with local examples. Operator CLI messages remain in English.

### Browser and integration API contracts

[App](../mp-backend/internal/app/http.go) injects two independently constructed handlers into [one listener](../mp-backend/internal/api/server.go). A literal path prefix selects the handler before credential parsing. Each child owns its route table, allowed methods, HTTP types and errors. There is no common command catalog or automatic publication of service methods. Two operations may have the same relative name. See [ADR 0001](adr/0001-separate-http-contracts.md) for why the contracts evolve separately.

| Boundary | Credentials and response contract |
| --- | --- |
| [`/api/web`](../mp-backend/internal/api/web/router.go) | Authenticated operations use a server-side session cookie. Any Authorization header on an operation is rejected, including when a valid cookie is present. The browser contract can evolve with the React client. |
| [`/api/v1`](../mp-backend/internal/api/v1/router.go) | A single `Authorization: Bearer …` header identifies the API key. Cookies are ignored and never refreshed, even if the key is rejected. The versioned [OpenAPI document](../mp-backend/internal/api/v1/openapi.json) describes the external contract. Breaking route, status, schema or authentication changes require a new version. |

An integration can check a key with `GET /api/v1`. The response is `{"version":"v1"}`. Invalid credentials produce a 401 Bearer challenge. Failure to consult the credential service produces 503. See [integration credentials](architecture/INTEGRATIONS.md) for scopes and [route families](architecture/API.md#route-families) for supported operations.

The [account service](architecture/IDENTITY.md) owns registration and the first administrator decision. The [web IAM adapter](../mp-backend/internal/api/web/session.go) handles [browser authentication](architecture/AUTHENTICATION.md) and its request protections. The [client](architecture/CLIENT_RUNTIME.md) reads the entry state before choosing an authenticated route, login or setup.

For navigation and lists, use the [object catalog and row actions](architecture/QUERY_API_GO.md#object-catalog-and-row-actions), [saved views](architecture/QUERY_API_GO.md#saved-views), [trash](architecture/RECORDS.md#trash-and-restoration) and [batch commands](architecture/RECORDS.md#selecting-and-changing-multiple-records).

For editors, combine [draft results](architecture/CALCULATIONS.md#private-draft-results) and [creation defaults](architecture/FIELD_VALUES_GO.md#creation-defaults) with the [authorized record schema](architecture/QUERY_API_GO.md#record-schema-for-editors), [dynamic conditions](architecture/FIELD_VALUES_GO.md#dynamic-rules) and [relation candidates](architecture/QUERY_API_GO.md#relation-candidates).

For table reads, start with [query planning and pagination](architecture/QUERIES.md#go-record-queries), the [two HTTP contracts](architecture/QUERY_API_GO.md) and [filter syntax and semantics](architecture/QUERY_FILTERS_GO.md). Both adapters authorize a read even though the query body uses POST. Browser request-forgery checks still apply.

Generate the [browser OpenAPI description](architecture/API.md) offline. Use the configured browser origin to get the matching cookie names. The contract contains the transport schemas including [creation drafts](../mp-backend/tools/webopenapi/drafts.json). Object-specific fields depend on the published catalog. See [provider options](architecture/STORAGE_ADAPTERS.md) for adapter-specific settings. The Go service exposes no Swagger UI.

When adding a browser-only path, update the [browser operation catalog](../mp-backend/tools/webopenapi/catalog.go). The generator obtains shared record operations from the public contract and checks each documented path and its full method set against the browser router. Run `go test ./tools/webopenapi` in the Go module after changing either contract.

Both transports pass a verified [IAM principal](../mp-backend/internal/iam/principal.go) to the same [record repository](architecture/RECORDS.md#go-record-api). The record API rechecks the human identity or live key inside each transaction. Record operations use `records:read` and/or `records:write` scopes. [File transfers](architecture/GO_STORAGE.md) have separate per-purpose scopes. An empty scope set permits only the version resource. Writes that return a record require read access as well. System field restrictions remain effective on both transports. Both APIs enforce the [object, row, field and attribute permissions](architecture/ACL.md) of the authenticated User. A key scope alone grants no access to CRM data. The client uses `/api/web`. Integration endpoints remain a separate contract.

### Durable browser sessions

PostgreSQL owns the lifetime of each issued session. One row in `mpcrm_web_sessions` represents one login. An indexed `subject_id` allows several sessions for the same user. The account adapter supplies the UUID of the authenticated User. Every browser session lookup verifies the live session digest and the active human account together. See [credential changes, rotation and revocation](architecture/AUTHENTICATION.md#browser-credentials-in-go). The guarded session table retains its existing schema and history. Stale or nonhuman subjects are refused, including on Redis cache hits. Each row records creation, activity, expiry and revocation times, the issuance policy, optional IP and user agent, and CSRF verification data. Only the digest of the random session secret goes into storage. The issuer must obtain client addresses through trusted proxy configuration. User agents and IPs are descriptive and confer no permissions. The service keeps expired and revoked rows for history. Retention and permission-controlled reporting are future work. Last activity approximates recent use and cannot tell whether a tab is still open.

On a fresh installation the daemon initializes the session table once. An upgrade adopts a matching existing table without changing its rows. The [schema guard](../mp-backend/internal/postgres/schema.go) records an installation UUID, the original PostgreSQL table OID and its structural fingerprint. A second copy of the UUID lives outside PostgreSQL and Redis. An established installation with a missing table, a replacement table of the same name or an unexpected guard identity cannot silently initialize an empty store.

The [session monitor](../mp-backend/internal/postgres/session_monitor.go) commits `LISTEN mpcrm_session_changes` before reconciling active sessions. A PostgreSQL trigger emits only the session digest on committed inserts, updates and deletes. If the digest changes, it invalidates both keys. A truncate invalidates the entire local index. No cookie, CSRF token or session data travels on the notification channel. The hint tells IAM to discard its local proof. Redis entries without that proof must be revalidated against SQL. This permits writes through independent database connections, including another administrative connection. Delivery is asynchronous. The browser account check still rejects a revoked or rotated session before its cache invalidation arrives. A notification alone never grants access or establishes destructive loss.

The monitor checks the protected schema and subscription health at two-second intervals, including when traffic otherwise hits only Redis. A lost connection suspends browser IAM until subscription and reconciliation succeed again. During recovery valid IAM requests return 503 without redirects or new cookies. The Unix control interface remains available. A confirmed structural failure on an ordinary session database operation can suspend IAM sooner. The session store uses the active PostgreSQL rows to rebuild the local index and a Redis namespace unique to this daemon start. Old Redis keys expire naturally. A Redis miss during normal operation can still use PostgreSQL. Reconciliation requires a healthy cache and never renews session deadlines.

If the data table and its identity are intact, the monitor can repair its notification function, triggers and owned secondary indexes, then reload the cache. Confirmed loss of the protected data or its identity sets a recovery marker outside PostgreSQL. It survives restart. The server retries verification while an operator restores the authoritative store. Once the original identity, schema and hooks pass verification, it revokes all restored browser sessions before trusting the rebuilt cache. History is preserved. A transient connection failure does not set the marker or revoke everyone. See [session storage recovery](../mp-backend/README.md#session-storage-recovery) for operational limits.

The [session manager](../mp-backend/internal/iam/sessions.go) serializes renewal and revocation for the same session. A cache entry can be trusted only after the daemon has confirmed its identity and deadline against durable state. Issuance commits to PostgreSQL before a credential can be returned. Logout withdraws trust in the cached entry and persists revocation before acknowledging success. A stale Redis snapshot cannot reauthorize that session. The daemon keeps a compact in-memory verification entry per active session. Warming the cache therefore costs time and memory proportional to the active session count. Cached state is an optimization, and published entries expire at the saved deadline.

The [environment variable reference](../mp-backend/README.md#environment-variables) lists defaults and accepted values. The session captures its lifetime and renewal mode on issuance. For sliding sessions, the deadline from the latest successful activity is rounded **up** to the next whole minute when necessary. Requests within the same minute share a durable deadline. Crossing the minute boundary requires a successful PostgreSQL update before the new deadline can be used. For example, with a one-day lifetime, activity at 10:34:12 sets expiry to 10:35 the next day. Activity at exactly 10:34:00 sets it to 10:34 the next day. Fixed sessions keep their original deadline. Neither cache warmup nor the reserved idle threshold extends, revokes or locks a session.

### Go core and adapters

`mp-backend/internal/core` owns the rules of the CRM and the workflows that apply them. PostgreSQL, Redis, IAM, HTTP, CLI and logging provide infrastructure. An adapter supplies current facts or performs an operation requested by the core. For example, PostgreSQL reads the roles assigned to a live user. The catalog determines which actions those roles allow. IAM authenticates the user and supplies a [principal](../mp-backend/internal/core/access/principal.go) to the core.

| Core owner | Responsibility | Infrastructure boundary |
| --- | --- | --- |
| [Metadata](../mp-backend/internal/core/metadata) | Definitions, settings, protection, ACLs, the instance file format and recovery. The [publisher](../mp-backend/internal/core/metadata/publication) prepares a candidate and switches the active catalog after acceptance. | The web and operator CLI adapters submit changes. PostgreSQL accepts a publication and its schema changes in one transaction. |
| [Schema](../mp-backend/internal/core/schema) | Projects metadata into the desired physical model, checks transitions and directs schema publication. | [Migrations](../mp-backend/internal/migrations) inspects the actual PostgreSQL schema, takes the publication lock and executes the required DDL. It can be called from installation or upgrade workflows. A release rollback requires its own compatible reverse migration or recovery procedure. |
| [Records](../mp-backend/internal/core/records) and [field types](../mp-backend/internal/core/fieldtypes) | Field values, validation, graph semantics and record changes. The catalog evaluates object, row, field and attribute grants. | The PostgreSQL adapter supplies membership and row facts, filters in SQL and enforces constraints in the data transaction. |
| [Record editor](architecture/FIELD_VALUES_GO.md#browser-editor) | Versioned form inputs, layout dependencies and validation. | The [metadata manager](architecture/GO_METADATA.md#editor-layouts) compiles definitions and the record repository resolves the visible projection. |
| [Tasks](architecture/GO_TASKS.md) | Private lists, scheduling, recurrence and task workspaces. | The graph transaction enforces scheduling constraints and queues durable reminders. |
| [Resource planning](architecture/GO_RESOURCES.md) | Availability, working time, capacity and task reservations. | The reservation service updates bookings, occupancy and tasks together. |
| [Data exchange](architecture/RECORD_EXCHANGE.md) | [Portable configuration](architecture/RECORD_EXCHANGE.md#portable-configuration), file-based record exchange and [earlier configuration archives](architecture/GO_LEGACY_IMPORT.md). | The adapters translate source values for the same record commands and definition publisher. |
| [Presentation](architecture/GO_PRESENTATION.md) | Kanban columns, calendar sources, aggregates, drilldown and invalidation. | Browser queries share authorized record selection and execute reductions in PostgreSQL. |
| [Pipelines](architecture/GO_PIPELINES.md) | Stage graphs, allowed transitions, effects and work in progress. | The record transaction checks capacity, stores visits and queues process hooks. |
| [Workflows](architecture/GO_WORKFLOWS.md) | Typed definitions, publication, actions, triggers, human tasks and execution. | PostgreSQL pins versions, records step outcomes and schedules continuations through the job queues. |
| [Integrations](architecture/GO_WEBHOOKS.md) | Outgoing event selection, signing and delivery. | The HTTPS adapter sends authorized projections. The v1 adapter exposes [discovery](architecture/GO_OPENAPI.md) for the active key. |
| [Preferences](architecture/PREFERENCES.md#browser-theme-in-go) | Shared settings and account overrides, section identity and document limits. | PostgreSQL holds current revisions and values. Redis caches the versioned payloads. |
| [Drafts](../mp-backend/internal/core/drafts) | Draft identity, ownership, validation before applying a change, expiry policy and final save. | [Redis](../mp-backend/internal/redis/draft_store.go) provides expiring storage and atomic revision and commit checks. |
| [Storage](architecture/GO_STORAGE.md) | Purpose assignments, file transfers, integrity verification, replication, retries, status and the storage API contracts. | The [five providers](../mp-backend/internal/adapters/storage) access their respective media. Shared database, identity and transport services supply connections, access checks and authenticated requests. |
| [Jobs](architecture/GO_JOBS.md) | Queue groups, cron schedules, run lifecycle, recovery and resumable handlers. | The PostgreSQL adapter claims durable work, and the daemon runs it in bounded goroutines. |

Storage groups its HTTP, CLI and PostgreSQL adapters in subpackages under the module that owns the file lifecycle. Its domain package defines the contracts those adapters implement.

Logs and authentication remain infrastructure. Shared utilities such as [strict JSON parsing](../mp-backend/internal/utils/jsonutil) contain no CRM decisions. The [dependency check](../mp-backend/internal/core/dependencies_test.go) verifies that the production core can be built without the database, Redis, IAM or CLI adapters.

### Go process and service ownership

The [entry point](../mp-backend/cmd/main.go) passes the arguments and output streams to [App](../mp-backend/internal/app/app.go). App assembles services and owns their lifetime. The CLI package owns Cobra execution, forwarding, output framing, signals and instance discovery. Each service defines the commands that operate on its state. This keeps command flags out of startup code and makes the owner of a connection responsible for closing it.

There is one binary with two execution paths. A normal invocation builds a lightweight client command tree. Help, flag validation, version and shell completion run locally. Only a start request can enter [server initialization](../mp-backend/internal/app/services.go). No ordinary command silently launches a daemon. This allows an operator to diagnose a stopped or misconfigured installation without opening a database connection.

Startup takes the private instance lock and socket, reads configuration and checks the manual pause marker before opening any data connections. With the marker present the daemon serves only operator commands. Otherwise it opens PostgreSQL and Redis and [checks the accepted installation](../mp-backend/internal/app/installation.go). A pending migration or an installation integrity failure releases the data connections and keeps the CLI available. Invalid configuration, initial connection failure or failure to bind the configured HTTP port normally aborts process startup. [Settings recovery](#installation-variables) keeps the control socket available when the previous configuration still cannot connect or bind.

When the installation is current, [application services](../mp-backend/internal/app/services.go) own the data clients, job dispatcher and monitors. The [API package](../mp-backend/internal/api/server.go) owns the HTTP server, its timeouts and drain. Native startup defaults to HTTP disabled. Compose explicitly enables HTTP on `server`. App initiates shutdown if its active HTTP serving loop fails.

The [operator controller](../mp-backend/internal/app/maintenance.go) serializes state changes. A competing operation fails immediately. Status and shutdown remain available. Maintenance blocks new application commands, persists `metadata/maintenance` under the private state directory, stops job dispatch and drains HTTP, WebSocket and admitted CLI work. It joins the workers and session monitor and closes the data clients before reporting success. Resume rechecks the installation and replaces these services under the same socket and process lock. [Operator instructions](../mp-backend/README.md#migrations-and-maintenance) describe failure states and the limits of this pause.

| Package | Contract and consequence |
| --- | --- |
| [config](../mp-backend/internal/config/config.go) | Captures original settings on daemon startup and applies [accepted replacements](#installation-variables). An explicit path takes precedence over `MPCRM_ENV_FILE`. Otherwise a native run in the checkout root or its Go module can read the root `.env`. Outside those directories it uses process variables. Process settings override file values, including explicitly empty ones. Invalid required values fail startup. Reading a file does not export its secrets to the process environment. |
| [postgres](../mp-backend/internal/postgres/service.go) | Owns a pgx connection pool and pings the configured database with the application credentials. `mpcrm postgres status` repeats the probe on the daemon's pool. The session repository owns the durable sessions table and its queries. |
| [redis](../mp-backend/internal/redis/service.go) | Owns the go-redis client. Application service and `mpcrm redis status` require an authenticated PONG. The installation identity scopes session and preference caches. Each activation uses a new session cache generation. During maintenance `cache clear` scans and unlinks only those two families under this installation's prefix. Drafts have separate ownership. |

Compose supplies the root dotenv values to the installer and Go server. There is no module-local secrets file or secret baked into either image. In a native run the Go listener defaults to loopback. Compose binds it to the container interface so Caddy can reach it.

The concrete package names identify which service is being diagnosed. Each probe is bounded to three seconds. A failed command reports a service-specific error and a nonzero exit without exposing driver messages or credentials. `mpcrm status` reports daemon lifecycle, so it can still say ready during a later data-service outage. The two service commands test current connectivity and can succeed again on the same daemon after recovery.

### Installation variables

The [configuration loader](../mp-backend/internal/config/config.go) captures the source and default of each named input at startup. It reads passwords through a separate accessor that records only a presence flag. The [projection](../mp-backend/internal/config/environment.go) includes the paths used to locate application settings, private state, the operator socket and storage trust certificates. Only inputs consumed by CRM enter the table and the saved working set. It never iterates over the process environment or forwards a dotenv document. The [variable reference](../mp-backend/README.md#environment-variables) covers scope and defaults.

The [browser route](../mp-backend/internal/api/web/environment.go) checks the current session and human administrator status on each request. Delegated grants do not apply. A missing snapshot or unavailable permission check returns 503. The integration API has no equivalent route. `GET /api/web/admin/environment` returns an array and a strong `ETag` containing the revision. Each row has an exact name, source, application method and optional unit. Public settings include their default and active value. For an override, `original` gives its underlying source and either `value` or `configured`. A secret includes only `configured` in place of those strings. The [System tab](../mp-frontend/src/workspace/Environment.tsx) filters the authorized rows locally and keeps proposed values in component memory. Server-side `pending` stays null.

`PUT /api/web/admin/environment` requires the normal origin and CSRF checks. Send `revision` from the ETag without quotes and a nonempty `changes` array. Each entry has a unique `name` and either a replacement `value` or `reset: true`. An OAuth-only save returns the updated projection and ETag immediately. Including `WORKFLOW_HTTP_ORIGINS` stages the entire batch for restart, including any OAuth changes. An empty string disables direct requests even when the process supplies an origin. Invalid changes return 400 with a safe field issue for a malformed value or failed startup check. On 409, refresh the active values and review the retained edits before saving again. A storage failure returns 503. The API never echoes a proposed secret.

The daemon opens [Settings](../mp-backend/internal/config/settings.go) under the instance lock before connecting to either data service. It validates the complete candidate through the startup parser with the original inputs captured at launch. Checking OAuth credentials is local and makes no provider request. Call `Settings.OAuth("google")` or `Settings.OAuth("yandex")` when the backend needs a client pair. An incomplete pair yields no credentials. Both rows report `oauthReady` when both parts are present. This describes configuration only. Provider sign-in and account connections have their own lifecycle.

The first successful save creates a [private encrypted file](../mp-backend/internal/config/settings_file.go) under the [installation state directory](../mp-backend/internal/app/installation_state.go). It records the accepted revision and named inputs in `settings/accepted` using AES-256-GCM with a random nonce and a dedicated `settings-key/key`. Each save serializes writers, verifies the previous file and revision, syncs a temporary file, then renames it before switching the active configuration. A missing or invalid key for an accepted file stops startup and blocks writes. The settings path is separate from metadata publication, configuration exports, database audit and notification delivery.

[Application settings](../mp-backend/internal/app/settings.go) share the operator lock with maintenance and migrations. Before committing or draining, the daemon opens temporary PostgreSQL and Redis clients, runs the read-only installation checks and verifies session identity and the anonymous sign-in state. A ten-second deadline fits the HTTP response budget. The check loads the accepted metadata, schemas, resource keys and storage assignments. It skips migrations, session reconciliation, volume initialization, workers, network deliveries and binding the occupied listener.

A restart returns 202 with a proposed `revision`. The [private journal](../mp-backend/internal/config/settings_restart.go) stores the candidate separately as `settings/trial`, encrypted with a distinct authenticated format. Before stopping service the daemon records the working set and an interrupted attempt in `settings/accepted`. Only the in-memory owner of that attempt can continue. A fresh daemon always uses the accepted version and discards any trial. No host agent or Docker access is required.

The daemon keeps the control socket and drains the old services, including the initiating HTTP request. After binding the replacement listener, it checks session readiness and sign-in, verifies the encrypted trial and atomically accepts the checked inputs before admitting traffic or starting workers. Failure leaves the previous version in force. CRM records a safe reason and attempts one launch with that version. If recovery fails, the operator can inspect [status](architecture/GO_CLI.md#status) and resume after correcting the problem. A failed drain requires operator intervention because the previous services may still hold resources.

The browser waits on authenticated GET requests, including after a lost response. It compares `X-Settings-Restart` with the attempt revision. `X-Settings-Failure` explains a rollback. On success the active ETag identifies the same revision. Only a terminal outcome triggers a page reload. The connection to a particular tab never controls promotion or recovery.

Only entries marked `override` take precedence on the next launch. Reset removes that replacement and restores the running process input, native file input or consumer default, in that order. The daemon never writes an environment variable or edits the installation file. Keep the key separate when [preserving installation state](OPERATIONS.md#backup-and-recovery).

Compose supplies application inputs through `env_file` and explicit service settings. Both appear as process values. Native file settings retain a separate source. Editing a file after startup does not alter the snapshot. Compose project and manifest selection, image references and host port mappings are outside CRM, even if passed into its container.

The `address` method marks settings that determine the trusted browser origin. `MP_CRM_HOST` and `HTTP_PORT` determine it only when `HTTP_TRUSTED_ORIGIN` is absent or empty. An explicit origin remains authoritative even if it matches the inferred value. The operator prepares the public address, port mapping and proxy separately. The table describes the effect of applying these settings and currently exposes them for reading only.

When adding a setting, select its public or secret accessor at the consumer, declare any unit and application method, and add both localized descriptions. Verify the startup projection and both access boundaries before publishing a new row.

### Following and extending an operator command

For `mpcrm echo -t hello -n 1`, read these files in order after the entry point:

1. [Application assembly](../mp-backend/internal/app/app.go) binds the client command factories to forwarding. The [diagnostic factory](../mp-backend/internal/diagnostic/commands.go) declares the command, typed options, defaults, help and argument checks once. Cobra supplies parsing and completion. There is no separate JSON command catalog or subscription bus to keep in sync.
2. The [client](../mp-backend/internal/cli/client.go) consumes local transport options. The [Unix HTTP client](../mp-backend/internal/cli/client_http.go) sends the remaining argument tokens and the caller's working directory. Keeping tokens preserves quoting boundaries already resolved by the shell, flag-like values and `--`.
3. The [control handler](../mp-backend/internal/cli/server_http.go) validates the request. App builds a fresh Cobra tree bound to the existing service instances, and the [remote executor](../mp-backend/internal/cli/cli.go) validates and runs the command. Parsing twice costs a tree and a validation pass per request. It also prevents concurrent requests from sharing mutable Cobra flags or trusting a client's checks.
4. The [echo service](../mp-backend/internal/diagnostic/echo.go) receives typed options, a context and an emit callback. Its Cobra adapter sends an item, writes the summary to the invocation's output and attaches final result data. The [stream writer](../mp-backend/internal/cli/stream.go) finishes the response when execution returns. The [renderer](../mp-backend/internal/cli/render.go) prints the result for this caller.

To add a command, extend its owning module's factory and bind its action on both the client and the daemon. A new module supplies `Commands() *cobra.Command` and joins both trees in App. Long-lived state belongs on the service. Invocation-specific flags, relative paths, writers and cancellation belong to the request. Resolve relative paths against `cli.WorkingDir(ctx)` without changing the daemon's working directory. The [test module](../mp-backend/internal/app/module_linux_test.go) exercises this extension point without adding a shipped command.

### Unix protocol and shutdown

Protocol 3 uses one HTTP `POST /command` on the Unix socket. The JSON request carries a version, an argument vector and an absolute working directory. For example:

```json
{"version":3,"args":["echo","-t","hello","-n","1"],"cwd":"/home/operator"}
```

The response is newline-delimited JSON. An `output` frame carries an exact stdout or stderr chunk. An `item` carries structured data and optional display text. A single terminal `result` contains the exit code and optional data or error. For the example above the frame sequence is:

```jsonl
{"type":"item","data":{"index":1,"text":"hello"},"text":"hello"}
{"type":"output","stream":"stdout","text":"Items sent: 1\n"}
{"type":"result","exitCode":0,"data":{"count":1}}
```

Text mode preserves the two output streams. In NDJSON mode the frames, including command stderr, go to stdout. Only the terminal result establishes completion. Losing the connection after an item leaves the operation's outcome unknown, so the client reports failure and does not replay it. Streaming commands have no overall time limit. The [transport limits](../mp-backend/internal/cli/protocol.go) bound the request to 64 KiB, a frame to 1 MiB, connection setup to two seconds, and request reads, response headers and individual writes to five seconds. Clients return exit code 0 on success, 2 for invalid usage and 1 for an ordinary failure. A domain error can supply an exit code from 1 to 255. Interrupting a CLI invocation returns 130 for SIGINT or 143 for SIGTERM. A clean foreground server shutdown on a signal returns 0. Protocol versions must match. Stop a v2 daemon with its matching binary before starting v3.

The [runtime directory](../mp-backend/internal/cli/runtime_linux.go) belongs to the OS user with mode 0700. The socket, lock and detached log use mode 0600. The regular lock file persists across normal shutdown. An exclusive file lock identifies the owner even when the listener is unreachable. After a refused or missing socket, local `status` distinguishes a free or absent lock (stopped) from a held lock (control unavailable). The check creates no files. Unsafe permissions and malformed replies are errors. Detached start re-executes the binary and waits up to 30 seconds for a compatible control response from its **own child PID**. A paused or migration-blocked child can answer while application health remains unavailable. A concurrent start cannot claim another daemon's success. This control mechanism supports Linux and WSL and assumes the operator is trusted by the local OS account.

In the [shutdown sequence](../mp-backend/internal/app/lifecycle.go), a signal or `shutdown` starts one operation. Ordinary requests are cancelled, new ordinary requests are refused and waiting shutdown calls are excluded from the drain. The daemon drains public HTTP before closing Redis and PostgreSQL. Disconnecting the initiator does not cancel cleanup. On success, the CLI sees `Waiting for active commands`, then `Shutting down` and the terminal result. Process exit and socket removal follow. The ten-second application budget includes final replies and control-server drain. Cleanup errors or deadline expiry can produce a failed shutdown. Other Compose services continue running.

Process diagnostics go to the foreground log or the detached log file. They are separate from private per-command responses. A [bounded log queue](../mp-backend/internal/app/log.go) prevents a stalled diagnostic writer from blocking shutdown, at the cost of dropping records under pressure. A caller can follow its own command. There is no subscription to the process log or promise of a progress item from each dependency.

### Installation, readiness and development builds

Docker Compose owns container creation and restart. The [interactive wizard](../deploy/install.py) selects a free project and loopback port, prepares a private environment file and checks the effective Compose configuration before publishing a new installation. The [production template](../deploy/go-production/compose.yaml) reads the same repository and tag directly from the environment for every application service. The archive builder fills `MP_CRM_IMAGE_REPOSITORY` and `MP_CRM_IMAGE_TAG` in the environment example. Source installations select the local build by revision. The wizard verifies the downloaded image against the digest in the release evidence before starting it and rechecks a changed release tag on resume. A direct Compose pull trusts the selected registry and tag. The alpha.3 archive retains its original digest anchor until the [one-time update](../deploy/INSTALL.md#update-from-alpha3). The saved installation marker identifies the directory, project, mode, image and start phase. Retrying startup preserves credentials. Browser IAM owns first administrator registration.

Both Compose configurations use the [same initialization checks](../deploy/go-dev/initialize.sh) over the server's private control socket. In production, the compiled server starts once PostgreSQL and Redis are healthy. The one-shot `install` client shares only the control directory with the server, mounted read-only. It runs without a network or database credentials. It can contact the daemon before HTTP becomes available. The daemon exclusively owns database initialization and private keys. The proxy waits for successful installer exit. Its health check verifies both the compiled React entry and anonymous API access. A failure leaves logs and state available for diagnosis. Only the server and proxy require long-running application containers.

The [development entrypoint](../deploy/go-dev/entrypoint.sh) also coordinates source revisions and prepares a writable checkout. Its startup sequence includes Vite.

1. `install` locks the installation state, prepares host-visible storage and records the requested revision. A fresh installation, starting an installed revision, finding it already running and updating to a new revision have distinct paths. An attempted return to a previously installed older revision is rejected.
2. `db` and `redis` depend on the installer **starting**. They verify an authenticated SQL query and Redis PING. The Go server starts after those checks pass and waits for its own revision to be approved. The independent `web` service checks that Vite serves its root page.
3. The server writes `serving` before `mpcrm start`. The installer waits for that revision and `mpcrm --output ndjson status` over the shared socket. Only `migration_required` triggers `mpcrm migrate status`. Only `required` then triggers `mpcrm migrate --start`. The installer allows 95 seconds for the check and 195 seconds for migration and activation. A manual pause or installation error stops the installer and leaves control with the operator.
4. Caddy starts after both Go and Vite are healthy. The installer requires `applicationState=ready` and an anonymous HTTP 401 through Caddy. The initial 120-second readiness deadline restarts after successful migration. A timeout identifies the outstanding check and suggests service logs.
5. The installer prints process status, checks the daemon's PostgreSQL and Redis connections and reads the active metadata revision through the CLI. These required commands each have a six-second timeout. The first installation also reports storage health. An unavailable storage destination can be recovered independently and does not block startup. After the required checks pass, the installer records the revision in `history` and `installed` and exits 0. Making the server wait for installer completion would deadlock this handshake. A successful detached Compose invocation alone does not prove installation finished.

The daemon owns the migration. It creates private keys on first installation, publishes metadata, installs queues, schedules, file storage and session identity, and verifies the result before activation. These stages can commit separately. After correcting an error, repeat the command to finish remaining work. Routine startup reads the accepted schema without applying pending changes. See [installation diagnostics](../mp-backend/README.md#installation-diagnostics) for the operator checks.

The [standalone preview](RELEASING.md#go-backend-preview) uses the `go-production` target. The build compiles a single executable with network access disabled after module verification. A separate runtime stage starts `mpcrm start` as UID 10001, with HTTP on port 3200. It has no development installer, source tree, Go toolchain or web client. PostgreSQL, Redis and the private state under `/var/lib/mpcrm` must survive container replacement together. The runtime directory `/run/mpcrm` is separate and disposable.

The `development` target in the [Go Dockerfile](../Dockerfile) pins the toolchain to the module version, downloads and verifies modules before copying source, and compiles a CLI invocation offline during the build. Installer and server run the same image. Its stable [PATH wrapper](../deploy/go-dev/mpcrm) invokes `go run -mod=readonly ./cmd` as the application user with a fixed runtime directory. The temporary Go executable does not need a permanent PATH entry. This simplifies development on machines without host Go, but includes the toolchain in the image and invokes Go for each command. Go source changes require an image rebuild.

The revision digest covers the copied Go sources, embedded factory metadata and module files, runtime scripts, PATH wrapper and build recipe. Changes confined to the web image, Caddyfile or host configuration do not change the digest. Database schema versions and whole-stack release versions are outside its scope. The installer tracks approved and installed revisions on disk. It neither generates migration plans nor performs transactional upgrades. Compose can replace the old server before a new revision proves ready. There is no implemented downgrade or automatic recovery of a previously running binary.

### Persistent data and job boundaries

Production uses one host directory per installation. The [production Compose file](../deploy/go-production/compose.yaml) mounts PostgreSQL and Redis under `./data/postgres` and `./data/redis`. The server mounts `./data/state` at its private state root and `./data/storage` at the nested default [file store](architecture/GO_STORAGE.md#installation-and-backup). This keeps the daemon's paths stable across versions and lets operators protect keys independently of file contents. The runtime socket lives in `./data/control`. A network-isolated, one-shot `prepare` process sets permissions on the mount directories because the server runs as UID 10001. It rejects links, a nonempty directory hidden by the nested mount and inconsistent installation markers before the databases start. Host permissions and separate file backups remain the operator's responsibility.

The alpha.3 and alpha.4 archives used project-scoped named volumes. The [transfer tool](../deploy/migrate-data.py) shares the physical backup tool's project lock and source checks. It stops writers before copying each persistent volume read-only, compares the complete trees and separates storage before switching the Compose file. It recreates the socket directory. The old volumes stay available for [rollback](../deploy/INSTALL.md#move-existing-docker-volumes-into-data). This requires temporary disk space and downtime proportional to the data size. The proxy starts only after the copied database revision and service checks pass. Rollback restores a point in time and cannot replay new writes.

Development uses the following mounts.

| Storage | Owner and reason for the boundary |
| --- | --- |
| `postgres-data`, `redis-data` | Project-scoped named volumes preserve the engines' own files across container replacement. PostgreSQL 19 and Redis 8 run independently of the Go image. This stack assumes a fresh PostgreSQL 19 cluster or a compatible existing volume. On an empty PostgreSQL volume, the [bootstrap SQL](../deploy/go-dev/10-crm-owner.sql) gives the configured database to an ordinary application login. The bootstrap administrator is separate. Changing the dotenv password does not change an existing SQL role. [Redis startup](../deploy/go-dev/start-redis.sh) enables authenticated access and append-only persistence with an every-second fsync. |
| `install-state`, `control` | Installer history and coordination files live separately from the private Unix socket, instance lock and runtime directory. Sharing the control volume lets the installer run real operator commands without publishing a management port. Machine-owned revision markers stay outside the user-editable migration directory. The server entrypoint prepares private state directories for the session identity, metadata marker and separate file storage and webhook keys before dropping privileges. |
| `./mpcrm-data` → `/data/mpcrm` | A bind mount beside Compose makes `custom/` accessible to an editor, `installer/` accessible for future migration and reversal plans, and a private `storage/` root for file-service artifacts. Installer and server share the mount. New artifact directories inherit the data root's group, and the application account owns the files and backups directories. The two containers use a group-writable umask. The installer grants the daemon write access to the object-definition directory and retains the installation group there for host editors. It does not recursively change existing files. This ease of host access makes host permissions and independent backups the operator's responsibility. |
| `caddy-data`, `caddy-config` | Caddy retains its own state separately from user files. These volumes alone do not enable HTTPS. |

The [Go metadata catalog and migrations](architecture/GO_METADATA.md) publish factory and instance definitions and own the CRM data schema. Keep instance definitions and installation state out of Git. Role assignments and group memberships belong to identity data. Per-object [access policies](architecture/ACL.md#managing-a-policy) share the metadata publication mechanism.

A normal Compose shutdown retains named volumes and bind-mounted files. Removing volumes destroys database and installation state. The [Go file service](architecture/GO_STORAGE.md) stores supplied artifacts. Scheduled database backups remain future work.

The Go daemon runs the [shared job dispatcher and scheduler](architecture/GO_JOBS.md). File copy repair and record import/export share its durable execution mechanism. [Workflows](architecture/GO_WORKFLOWS.md), [task reminders](architecture/GO_TASKS.md) and [outbound webhooks](architecture/GO_WEBHOOKS.md) use the same queues. [Maintenance](architecture/GO_CLI.md#migration-and-maintenance) drains application work before closing data connections.

### Checking the runtime contracts

The tests use the same boundaries as the application. Go files ending in `_test.go` are test-only. The `_linux_test.go` suffix also restricts them to Linux, including WSL. [Process tests](../mp-backend/cmd/process_linux_test.go) exercise the actual entry point, detached startup, lock ownership, exit status, signals and shutdown. Tests that need authenticated data services run with `-services`. The [control transport tests](../mp-backend/internal/cli/control_test.go) cover protocol failures, while [public listener tests](../mp-backend/internal/api/server_test.go) cover the separate HTTP boundary.

The [Compose integration suite](../scripts/dev/test-go-container.sh) uses a disposable project and its own ports, data and credentials. It checks installation, offline Go dependencies, data-service outages and recovery, persistence, revision handling, and browser traffic through Caddy. Isolated React tests exercise the client without Go. Browser tests can target Vite directly or use a running project's URL. A passing page test alone cannot establish that the Caddy routes or installer handshake work. Commands are in the [backend](../mp-backend/README.md#verification) and [frontend](../mp-frontend/README.md#checks) guides.

## Data Model and Configuration

Start with the [metadata model](architecture/METADATA.md). A publication produces one catalog for all readers. A request sees the accepted definition, including the installation's overrides. The following chapters follow a change from the editor to the data store.

| Responsibility | Contracts |
| --- | --- |
| Publish an edit | [Manager requests, revision checks and installation files](architecture/GO_METADATA.md), [runtime configuration](architecture/CONFIGURATION.md) |
| Define values | [Fields](architecture/FIELDS.md), [field codecs and editor validation](architecture/FIELD_VALUES_GO.md), [conditions](architecture/FIELD_RULES.md), [options](architecture/OPTIONS.md) |
| Derive values | [Expressions, lookups, rollups and draft previews](architecture/CALCULATIONS.md), [number reservations and generated fields](architecture/GO_GENERATED_VALUES.md) |
| Apply structural changes | [Physical schema](architecture/SCHEMA.md), [change planning](architecture/GO_SCHEMA_PLANS.md), [relation endpoints](architecture/RELATIONS.md) |
| Read or write data | [Records, drafts and batch operations](architecture/RECORDS.md), [transaction boundaries](architecture/TRANSACTIONS.md), [history](architecture/GO_HISTORY.md) |
| Assemble a collection | [Query execution](architecture/QUERIES.md), [request format and projections](architecture/QUERY_API_GO.md), [filters](architecture/QUERY_FILTERS_GO.md), [saved views](architecture/RECORD_VIEWS.md) |
| Transfer definitions and data | [Record exchange](architecture/RECORD_EXCHANGE.md), [CSV and XLSX jobs](architecture/GO_JOBS_API.md), [configuration ZIP input](architecture/GO_LEGACY_IMPORT.md) |

## Identity and Access Control

- [Identity](architecture/IDENTITY.md) covers accounts and the first administrator. [Authentication](architecture/AUTHENTICATION.md) covers browser sessions, sign-in limits, invitations and credential recovery.
- [Authorization](architecture/ACL.md) defines role publication, row ownership, grants on fields and attributes, and delegated administration. [API behavior](architecture/API.md) describes the HTTP boundary.
- [Integrations](architecture/INTEGRATIONS.md) use dedicated API users for v1. [Standalone outgoing webhooks](architecture/GO_WEBHOOKS.md#standalone-rules) use their publisher’s access. [Discovery](architecture/GO_OPENAPI.md) projects the contract for an authenticated key. Incoming [workflow triggers](architecture/GO_WORKFLOWS.md) and [outgoing event subscriptions](architecture/GO_WEBHOOKS.md#configure-a-subscription) have different delivery contracts.

## Cross-Cutting Mechanisms

- [Service control](architecture/GO_CLI.md), [cache ownership](architecture/CACHE.md), [durable jobs](architecture/GO_JOBS.md) and [queue operations](architecture/GO_JOBS_API.md) describe what happens during startup, normal work, failure and maintenance.
- [File storage](architecture/GO_STORAGE.md) owns placement, replicas and repair. [Storage adapters](architecture/STORAGE_ADAPTERS.md) describe provider configuration. [Attachments](architecture/GO_ATTACHMENTS.md) and [record images](architecture/GO_IMAGES.md) add binding, access checks and display variants.
- [Live updates](architecture/LIVE_UPDATES.md) deliver current record projections or invalidate active views. [Web Push](architecture/GO_PUSH.md) has a separate subscription and delivery lifecycle.

## Business Processes and Automation

[Pipeline rules](architecture/PIPELINES.md) and the [transition API](architecture/GO_PIPELINES.md) constrain changes to a record. [Workflow publication and execution](architecture/GO_WORKFLOWS.md) cover version selection, bindings, triggers, waits, approvals and recovery.

## Client Architecture and User Interface

The [React Router entry flow](architecture/CLIENT_RUNTIME.md#entry-and-navigation) handles registration and sign-in, then opens the requested [workspace route](architecture/NAVIGATION.md#entry-and-route-ownership). The [workspace preview](architecture/NAVIGATION.md#storybook-workspace) demonstrates navigation and search with local data. The [live record components](architecture/CLIENT_RUNTIME.md#live-records-in-react) can bind a saved card or a virtual table to Go when mounted by a feature screen.

| Building a feature | Contracts and examples |
| --- | --- |
| Appearance and messages | [Component conventions](architecture/CLIENT_RUNTIME.md#component-conventions), [theme documents](architecture/CLIENT_RUNTIME.md#theme-documents), [preferences](architecture/PREFERENCES.md) and [localization](architecture/LOCALIZATION.md) |
| Editing a record | [Layouts](architecture/LAYOUTS.md), [CRM fields](architecture/CLIENT_RUNTIME.md#crm-fields), [record cards](architecture/RECORD_CARDS.md), [validation](architecture/CLIENT_RUNTIME.md#field-validation-contract-for-the-editor) and the [UI design reference](architecture/UI_COMPONENTS.md) |
| Browsing records | [Authorized navigation](architecture/NAVIGATION.md), [saved views](architecture/RECORD_VIEWS.md), [tables](architecture/TABLES.md), [record view examples](architecture/CLIENT_RUNTIME.md#record-views-and-feedback) and [presentation queries](architecture/GO_PRESENTATION.md) |
| Keeping data current | [Live pages and change notifications](architecture/LIVE_UPDATES.md#go-browser-protocol), [saving a field](architecture/CLIENT_RUNTIME.md#saving-a-field) and [membership edits](architecture/RECORDS.md#atomic-membership-edits) |

## Tasks and Planning

[Task commands](architecture/GO_TASKS.md) extend the common record model with lists, dependencies, reminders and recurrence. [Resources](architecture/GO_RESOURCES.md) cover capacity, reservations and competing allocations.

## Collaboration

[Collaboration](architecture/GO_COLLABORATION.md) covers the feed, comments, mentions and personal notifications. Follow [attachment access](architecture/GO_ATTACHMENTS.md) for files and [history visibility](architecture/GO_HISTORY.md) for recorded changes.
