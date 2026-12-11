# HTTP API

This chapter describes the Python/Vue release stack. See the [Go and React architecture](../ARCHITECTURE.md#browser-and-integration-api-contracts) for the implementation on the rewrite branch.

The [FastAPI composition root](../../app/server/src/mp_crm/bootstrap/application.py) mounts route modules and injects application services through Dishka. Routes bind request shape and transport identity, call application services, and serialize results. The [error envelope](../../app/server/src/mp_crm/api/error_contract.py) includes a stable code, correlation ID and optional structured details. A metadata conflict asks the client to refresh the model before retrying.

### Field validation responses

The validator that rejects a unique field set supplies the reason in the API
response. The human-readable `error.message` identifies the failed check;
`details.validationMessage` carries a translation key, ordered arguments, a
field identifier and an optional row. In object settings, the rejected control
is `indexes`. The separate `details.fields` array identifies the affected
metadata fields so clients can present their display labels without exposing
values from any record. A duplicate combination and an unsupported field have
different reasons. Preserve the reason through the application service and the
HTTP error envelope, including when a standalone deployment uses the optional
publication proxy.

Record writes identify the rejected record field in the same envelope. A
single diagnostic can be carried in `validationMessage` or the existing
`validationMessages` array. Multiple independent failures use the array.
Consumers process every supplied field and reason. A dynamic predicate
returns its configured explanation as a text argument. A validation refusal
rolls back the write, including earlier changes in the same transaction.

A uniqueness or relation cardinality conflict on record creation, patch or
batch patch returns HTTP 409. Its diagnostics identify the submitted,
readable fields involved on the edited object, including an inverse link.
Stored values and physical constraint names stay private.

Consumers localize the supplied reason and associate it with the named control.
An operation-level failure can leave all field values valid. See
[page messages](UI_COMPONENTS.md#page-messages) for presentation and lifetime.


OpenAPI and Swagger UI are available through the authenticated [documentation routes](../../app/server/src/mp_crm/api/documentation_routes.py). The OpenAPI projection combines the base schema with the requesting actor's effective physical objects and permitted API actions. Responses bypass shared caching. Browser mutations follow the same origin and CSRF policy when invoked from Swagger UI. The current Swagger UI page loads its assets from FastAPI's configured CDN defaults.

The main application surface is under `/api`. The [health adapter](../../app/server/src/mp_crm/api/health.py) separates process liveness at `/api/health/live` from readiness at `/api/health/ready`. Public integration actions, archive operations and authentication have their own request and authorization contracts.

### Related creation drafts

Record creation and creation in a Kanban lane accept an optional
`relatedDrafts` list alongside `recordId` and `values`. Each item carries
`fieldKey`, `objectKey`, `recordId`, `modelRevision` and `values`. A child
validation error adds `details.relatedDraft` to identify its form. Preview
also accepts `relatedDrafts` and uses `parentDraft` when the selected preview
root is a child. See [related creation drafts](RECORDS.md#new-records-added-through-a-relation).

The draft-candidates route accepts `uniqueContext`, a map of entered values
for the other fields in a uniqueness set. Metadata includes `uniqueFieldSets`
only when all fields in a set are readable and filterable. The server
excludes candidates using existing active rows and relation targets that
the actor may read. Save-time checks still enforce the complete constraint.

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
