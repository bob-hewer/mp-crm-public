# MP CRM Architecture

MP CRM is a metadata-driven application. Factory and custom objects share record, relation, access and presentation mechanisms. Factory features such as identity, tasks and resource planning add domain rules to those mechanisms. [Product requirements](REQUIREMENTS.md) and the [roadmap](ROADMAP.md) describe the intended behavior and direction. This branch contains a Go/React development stack alongside the earlier Python/Vue release implementation. Their deployment and runtime contracts are described separately below.

## Runtime Boundaries

### Go and React development stack

For this stack, start with [browser access](#browser-access-and-frontend-development), [Go services](#go-process-and-service-ownership), [the path of a command](#following-and-extending-an-operator-command), [the wire protocol](#unix-protocol-and-shutdown), [installer readiness](#installation-readiness-and-development-builds) or [persistent storage](#persistent-data-and-job-boundaries).

There are two ways into this application. A browser reaches Caddy over TCP. An operator runs `mpcrm` under the daemon's OS account and reaches the daemon over a Unix socket. The browser has no route to the control socket. The Go listener hosts the [browser and integration APIs](#browser-and-integration-api-contracts). The React entry page can render without making an API call.

| Caller | Destination | What crosses the boundary |
| --- | --- | --- |
| Browser | `localhost:${HTTP_PORT}` → `proxy:80` | HTTP and the development hot-reload WebSocket on one origin |
| Caddy | `server:3200` | Requests for `/api` and `/api/*`, with the original path |
| Caddy | `web:3201` | Other HTTP requests and WebSocket upgrades for the React development server |
| CLI or installer | `control.sock` | One operator command and its private response stream |
| Go daemon | `db` and `redis` | Authenticated PostgreSQL and Redis connections owned by their respective services |

The [Compose file](../docker-compose.yaml) is the runnable topology. See the [backend guide](../mp-backend/README.md#development-container) for starting it and the [frontend guide](../mp-frontend/README.md) for running the client on its own. The following sections through [runtime checks](#checking-the-runtime-contracts) describe the rewrite. The [Python/Vue release stack](#pythonvue-release-stack) and the domain chapters linked further down describe the earlier implementation unless they explicitly identify a Go or React implementation.

### Browser access and frontend development

`MP_CRM_HOST` is the accepted public hostname, without scheme, path or port. `HTTP_PORT` is the **host port published by Caddy**, defaulting to 3200 on loopback. The matching backend port number is incidental. An operator can put two checkouts on different host ports while both keep the same internal service addresses. The earlier release setting `MP_CRM_URL` denotes a complete public origin. The new stack reads `MP_CRM_HOST` and `HTTP_PORT` separately. Neither Go nor Vite publishes a browser port in Compose. PostgreSQL and Redis have separate loopback publications so developers can use native database tools.

The [development Caddyfile](../deploy/go-dev/Caddyfile) rejects other hosts with HTTP 421. Unknown API paths, including `/api/`, return 404. Other paths reach the React client so that browser routes work on direct visits and reloads. The [proxy probe](../deploy/go-dev/probe-proxy.sh) sends the configured Host header to the web session endpoint and expects its anonymous 401 through Caddy. This exercises the upstream connection without introducing a public health endpoint. A wrong host or an unreachable upstream fails the probe. It does not check database operations or whether the browser can render the page.

Caddy gives the browser a single origin for UI, API and hot reload. Both Caddy and Nginx can proxy traffic and serve static files. Caddy is already used by the earlier release and can manage certificate issuance and renewal when it is responsible for a public domain. The current configuration deliberately serves plain HTTP in development. It relies on Vite to serve assets from source. Serving a built React bundle directly from Caddy and terminating public HTTPS are production deployment options. Neither is configured by this development Compose file. An external TLS proxy may forward to the loopback HTTP port, so that port alone does not determine the public URL.

The [web image](../mp-frontend/Dockerfile) installs dependencies from the frontend lockfile. Compose mounts the source, translations, public assets, HTML entry and [Vite configuration](../mp-frontend/vite.config.ts) read-only. React Fast Refresh applies component edits in the browser without an image rebuild. Changing dependencies requires rebuilding the image. Vite receives the configured hostname and no database credentials. It uses a fixed internal port and exits if that port is occupied. Compose checks that Vite can serve `/` before starting Caddy. This check can succeed even if client JavaScript fails in the browser.

The [React client runtime](architecture/CLIENT_RUNTIME.md#react-development-client) describes the landing page, localization, state ownership and installed feature libraries. Operator CLI messages remain in English.

### Browser and integration API contracts

[App](../mp-backend/internal/app/http.go) injects two independently constructed handlers into [one listener](../mp-backend/internal/api/server.go). A literal path prefix selects the handler before credential parsing. Each child owns its route table, allowed methods, HTTP types and errors. There is no common command catalog or automatic publication of service methods. Two operations may have the same relative name. Adding a screen or changing its DTO does not add or change an integration endpoint.

| Boundary | Credentials and response contract |
| --- | --- |
| [`/api/web`](../mp-backend/internal/api/web/router.go) | Server-side session cookie only. Any Authorization header on an operation is rejected, including when a valid cookie is present. The browser contract can evolve with the React client. |
| [`/api/v1`](../mp-backend/internal/api/v1/router.go) | A single `Authorization: Bearer …` header identifies the API key. Cookies are ignored and never refreshed, even if the key is rejected. The versioned [OpenAPI document](../mp-backend/internal/api/v1/openapi.json) describes the external contract. Breaking route, status, schema or authentication changes require a new version. |

The initial public operation is `GET /api/v1`. Its successful representation is `{"version":"v1"}`. It authenticates an integration without exposing account or CRM data. An absent, malformed or rejected key yields 401 with a Bearer challenge. If the key service is unavailable, a well-formed credential yields 503. Integration clients get no cross-origin browser grants by default. There are no public login, IAM, metadata or layout routes.

The [web IAM adapter](../mp-backend/internal/api/web/session.go) uses the PostgreSQL account repository for registration and password sign-in. A successful login issues a durable session for a human User. A short-lived, single-use challenge binds the login request to the browser. The [password sign-in limits](architecture/AUTHENTICATION.md#password-sign-in-limits-in-go) govern consecutive failures, client IP attribution and administrator resets. A human administrator or the holder of a delegated [API-key administration grant](architecture/ACL.md#file-and-administration-permissions) can issue a key at `POST /api/web/admin/api-keys` with a name and a list of scopes. Each key has a dedicated credential-free API user and its secret is returned once. The database retains the secret digest. With the same grant, send an empty `POST /api/web/admin/api-keys/{id}/rotate` without an idempotency header to issue a fresh secret once. This invalidates the previous credential generation and preserves the API user, scopes, role assignments and subscriptions. If the response is lost, rotate again. Revocation uses `DELETE /api/web/admin/api-keys/{id}` and preserves the actor identity used in audit fields. A revoked key cannot be rotated.

| Web operation | Browser contract |
| --- | --- |
| `GET /api/web/iam/auth` | Read the entry state. Return 200 with `state` set to `authenticated`, `login_required` or `setup_required`. Only the authenticated response includes `subjectId` and the session’s `csrfToken`. Send no cookies or redirects. Successfully validating an existing session records activity under its renewal policy. |
| `GET /api/web/iam/register` | Read-only hint `firstAdminAvailable` for the setup screen. This request is optional and does not reserve the administrator slot. |
| `POST /api/web/iam/register` | Submit JSON with `login`, `password` and an optional `invitationKey`. Both initial setup and invitation redemption return 201 on success. Registration does not read or issue a session cookie. Sign in separately. |
| `POST /api/web/iam/login/challenge` | With a trusted origin, request an anonymous challenge. The response sets an opaque challenge cookie and returns `csrfToken`. It does not create an authenticated session. |
| `POST /api/web/iam/login` | Supply the challenge cookie, `X-CSRF-Token` and JSON containing `login`, `password` and optional [`rememberMe`](architecture/AUTHENTICATION.md#browser-credentials-in-go). IAM must verify the credentials and atomically consume the challenge. A successful response expires the challenge cookie, sets a fresh session cookie and returns a fresh CSRF token. |
| `GET /api/web/iam/session` | Describe the authenticated browser session with `subjectId` and `csrfToken`. Read-only requests do not require an Origin header. |
| `POST /api/web/iam/logout` | Require the session cookie, a trusted origin and its CSRF header. Return 204 and expire the cookie only after IAM confirms server-side revocation. |

For navigation and lists, use the [object catalog and row actions](architecture/QUERY_API_GO.md#object-catalog-and-row-actions), [saved views](architecture/QUERY_API_GO.md#saved-views), [trash](architecture/RECORDS.md#trash-and-restoration) and [batch commands](architecture/RECORDS.md#selecting-and-changing-multiple-records).

For editors, combine [draft results](architecture/CALCULATIONS.md#private-draft-results) and [creation defaults](architecture/FIELD_VALUES_GO.md#creation-defaults) with the [authorized record schema](architecture/QUERY_API_GO.md#record-schema-for-editors), [dynamic conditions](architecture/FIELD_VALUES_GO.md#dynamic-rules) and [relation candidates](architecture/QUERY_API_GO.md#relation-candidates).

For table reads, start with [query planning and pagination](architecture/QUERIES.md#go-record-queries), the [two HTTP contracts](architecture/QUERY_API_GO.md) and [filter syntax and semantics](architecture/QUERY_FILTERS_GO.md). Both adapters authorize a read even though the query body uses POST. Browser request-forgery checks still apply.

Generate an offline OpenAPI 3.1 description for the Go browser routes from `mp-backend`:

```sh
go run ./tools/webopenapi -origin http://localhost:3300 > /tmp/mpcrm-web-openapi.json
```

Open the file with a local OpenAPI viewer such as Swagger UI. Set `-origin` to the installation's trusted origin for the correct cookie names. Generation uses no server, credentials, database or instance metadata. The file describes the browser's session and challenge cookies, CSRF, metadata and ACL revisions, shared record schemas and browser-only [creation drafts](../mp-backend/tools/webopenapi/drafts.json). The generated contract includes queue settings, owner run history, bulk import and export formats, and storage assignments. Consult the [provider guide](architecture/STORAGE_ADAPTERS.md) for the contents of adapter-specific options. Object-specific fields depend on the published catalog. The browser document is available offline. An integration can request [its authorized OpenAPI document](architecture/GO_OPENAPI.md) at `GET /api/v1/openapi.json`. The Go service exposes no Swagger UI.

When adding a browser-only path, update the [browser operation catalog](../mp-backend/tools/webopenapi/catalog.go). The generator obtains shared record operations from the public contract and checks each documented path and its full method set against the browser router. Run `go test ./tools/webopenapi` in the Go module after changing either contract.

The browser and Go share one origin, so the browser uses a server-side session. The versioned API accepts integration keys independently. Federated sign-in could later establish the same session through an external identity provider. No OAuth server is required for local accounts.

The entry check first considers the session. A valid session is sufficient even when registration status is unavailable. An absent, expired or revoked session leads to a registration availability check. Only affirmative evidence of a pristine installation produces `setup_required`. A failure to determine the state returns 503. Checking the entry state never allocates a login challenge. Requesting the challenge separately protects the password form from login CSRF without issuing credentials during navigation. See the [OWASP guidance on login forms](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html#possible-csrf-vulnerabilities-in-login-forms).

The [registration policy](../mp-backend/internal/iam/registration.go) enforces [initial account registration](REQUIREMENTS.md#initial-account-registration) inside a storage transaction. With the key omitted it requires the storage adapter to establish all three eligibility conditions in that requirement. The account check counts human accounts. The separate business-data check must exclude `User` records, factory definitions, installation markers and temporary authentication state. A supplied key always selects invitation redemption. It cannot fall back to administrator creation. The object layer must validate the invited identity, apply the account password policy and consume a still-valid single-use invitation atomically with creation. The client cannot select privileges.

Account creation, role assignment and a durable installation marker must commit together. Imports and any other first writes of users or business data must coordinate on that same installation lock. This prevents a second request from winning after an earlier form check or a partial setup. Once recorded, the marker survives deletion of all records. The [PostgreSQL account adapter](../mp-backend/internal/postgres/accounts.go) holds the registration seal, invitations and administrator grants in the private `mpcrm_iam` schema. The User record and its Argon2id verifier belong to CRM storage. Failure to establish registration eligibility returns 503. Restrict access to a new deployment until its operator creates the first administrator. Open registration alone cannot identify the intended operator. A missing invitation on a closed installation or a rejected invitation returns 403.

Session identifiers stay in host-only HttpOnly cookies with path `/` and SameSite=Lax. With a trusted HTTPS origin the cookies use Secure and the `__Host-` prefix. Local plain HTTP uses separate cookie names. Names include a digest of the configured origin because browsers share cookies across ports on the same host. This avoids accidental collisions between worktrees. Untrusted tenants need separate hosts. Credential responses are not cacheable.

Registration uses no ambient credential. It requires JSON and a trusted source, and never needs a login challenge. Cookie-authenticated mutations also require the CSRF token bound to the session. Web mutations compare the Origin exactly with the configured external origin. Only if Origin is absent may the Referer supply the origin. Unknown sources and `Origin: null` are rejected. Forwarded headers never establish the trusted origin. The trusted origin defaults to HTTP with the configured public hostname and published port. Use `HTTP_TRUSTED_ORIGIN` for an external TLS terminator. When Docker allocates a host port dynamically and no exact override is supplied, browser mutations are denied. A web preflight checks the known route, configured origin, method and permitted headers without invoking IAM. A CORS grant alone never authorizes a mutation.

Both transports pass a verified [IAM principal](../mp-backend/internal/iam/principal.go) to the same [record repository](architecture/RECORDS.md#go-record-api). The record API rechecks the human identity or live key inside each transaction. Record operations use `records:read` and/or `records:write` scopes. [File transfers](architecture/GO_STORAGE.md) have separate per-purpose scopes. An empty scope set permits only the version resource. Writes that return a record require read access as well. System field restrictions remain effective on both transports. Both APIs enforce the [object, row, field and attribute permissions](architecture/ACL.md) of the authenticated User. A key scope alone grants no access to CRM data. The client uses `/api/web`. Integration endpoints remain a separate contract.

### Durable browser sessions

PostgreSQL owns the lifetime of each issued session. One row in `mpcrm_web_sessions` represents one login. An indexed `subject_id` allows several sessions for the same user. The account adapter supplies the UUID of the authenticated User. Every browser session lookup verifies the live session digest and the active human account together. See [credential changes, rotation and revocation](architecture/AUTHENTICATION.md#browser-credentials-in-go). The guarded session table retains its existing schema and history. Stale or nonhuman subjects are refused, including on Redis cache hits. Each row records creation, activity, expiry and revocation times, the issuance policy, optional IP and user agent, and CSRF verification data. Only the digest of the random session secret goes into storage. The issuer must obtain client addresses through trusted proxy configuration. User agents and IPs are descriptive and confer no permissions. The service keeps expired and revoked rows for history. Retention and permission-controlled reporting are future work. Last activity approximates recent use and cannot tell whether a tab is still open.

On a fresh installation the daemon initializes the session table once. An upgrade adopts a matching existing table without changing its rows. The [schema guard](../mp-backend/internal/postgres/schema.go) records an installation UUID, the original PostgreSQL table OID and its structural fingerprint. A second copy of the UUID lives outside PostgreSQL and Redis. An established installation with a missing table, a replacement table of the same name or an unexpected guard identity cannot silently initialize an empty store.

The [session monitor](../mp-backend/internal/postgres/session_monitor.go) commits `LISTEN mpcrm_session_changes` before reconciling active sessions. A PostgreSQL trigger emits only the session digest on committed inserts, updates and deletes. If the digest changes, it invalidates both keys. A truncate invalidates the entire local index. No cookie, CSRF token or session data travels on the notification channel. The hint tells IAM to discard its local proof. Redis entries without that proof must be revalidated against SQL. This permits writes through independent database connections, including a future management CLI. Delivery is asynchronous. The browser account check still rejects a revoked or rotated session before its cache invalidation arrives. A notification alone never grants access or establishes destructive loss.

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
| [Data exchange](architecture/GO_JOBS_API.md#csv-and-xlsx-exchange) | File-based record exchange and [earlier configuration archives](architecture/GO_LEGACY_IMPORT.md). | The adapters translate source values for the same record commands and definition publisher. |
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

Startup takes the private instance lock and socket, reads configuration and checks the manual pause marker before opening any data connections. With the marker present the daemon serves only operator commands. Otherwise it opens PostgreSQL and Redis and [checks the accepted installation](../mp-backend/internal/app/installation.go). A pending migration or an installation integrity failure releases the data connections and keeps the CLI available. Invalid configuration, initial connection failure or failure to bind the configured HTTP port aborts process startup.

When the installation is current, [application services](../mp-backend/internal/app/services.go) own the data clients, job dispatcher and monitors. The [API package](../mp-backend/internal/api/server.go) owns the HTTP server, its timeouts and drain. Native startup defaults to HTTP disabled. Compose explicitly enables HTTP on `server`. App initiates shutdown if its active HTTP serving loop fails.

The [operator controller](../mp-backend/internal/app/maintenance.go) serializes state changes. A competing operation fails immediately. Status and shutdown remain available. Maintenance blocks new application commands, persists `metadata/maintenance` under the private state directory, stops job dispatch and drains HTTP, WebSocket and admitted CLI work. It joins the workers and session monitor and closes the data clients before reporting success. Resume rechecks the installation and replaces these services under the same socket and process lock. [Operator instructions](../mp-backend/README.md#migrations-and-maintenance) describe failure states and the limits of this pause.

| Package | Contract and consequence |
| --- | --- |
| [config](../mp-backend/internal/config/config.go) | Loads typed settings once on daemon startup. An explicit path takes precedence over `MPCRM_ENV_FILE`. Otherwise a native run in the checkout root or its Go module can read the root `.env`. Outside those directories it uses process variables. Process settings override file values, including explicitly empty ones. Invalid required values fail startup. Reading a file does not export its secrets to the process environment. |
| [postgres](../mp-backend/internal/postgres/service.go) | Owns a pgx connection pool and pings the configured database with the application credentials. `mpcrm postgres status` repeats the probe on the daemon's pool. The session repository owns the durable sessions table and its queries. |
| [redis](../mp-backend/internal/redis/service.go) | Owns the go-redis client. Application service and `mpcrm redis status` require an authenticated PONG. The installation identity scopes session and preference caches. Each activation uses a new session cache generation. During maintenance `cache clear` scans and unlinks only those two families under this installation's prefix. Drafts have separate ownership. |

Compose supplies the root dotenv values to the installer and Go server. There is no module-local secrets file or secret baked into either image. In a native run the Go listener defaults to loopback. Compose binds it to the container interface so Caddy can reach it.

The concrete package names identify which service is being diagnosed. Each probe is bounded to three seconds. A failed command reports a service-specific error and a nonzero exit without exposing driver messages or credentials. `mpcrm status` reports daemon lifecycle, so it can still say ready during a later data-service outage. The two service commands test current connectivity and can succeed again on the same daemon after recovery.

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

Docker Compose owns container creation and restart. The one-shot [installer](../deploy/go-dev/entrypoint.sh) coordinates an application revision and checks readiness from inside the project. It needs no Docker host socket or generated Compose file.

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

| Storage | Owner and reason for the boundary |
| --- | --- |
| `postgres-data`, `redis-data` | Project-scoped named volumes preserve the engines' own files across container replacement. PostgreSQL 19 and Redis 8 run independently of the Go image. This stack assumes a fresh PostgreSQL 19 cluster or a compatible existing volume. There is no migration from the earlier PostgreSQL major version. On an empty PostgreSQL volume, the [bootstrap SQL](../deploy/go-dev/10-crm-owner.sql) gives the configured database to an ordinary application login. The bootstrap administrator is separate. Changing the dotenv password does not change an existing SQL role. [Redis startup](../deploy/go-dev/start-redis.sh) enables authenticated access and append-only persistence with an every-second fsync. |
| `install-state`, `control` | Installer history and coordination files live separately from the private Unix socket, instance lock and runtime directory. Sharing the control volume lets the installer run real operator commands without publishing a management port. Machine-owned revision markers stay outside the user-editable migration directory. The server entrypoint prepares private state directories for the session identity, metadata marker and separate file storage and webhook keys before dropping privileges. |
| `./mpcrm-data` → `/data/mpcrm` | A bind mount beside Compose makes `custom/` accessible to an editor, `installer/` accessible for future migration and reversal plans, and a private `storage/` root for file-service artifacts. Installer and server share the mount. New artifact directories inherit the data root's group, and the application account owns the files and backups directories. The two containers use a group-writable umask. The installer grants the daemon write access to the object-definition directory and retains the installation group there for host editors. It does not recursively change existing files. This ease of host access makes host permissions and independent backups the operator's responsibility. |
| `caddy-data`, `caddy-config` | Caddy retains its own state separately from user files. These volumes alone do not enable HTTPS. |

The [Go metadata catalog and migrations](architecture/GO_METADATA.md) publish factory and instance definitions and own the CRM data schema. Keep instance definitions and installation state out of Git. Role assignments and group memberships belong to identity data. Per-object [access policies](architecture/ACL.md#managing-a-policy) share the metadata publication mechanism.

A normal Compose shutdown retains named volumes and bind-mounted files. Removing volumes destroys database and installation state. The [Go file service](architecture/GO_STORAGE.md) stores supplied artifacts. Scheduled database backups remain future work.

The Go daemon runs the [shared job dispatcher and scheduler](architecture/GO_JOBS.md). File copy repair and record import/export share its durable execution mechanism. The [Python job system](architecture/JOBS.md) remains specific to the earlier stack.

### Checking the runtime contracts

The tests use the same boundaries as the application. Go files ending in `_test.go` are test-only. The `_linux_test.go` suffix also restricts them to Linux, including WSL. [Process tests](../mp-backend/cmd/process_linux_test.go) exercise the actual entry point, detached startup, lock ownership, exit status, signals and shutdown. Tests that need authenticated data services run with `-services`. The [control transport tests](../mp-backend/internal/cli/control_test.go) cover protocol failures, while [public listener tests](../mp-backend/internal/api/server_test.go) cover the separate HTTP boundary.

The [Compose integration suite](../scripts/dev/test-go-container.sh) uses a disposable project and its own ports, data and credentials. It checks installation, offline Go dependencies, data-service outages and recovery, persistence, revision handling, and browser traffic through Caddy. Isolated React tests exercise the client without Go. Browser tests can target Vite directly or use a running project's URL. A passing page test alone cannot establish that the Caddy routes or installer handshake work. Commands are in the [backend](../mp-backend/README.md#verification) and [frontend](../mp-frontend/README.md#checks) guides.

### Python/Vue release stack

The [Vue application](../app/client/src/bootstrap/main.ts) uses typed HTTP adapters for server state. The [Caddy web service](architecture/API.md#browser-entry-point) serves the built application and forwards API traffic to the backend. The [FastAPI process](../app/server/src/mp_crm/bootstrap/application.py) mounts HTTP and live routes and assembles application services. The services own permissions and domain commands, while persistence adapters and database constraints enforce storage and transaction contracts.

PostgreSQL is the authoritative store for application state, including durable jobs. The [worker entry point](../app/server/src/mp_crm/bootstrap/worker_cli.py) consumes committed work through the same application contracts. Runtime processes can delegate privileged configuration and restore activity to separately configured hosts. Redis can accelerate prepared reads, and file content uses private storage configured for the deployment. See [operations](OPERATIONS.md) for topology and service management.

The interactive installers prepare an isolated Compose project. Compose gates application and worker startup on the one-shot installer and application readiness. One ordinary PostgreSQL owner serves the installer, application and worker. The application handles authorized configuration publication and archive import on that connection. The [deployment bundle](RELEASING.md#building-release-artifacts) records the verified image digest, and the operator selects version tags in `.env`. See [operation and recovery](OPERATIONS.md) for the responsibilities of the installer and the operator.

[Factory resources](../app/resources) ship with the application. An installation owns its applied metadata configuration and user data. The model crosses process and client boundaries through revision-aware projections.

## Data Model and Configuration

- [FIELD_VALUES_GO](architecture/FIELD_VALUES_GO.md) — Go record values, normalization, validation and supported field operations.
- [GO_ATTACHMENTS](architecture/GO_ATTACHMENTS.md) — binding uploads to records, drafts, comments and profiles in the browser and integration APIs.
- [GO_IMAGES](architecture/GO_IMAGES.md) — image formats, crop coordinates, limits and generated variants.
- [GO_STORAGE](architecture/GO_STORAGE.md) — file transfer, reusable connections, durable repair, administration and status.
- [GO_GENERATED_VALUES](architecture/GO_GENERATED_VALUES.md) — number and UUID allocation, draft reservations and reuse.
- [GO_SCHEMA_PLANS](architecture/GO_SCHEMA_PLANS.md) — background preparation, resumable backfill and activation of a catalog revision.
- [GO_METADATA](architecture/GO_METADATA.md) — Go factory definitions, object and field protection, storage binding and publication.
- [METADATA](architecture/METADATA.md) — Python metadata model, object definitions, identifiers, system resources, and registry.
- [CONFIGURATION](architecture/CONFIGURATION.md) — configuration sources, editing, validation, publication, and revision management.
- [SCHEMA](architecture/SCHEMA.md) — physical database structure, schema generation and evolution, indexes, and migrations.
- [FIELDS](architecture/FIELDS.md) — field types, value formats, settings, default values, and conversions.
- [FIELD_RULES](architecture/FIELD_RULES.md) — conditional visibility, requiredness, editability, and validation of proposed record values against related fields.
- [OPTIONS](architecture/OPTIONS.md) — option lists, catalogs, option sources, and availability rules.
- [RELATIONS](architecture/RELATIONS.md) — relation types, cardinality, inverse and polymorphic relations, and relation mutations.
- [RECORDS](architecture/RECORDS.md) — record creation, modification, deletion, restoration, and lifecycle.
- [QUERIES](architecture/QUERIES.md) — record retrieval, filtering, search, sorting, pagination, projections, and data hydration.
- [CALCULATIONS](architecture/CALCULATIONS.md) — formulas, lookups, rollups, expression typing, dependencies, and recalculation.
- [RECORD_EXCHANGE](architecture/RECORD_EXCHANGE.md) — record data import, export, and transformation.
- [CONFIGURATION_TRANSFER](architecture/CONFIGURATION_TRANSFER.md) — configuration archives, application-level data transfer, and restoration.

## Identity and Access Control

- [IDENTITY](architecture/IDENTITY.md) — users, accounts, invitations, profiles, and virtual identities.
- [AUTHENTICATION](architecture/AUTHENTICATION.md) — authentication, passwords, sessions, tokens, API keys, and request protection.
- [ACL](architecture/ACL.md) — roles, groups, access policies, record ownership, and authorization of operations on objects, records, fields, and actions.

## Cross-Cutting Mechanisms

- [TRANSACTIONS](architecture/TRANSACTIONS.md) — transaction boundaries, Unit of Work, locking, concurrency, and command idempotency.
- [AUDIT](architecture/AUDIT.md) — change tracking, execution context, authorship, and operation history.
- [Go record views](architecture/GO_PRESENTATION.md) and [pipelines](architecture/GO_PIPELINES.md) — kanban, calendars, analytics, capacity, transition commands and stage history.
- [Go workflows](architecture/GO_WORKFLOWS.md) — actions, publication, triggers, execution, forms and approvals.
- [Go integrations](architecture/GO_WEBHOOKS.md) and [API discovery](architecture/GO_OPENAPI.md) — subscriptions, delivery, recovery and authorized schemas.
- [Go background jobs](architecture/GO_JOBS.md) and [jobs web API](architecture/GO_JOBS_API.md) — queue management, schedules, run history, bulk transfers and recovery.
- [Python background jobs](architecture/JOBS.md) — background execution in the earlier release stack.
- [CACHE](architecture/CACHE.md) — server-side caching, Redis, cache keys, revisions, and cache refresh mechanisms.
- [GO_HISTORY](architecture/GO_HISTORY.md) — transactional change journal and filtered card history.
- [GO_COLLABORATION](architecture/GO_COLLABORATION.md) — discussions, favorites and the personal inbox.
- [GO_PUSH](architecture/GO_PUSH.md) — subscriptions and encrypted Web Push wake-ups.
- [LIVE_UPDATES](architecture/LIVE_UPDATES.md) — change events, subscriptions, WebSocket communication, and client-side data invalidation.
- [API](architecture/API.md) — HTTP contracts, request and response formats, error handling, and OpenAPI.
- [INTEGRATIONS](architecture/INTEGRATIONS.md) — external integrations, event subscriptions, webhooks, and event delivery.
- [LOCALIZATION](architecture/LOCALIZATION.md) — localization of the user interface and custom resources, translation storage, and key resolution.

## Business Processes and Automation

- [WORKFLOWS](architecture/WORKFLOWS.md) — workflow graph definitions, nodes, triggers, expressions, data bindings, validation, and publication.
- [WORKFLOW_EXECUTION](architecture/WORKFLOW_EXECUTION.md) — graph execution, checkpoints, execution context, nested calls, timers, and human-in-the-loop interactions.
- [ACTIONS](architecture/ACTIONS.md) — custom actions, scopes, placement, parameters, and invocation.
- [PIPELINES](architecture/PIPELINES.md) — stage models, transitions, conditions, transition effects, and history.

## Client Architecture and User Interface

- Client runtime — [React development client](architecture/CLIENT_RUNTIME.md#react-development-client) and [Python/Vue release client](architecture/CLIENT_RUNTIME.md#pythonvue-release-client).
- [UI_COMPONENTS](architecture/UI_COMPONENTS.md) — the field-by-field Nuxt UI reference, editing states, placement of actions, menus, source contexts, icons and pointer interactions.
- [NAVIGATION](architecture/NAVIGATION.md) — application shell, routing, menus, sidebar navigation, and breadcrumbs.
- [LAYOUTS](architecture/LAYOUTS.md) — layout model, widgets, sections, layout editor, geometry, and rendering.
- [RECORD_CARDS](architecture/RECORD_CARDS.md) — record cards, creation, inline editing, drafts, panels, and dialogs.
- [RECORD_VIEWS](architecture/RECORD_VIEWS.md) — shared record view mechanisms, view switching, data preparation, and reuse.
- [TABLES](architecture/TABLES.md) — tables, mini-tables, columns, record selection, and table editing.
- [KANBAN](architecture/KANBAN.md) — grouping, columns, card ordering, movement, and conflict handling.
- [CALENDAR](architecture/CALENDAR.md) — calendar projections, field mappings, events, movement, and the global calendar.
- [ANALYTICS](architecture/ANALYTICS.md) — dashboards, analytical widgets, aggregates, metrics, and filter scopes.
- [PREFERENCES](architecture/PREFERENCES.md) — user preferences, preference scopes, storage, and application.

## Tasks and Planning

- [TASKS](architecture/TASKS.md) — task model, lists, folders, subtasks, boards, distribution, and CRM relationships.
- [TASK_PLANNING](architecture/TASK_PLANNING.md) — deadlines, schedules, task dependencies, recurrence, reminders, and Gantt charts.
- [RESOURCE_PLANNING](architecture/RESOURCE_PLANNING.md) — resources, reservations, occupancy, working hours, resource utilization, and scheduling conflicts.

## Collaboration

- [COLLABORATION](architecture/COLLABORATION.md) — comments, discussions, and user collaboration in the context of records.
- [FILES](architecture/FILES.md) — file storage, attachments, uploads, retrieval, bindings, and cleanup.
- [NOTIFICATIONS](architecture/NOTIFICATIONS.md) — notifications, categories, delivery, read state, and Web Push.
