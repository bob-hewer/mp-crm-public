# HTTP API

Use `/api/web` for the browser client and `/api/v1` for integrations. The [application](../../mp-backend/internal/app/http.go) mounts two independent routers on [one listener](../../mp-backend/internal/api/server.go). The literal prefix selects the router before the server parses credentials. Shared [record operations](../../mp-backend/internal/api/recordhttp/handler.go) use the same domain services and authorization checks. Each router selects its own operations and formats its own responses.

| Contract | How to obtain it | Credentials |
| --- | --- | --- |
| [Browser API](../../mp-backend/internal/api/web/router.go) | Generate the OpenAPI 3.1 file from the same checkout as the browser client. | [Human session cookie](AUTHENTICATION.md#browser-sign-in). Registration, login and password recovery have their own rules. |
| [Integration API](../../mp-backend/internal/api/v1/router.go) | Consult the [platform OpenAPI file](../../mp-backend/internal/api/v1/openapi.json) or fetch [discovery for a particular key](GO_OPENAPI.md) at `GET /api/v1/openapi.json`. | One `Authorization: Bearer …` header. The API ignores browser cookies. |

To generate the browser document locally, run the following from the repository root. Set `-origin` to the exact browser origin so the [generator](../../mp-backend/tools/webopenapi/main.go) uses the correct cookie names. It needs no running services or credentials.

```sh
cd mp-backend
go run ./tools/webopenapi -origin http://localhost:3300 > /tmp/mpcrm-web-openapi.json
```

Use these documents for method lists, path and query parameters, supported request bodies, response schemas and error statuses. For dynamic object fields and permissions, request the current [record catalog, schema and capabilities](QUERY_API_GO.md#object-catalog-and-row-actions).

For `GET /api/web/live`, HTTP 101 establishes the connection. The generated operation's [`x-websocket` extension](../../mp-backend/tools/webopenapi/live.go) describes the JSON messages that follow. Resolve `subscribe` for the first client message, `input` for subsequent messages and `output` for server frames. The [live protocol](LIVE_UPDATES.md#go-browser-protocol) defines which inputs are valid for the active subscription and how to apply a page.

## Browser entry point

In the [development stack](../ARCHITECTURE.md#browser-access-and-frontend-development), [Caddy](../../deploy/go-dev/Caddyfile) checks the configured hostname and forwards `/api` and descendants to the Go server on port 3200. It forwards other paths to Vite on port 3201. An unmatched host receives 421. Caddy replaces incoming `X-Forwarded-For` with the peer address. Configure [trusted proxy handling](AUTHENTICATION.md#client-address-behind-a-proxy) at the daemon. A standalone backend exposes the API listener directly when HTTP is enabled.

Use the documented spelling of the path. Backslashes, control characters, encoded path separators and noncanonical paths are rejected before routing. A recognized route with an unsupported method normally returns 405 and `Allow`. An unknown route returns 404. Early path errors and proxy failures can have a non-JSON body.

The browser router rejects `Authorization` on application requests. Send cookies and the required origin and CSRF headers even on POST operations that only read data, including queries and previews. See [request protection](AUTHENTICATION.md#request-protection) for preflight, anonymous operations and WebSocket admission. A session storage incident can make the browser API return 503 while the integration API remains accessible.

## Route families

Paths below are relative to the prefix in each heading, except where the full `/api/` path is shown. Braces mark path parameters. Rows group related operations, including their subpaths. For example, `/records/{object}/{id}` can resolve to `/api/v1/records/Invoice/7cf0bdd2-bb2c-4c3b-ac32-5291d21552ef`. Use the actual object key and IDs from the caller's authorized responses.

### Shared families under /api/web and /api/v1

| Relative paths | Use and response |
| --- | --- |
| `/tags` | Read the [shared tag directory](FIELD_VALUES_GO.md#system-tags). The session also supports creation and administrator edits. |
| `/records`, `/records/{object}/schema`, `/records/{object}/capabilities`, `/expressions/functions` | Discover visible objects, field attributes, type settings, available actions and functions for [authorized queries and editors](QUERY_API_GO.md). |
| `/records/{object}`, `/records/{object}/query`, `/search`, `/records/{object}/views` | List, filter and page authorized records, search across objects, and manage [saved views](QUERY_API_GO.md#saved-views). See [filter syntax](QUERY_FILTERS_GO.md). |
| `/records/{object}`, `/records/{object}/{id}` and `/relations/{field}` beneath a record | Create, retrieve or edit a [record graph](RECORDS.md#editing-a-graph-in-go). Read relation members or modify an endpoint or a specific target. Respect [navigation flags](RECORDS.md#relation-labels-and-navigation) on returned labels. |
| `/records/{object}/{id}/comments` | Read and post [comments, replies and mentions](GO_COLLABORATION.md#integration-comments). Only the browser supports comment attachments. |
| `/records/{object}/{id}/comments/{commentId}` | [Edit or delete](GO_COLLABORATION.md#editing-and-deleting) a comment using its version. |
| `/records/{object}/selections` and `/bulk` beneath the object | Prepare a [selection](RECORDS.md#selecting-and-changing-multiple-records), submit a batch and follow progress at `/bulk/{id}`. |
| `/records/{object}/trash`, record `/lifecycle-preview` and `/archive` | Preview effects, archive or delete records, then inspect, restore or purge [trash](RECORDS.md#trash-and-restoration) with separate permissions. |
| Object `/duplicates`, `/merge` and record `/pipeline`, `/transition-preview`, `/transition` | [Compare and merge](RECORDS.md#finding-duplicates) accessible records or preview and apply [pipeline changes](GO_PIPELINES.md#read-and-transition-a-card). |
| `/attachments` and `/attachments/{id}` | Stage a file, inspect a receipt, crop an image, download bytes or discard a staged upload. [Attachment checks](GO_ATTACHMENTS.md) apply to the owning record and field. |
| `/actions` and `/workflow-runs/{id}` | Discover, preview and start [published actions](GO_WORKFLOWS.md#discover-and-invoke-actions). Inspect, retry or cancel a run when authorized. Placements and the initiating identity constrain access. |

### Browser families under /api/web

| Relative paths | Use and access |
| --- | --- |
| `/iam`, `/profile`, `/profile/avatar` | [Setup and login](AUTHENTICATION.md), session and password changes, the caller's profile and [avatars](GO_ATTACHMENTS.md#images-and-avatars). |
| `/workspace`, `/workspace/preferences` | Read instance and personal [workspace settings](PREFERENCES.md#workspace-settings) and replace the caller’s overrides. |
| `/theme`, `/theme/preferences` | Read the effective [theme](PREFERENCES.md#browser-theme-in-go) and save personal settings. |
| Object `/drafts`, `/layouts/{key}` and `/conflicts` | Maintain [private drafts](RECORDS.md#editing-a-server-side-draft), fetch or change authorized [layouts](GO_METADATA.md#editor-layouts) and review [integration conflicts](RECORDS.md#reviewing-integration-conflicts). |
| Record `/validate`, draft `/validate`, relation `/validate` and `/delta` | Check proposed changes before saving and apply [atomic membership edits](RECORDS.md#atomic-membership-edits). |
| Record `/history`, `/favorite` and `/attachment-tree` | Read [history](GO_HISTORY.md), mark [favorites](GO_COLLABORATION.md) and expand [attachment folders](GO_ATTACHMENTS.md#expand-the-attachment-tree). |
| `/favorites`, `/notifications`, `/notifications/push` | Read personal lists and inbox items and register [push delivery](GO_PUSH.md). |
| `/live` | Subscribe over WebSocket to a [table window or saved card](LIVE_UPDATES.md#live-pages) with current values, or follow [change notifications](LIVE_UPDATES.md#change-notifications). |
| `/presentation`, `/tasks`, `/planning` | [Boards, calendars and analytics](GO_PRESENTATION.md), [task operations](GO_TASKS.md), [availability and resource reservations](GO_RESOURCES.md). Each service checks access to the underlying data. |
| `/records/{object}/{id}/view` | Signal an authorized visible card opening for [view triggers](GO_WORKFLOWS.md#triggers-and-human-work). Reuse the opening's idempotency key on retry. |
| `/workflow-inbox`, `/workflow-runs`, `/workflow-runs/{id}/answer` | Read assigned work and answer [human workflow steps](GO_WORKFLOWS.md#triggers-and-human-work). Page through [run history](GO_WORKFLOWS.md#execution-and-recovery) for the signed-in user or, as an administrator, for all initiators. |
| `/jobs`, `/jobs/imports`, `/jobs/exports`, `/jobs/{id}` | Start [imports and exports](GO_JOBS_API.md#bulk-imports-and-exports), inspect the caller's jobs, cancel a run or retrieve results. |
| `/documents/convert` | Convert [document content](FIELD_VALUES_GO.md#editor-conversion) for editing. |

### Browser administration under /api/web/admin

The server checks each settings grant and any additional conditions on the target. A human administrator can delegate specific [administrative permissions](ACL.md#file-and-administration-permissions). A settings grant alone gives no access to the underlying file contents or record values.

| Relative paths | Use and access |
| --- | --- |
| `/workspace` | Administrators can replace the instance [workspace settings](PREFERENCES.md#workspace-settings). |
| `/environment` | Only human administrators can read [installation variables](../ARCHITECTURE.md#installation-variables) with GET and apply a versioned batch of replacements or resets with PUT. |
| `/iam`, `/acl`, `/theme` | Administrator operations for [accounts and invitations](AUTHENTICATION.md#browser-profile-and-invitations-in-go), [object and role policies](ACL.md) and the installation theme. |
| `/metadata` and `/metadata/preview` | Read, preview or publish [object definitions](GO_METADATA.md#saving-an-object) under metadata permissions and factory protection. |
| `/configuration/export`, `/configuration/preview`, `/configuration/apply` | POST operations for [portable JSON packages](RECORD_EXCHANGE.md#portable-configuration) under human administrator and metadata update checks. |
| `GET /configuration/history` | Read the signed-in administrator’s [configuration transfer receipts](RECORD_EXCHANGE.md#operation-history) with current metadata update access. |
| `/imports/legacy` | Inspect, preview and apply [ZIP configuration imports](GO_LEGACY_IMPORT.md#browser-requests). Requires a human administrator with metadata update access. |
| `/api-keys` and `/webhooks` | [Issue, rotate and revoke keys](INTEGRATIONS.md#api-key-lifecycle) and manage [outgoing subscriptions](GO_WEBHOOKS.md). |
| `/jobs` and `/storage` | Inspect and administer [queues and schedules](GO_JOBS_API.md#operating-the-queues) or [connections, folders and assignments](GO_STORAGE.md#administrator-web-api). |
| `/audit` | Human administrators and delegates with `audit.read` can browse and filter [visible record changes](GO_HISTORY.md#administrative-audit) across objects. |
| `/workflow-assignments` | Administrators can [monitor pending human steps](GO_WORKFLOWS.md#monitoring-assignments) across users. |
| `/workflows`, `/workflows/{key}` | Human administrators and [authorized delegates](ACL.md#file-and-administration-permissions) can edit drafts and [publish workflows](GO_WORKFLOWS.md#publish-a-process). Separate grants control [manual action settings](GO_WORKFLOWS.md#editing-and-running-in-the-browser), graph editing and trigger activation. |

### Integration families under /api/v1

| Path | Use and access |
| --- | --- |
| `GET /api/v1` | Verify a credential. Even a key with no scopes can receive `{"version":"v1"}`. |
| `/openapi.json` | Discover [permitted routes and schema projections](GO_OPENAPI.md). Access depends on the active key and current permissions. |
| `/records/{object}/upsert` | Submit [integration intake](RECORDS.md#integration-intake). Handle a queued review separately from a successful create or update. |
| `/webhooks/{key}` | Start a published process using its [bound API credential](INTEGRATIONS.md#workflow-and-event-delivery). |
| `/storage/{purpose}` | Upload and download [raw files](GO_STORAGE.md#integration-api) with matching purpose scopes and grants. Keep the receipt ID separate from record attachments. |

## Requests and responses

- Use the published technical keys, canonical UUIDs and the parameter locations defined for the operation. For JSON requests send one `application/json` value. File uploads, import archives and worksheet requests use the media types specified by their handlers.
- Read [field value shapes](FIELD_VALUES_GO.md) before constructing `values`. Omission, explicit `null`, an empty array, zero and `false` can select different operations or checks. Send the expected `version` or `revision` where required. Refresh the affected data after a conflict.
- Use `Idempotency-Key` only for endpoints that accept it. Keep the same key and payload for a retry of the same operation. [Record commands](RECORDS.md#retrying-a-mutation), draft opening, job submissions and workflow starts have distinct replay rules.
- For record lists, search and pickers, the [default page size](RECORDS.md#root-record-limit) is 50. Send `limit` from 1 through 200. A [query page](QUERY_API_GO.md#query-one-object) can end early at a size limit. Continue with `nextCursor`. With `Accept: application/x-ndjson` on a supported query, process a page only after its [end frame](QUERY_API_GO.md#stream-one-page).
- Expect JSON on ordinary successful reads. Creation can return 201, accepted background work 202 and an empty successful response 204. A conditional [layout read](GO_METADATA.md#editor-layouts) can return 304. Follow the declared response media type for file downloads and streams.
- Use the HTTP status and stable codes for error handling. Typical responses include 400 for invalid input, 401 for missing or invalid credentials, 403 for denied access or failed browser checks, 404 for missing or concealed resources, 409 for conflicting changes, 413 for a size limit, 415 for an unsupported media type, 429 for throttling and 503 for unavailable services.

### Field validation responses

[Browser record errors](../../mp-backend/internal/api/web/records.go) carry a lowercase `error` string and can include `action`, `message` and `issues` at the top level. For a stale record PATCH the server can also supply an independently authorized `current` row. [Integration errors](../../mp-backend/internal/api/v1/router.go) use an `error` object with `code` and `message` and can nest `action` and `issues` inside it. A workflow error may include a singular `issue`.

For example, a rejected field check can return HTTP 400 with `error="validation_failed"` on the web or `error.code="VALIDATION_FAILED"` on v1. Map each [field issue](RECORDS.md#errors-and-warnings) to the supplied object, record, field, attribute and path. A successful response may still have warnings. Metadata publication uses [source paths and its own diagnostics](GO_METADATA.md#saving-an-object).

Use [editor validation](FIELD_VALUES_GO.md#browser-editor) to interpret local rules and choose checks without saving. The server validates again on write. Concurrent edits or permission changes can invalidate a previously accepted preview.

### Related creation drafts

Open a root under `/api/web/records/{object}/drafts`. PATCH its current revision with `values` and `related`, linking each new node by its draft identity. Follow [related draft creation](RECORDS.md#new-records-added-through-a-relation) and [graph save](RECORDS.md#saving-a-draft-graph) for child addressing, validation and commit rules. An integration can submit [record graphs](RECORDS.md#editing-a-graph-in-go) directly. Browser drafts remain private to their owner.

## Timeouts and large transfers

The Go [HTTP listener](../../mp-backend/internal/api/server.go) allows five seconds for request headers, 15 seconds for request reads, 15 seconds for response writes and 60 seconds for an idle connection. These are connection deadlines. They do not specify a universal transaction deadline. Configure any upstream proxy for the operations it serves.

| Operation | Handler-specific timing |
| --- | --- |
| [Record attachments and avatars](../../mp-backend/internal/core/storage/httpapi/attachments.go), [raw storage transfers](../../mp-backend/internal/core/storage/httpapi/public.go) | The handler sets read, write and request context deadlines 20 minutes ahead. Provider operations have their own limits. |
| [NDJSON job import](../../mp-backend/internal/api/web/jobs_bulk.go), [worksheet preview and apply](../../mp-backend/internal/api/web/jobs_sheet.go), [configuration JSON and ZIP operations](../../mp-backend/internal/api/web/transfer.go) | Two minutes for reading and processing the request, with five additional seconds to send a response. |
| [Worksheet download](../../mp-backend/internal/api/web/jobs_sheet_export.go) | Two minutes for preparation with a five-second response margin. Sending the file gets a fresh two-minute write deadline. |
| [Live WebSocket](../../mp-backend/internal/api/web/live.go) | After upgrade, send the initial subscription within five seconds. Follow the [live protocol](LIVE_UPDATES.md#go-browser-protocol) for connection limits and recovery. |
