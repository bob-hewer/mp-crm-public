# HTTP API

The [FastAPI composition root](../../app/server/src/mp_crm/bootstrap/application.py) mounts route modules and injects application services through Dishka. Routes bind request shape and transport identity, call application services, and serialize results. The [error envelope](../../app/server/src/mp_crm/api/error_contract.py) includes a stable code, correlation ID and optional structured details. A metadata conflict asks the client to refresh the model before retrying.

### Field validation responses

The validator that rejects a unique field set supplies the reason in the API
response. The human-readable `error.message` identifies the failed check;
`details.validationMessage` carries a translation key, ordered arguments, a
field identifier and an optional row. In object settings, the rejected control
is `indexes`. The separate `details.fields` array identifies the affected
metadata fields so clients can present their display labels without exposing
values from any record. A duplicate combination and an unsupported field have
different reasons. Preserve this detail across the publisher HTTP boundary.

Consumers localize the supplied reason and associate it with the named control.
An operation-level failure can leave all field values valid. See
[page messages](UI_COMPONENTS.md#page-messages) for presentation and lifetime.


OpenAPI and Swagger UI are available through the authenticated [documentation routes](../../app/server/src/mp_crm/api/documentation_routes.py). The OpenAPI projection combines the base schema with the requesting actor's effective physical objects and permitted API actions. Responses bypass shared caching. Browser mutations follow the same origin and CSRF policy when invoked from Swagger UI. The current Swagger UI page loads its assets from FastAPI's configured CDN defaults.

The main application surface is under `/api`. The [health adapter](../../app/server/src/mp_crm/api/health.py) separates process liveness at `/api/health/live` from readiness at `/api/health/ready`. Public integration actions, archive operations and authentication have their own request and authorization contracts.

## Browser entry point

[The Caddy configuration](../../deploy/Caddyfile) serves the static frontend
in production and forwards frontend traffic to Vite in development. It
always routes `/api` and its descendants to the internal FastAPI service on
the same browser origin. API WebSocket upgrades are restricted to `/api/live`.
HTTP and SSE responses stream through the proxy. The browser's Origin,
session cookie and CSRF header reach the backend unchanged. The edge
discards incoming forwarding headers on API requests. Authentication, CSRF,
and [private file access](FILES.md) are enforced by the backend. The edge
has no attachment or configuration mount.

Only the immutable client build directory is served in production. Image
builds reject symlinks and other nonregular entries in that directory.
Caddy excludes dot paths and source maps, serves built assets with immutable
caching, and sends the SPA document for extensionless HTML navigations.
The production document uses a same-origin content security policy. Backend
errors pass through unchanged. If Caddy cannot complete an API round trip
before response headers arrive, it returns the `API_UNAVAILABLE` error
envelope with status 502 and a request correlation ID.

For archive preview and restore POSTs, Caddy requests `100 Continue` over a
dedicated HTTP/1.1 upstream connection. Uvicorn authorizes the operation and
checks the declared size before reading the body. An early final response
closes the upstream connection so the archive body stays at the edge.
Caddy bounds the upstream read wait to 120 seconds, shorter than the
transport's Expect fallback. Once Uvicorn sends Continue, the same read
timeout limits the wait for final response headers during an archive upload.
