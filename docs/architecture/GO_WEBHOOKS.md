# Outgoing record webhooks in Go

The browser manages destinations on behalf of an API user. The [integration service](../../mp-backend/internal/core/integrations/outbound.go) owns validation, signing credentials and the retry decision. [PostgreSQL](../../mp-backend/internal/postgres/outbound.go) enforces authorization and projects one committed event per attempt. The [HTTPS adapter](../../mp-backend/internal/adapters/outbound/client.go) signs and sends the bytes after the database transaction has ended.

## Configure a subscription

All operations require a human session and the [`admin/outgoing` read grant](ACL.md#file-and-administration-permissions). Mutations also require `outgoing.update`, the trusted origin and CSRF header. Administrator access to a destination does not grant data access to the recipient. The selected API user needs an active key with `records:read` and both `read` and `read_feed` on the selected object. Assign the appropriate role before subscribing.

Send a JSON body up to 16 KiB to `POST /api/web/admin/webhooks`.

```json
{
  "keyId": "a2a8099f-abc9-4823-88af-44b3698d50df",
  "object": "Invoice",
  "actions": ["create", "update", "delete", "restore"],
  "endpoint": "https://receiver.example.org/crm/invoices"
}
```

Choose one or more distinct actions. Use the published object key. User records and purge markers cannot be subscribed to. A successful response returns 201 with `id`, `keyId`, `object`, `actions`, `origin` and a one-time `secret`. Decode the unpadded base64url secret into the 32-byte signing key and store it privately. Key rotation preserves subscriptions and signing secrets. Key revocation disables delivery, including pending retries.

- `GET /api/web/admin/webhooks?keyId={uuid}` returns `items` without any signing secret or URL path.
- `DELETE /api/web/admin/webhooks/{id}` returns 204, including when already removed. To change the destination, replace the secret or recover from a lost creation response, delete the subscription and create a fresh one. An older delivery cannot reach the replacement.
- An API key can have up to 64 subscriptions. A repeated endpoint for the same key and object or a capacity conflict returns 409. Malformed input returns 400, an unavailable API key returns 404 and missing grants return 403.

Use a lowercase, fully qualified ASCII DNS name with HTTPS and implicit port 443. URLs have a 2,048-byte limit and cannot include credentials, fragments or query strings. The HTTP client bypasses proxies, rejects local, private, shared and reserved destinations on the actual socket after DNS, disables redirects, limits response headers to 16 KiB and closes the response without consuming its body. The request timeout is eight seconds.

## Receive events

For each matching [journal entry](GO_HISTORY.md), the record transaction enqueues a `record_webhook` job in the [webhooks group](GO_JOBS.md#execution-and-recovery). It stores references to the key, subscription and event. A rollback leaves no job. Replaying a committed command creates no new event. New subscriptions receive future events only. An edit that began concurrently with registration uses the subscriptions in the edit's snapshot.

Each attempt verifies the subscription and key, applies the current [history projection](GO_HISTORY.md#browser-history) and checks the worker lease before sending. A hidden-only update, a missing history entry or loss of access skips delivery. A later revocation cannot recall a request already in flight. A receiver can use the following shape for an incoming JSON POST.

```json
{
  "deliveryId": "e30ae660-a155-4bc4-a35c-d3292d9e30ee",
  "subscriptionId": "5b965d7b-bf6b-479b-829b-e555bc0a882f",
  "event": {
    "eventId": 15,
    "object": "Invoice",
    "id": "ef7403f1-d6d3-4457-a929-3fe51ea726ae",
    "version": 2,
    "action": "update",
    "at": "2026-01-08T09:00:00Z",
    "before": {"name": "Draft"},
    "after": {"name": "Approved"}
  }
}
```

The `Idempotency-Key` header equals the durable delivery ID. `X-MP-Timestamp` contains decimal Unix seconds. Verify `X-MP-Signature` as `sha256=` followed by lowercase hexadecimal HMAC-SHA256 of the timestamp, a literal period and the **exact request body bytes**, using the decoded signing key. Authenticate before processing, enforce a timestamp freshness window and deduplicate on delivery ID. A retry can carry a different authorized projection, timestamp and signature. Concurrent queues or retries can reorder delivery. The journal event ID identifies the original change.

An HTTP 2xx acknowledges delivery. A crash before local acknowledgment can repeat a call the remote system already accepted. Connection failures, HTTP 408, 425, 429 and server errors follow the ordinary bounded queue retry policy. Other responses, invalid destinations and bodies above 4 MiB fail permanently. No remote response text enters job history.

A workflow may reference a subscription UUID as its fixed outbound destination. Publication and execution each check the destination, its key and the object's current grants. This operation is restricted to a human administrator or the owning API principal. The workflow supplies its own [request body](#workflow-request-bodies) and stable delivery identity. The subscription controls the URL, POST signature and delivery policy. A workflow may shorten the timeout to 1 through 8 seconds and bind informational `Accept-Language`, `Content-Language`, `X-Request-ID` or `X-Correlation-ID` headers. The adapter checks allowed values and a 128 byte limit before sending. These headers are outside the body signature. Credentials, destination and signature headers remain under the control of the subscription and sender.

## Workflow request bodies

Signed deliveries and [direct requests](#direct-workflow-requests) share the [body editor](../../mp-frontend/src/workspace/WorkflowRequest.tsx). Choose the body independently of the trigger’s watched fields. A launch without a single record can send a custom body or no body.

| `http.bodyMode` | Body |
| --- | --- |
| `none` | Zero bytes, including for signed POST. |
| `raw` | `http.rawBody` with scalar substitutions such as `Order {{context.id}}`. The [renderer](../../mp-backend/internal/core/workflows/task.go) inserts each value once, preserves whitespace and adds no quoting or JSON envelope. The source and result each have a 100,000-byte limit. |
| `record` | An MP CRM JSON message containing the readable values of the record at the time of the step. |
| `fields` | The same message restricted to the logical fields in `http.bodyFields`. Select 1 to 1,000 distinct keys. Composite fields use the usual [record query](QUERY_API_GO.md) attribute keys. |
| `changes` | The MP CRM message with `data.before` and `data.after` from the change that launched the workflow. Only changed, visible values appear. Clearing a scalar retains the key with `null`. |

The custom body editor also supports the original JSON formats. Omit `bodyMode` for these. Bind `http.body` to a JSON value, use `with` for signed object properties or supply up to 100 direct `http.bodyEntries` rows with separate `key` and `value` bindings. Existing steps without a body setting still send `{}` for a subscription and zero bytes for a direct request. The sender supplies `application/json` for valid JSON and `text/plain; charset=utf-8` for other nonempty text. An empty body has no content type.

For example, clearing the quantity sends this message in `changes` mode.

```json
{
  "event": "update",
  "object": "Order",
  "id": "ef7403f1-d6d3-4457-a929-3fe51ea726ae",
  "timestamp": "2026-01-08T09:00:00Z",
  "data": { "before": { "qty": 42 }, "after": { "qty": null } }
}
```

The [workflow worker](../../mp-backend/internal/postgres/workflow_http.go) uses the journal action and UTC timestamp for a record change. Other starts use their source (`button`, `api`, `read`, `date`, `pipeline` or `webhook`) and the run creation time. Branches and iterations retain the root source. Permanent erasure leaves no record for automatic modes. Changes require a journal entry for every launch source, so a button, a card open or another start without a change cannot use this mode.

The worker rechecks access before each attempt. It reads record and field values under the current execution identity, using the trash projection for a deletion. For changes it resolves the original journal entry even after a wait or another edit, then applies the current [history grants and linked-record visibility](GO_HISTORY.md#browser-history). A missing entry, hidden-only update or lost record access prevents delivery. An incomplete template or field selection can be saved as a draft. Publication validates the mode, field names and substitution sources.

## Direct workflow requests

An administrator can configure an unsigned request independently of subscriptions. Set [`WORKFLOW_HTTP_ORIGINS`](../../mp-backend/README.md#environment-variables) in **System → Environment variables** or on the server to allow specific public services, for example `https://api.example.org,https://events.example.org`. An empty list disables this mode. Admin sessions can discover the list at `GET /api/web/admin/workflows/http-origins`. Registration of a webhook grants no access to its host through this mechanism.

Set `http.origin` to an approved origin, choose `GET`, `POST`, `PUT`, `PATCH` or `DELETE` in `http.method` and bind `http.url` to an absolute URL on that origin or a path beginning with a single slash. The origin remains fixed even when the path comes from earlier steps. A direct node has no `destination`. Publication checks the origin and literal URL. Execution checks the administrator's current authority, resolves any bindings and rechecks the full address before making each request. The [adapter](../../mp-backend/internal/adapters/outbound/workflow_http.go) shares the socket restrictions, HTTPS and redirect policy of the signed sender. It never uses a subscription key. Removing an origin prevents further sends from existing versions.

A direct request accepts up to 20 `http.headerEntries` rows with separate `key` and `value` bindings. Resolved keys must be distinct, ignoring case for headers. The adapter supplies the stable `Idempotency-Key` and the body content type. It permits the four informational headers above, `Accept` set to `application/json`, `text/plain` or `*/*`, and printable ASCII metadata up to 128 bytes under the `X-Workflow-` prefix. Do not put credentials in the workflow. Direct requests cannot override authentication, signature or transport headers.

The timeout defaults to 10 seconds and can be reduced to any whole number of seconds from 1 to 10. Request and response bodies each have a 100,000-byte limit. A definite response, including a 4xx or 5xx, yields `step.status`, `step.contentType` and `step.body` for subsequent bindings. The body contains parsed JSON for JSON media types and UTF-8 text otherwise. Invalid or oversized responses fail the step. Uncertain transport failures retry with the same delivery ID. The private execution frame holds response values under the same access checks as record reads. Run history contains only delivery state and identity.

## Recovery

[`mpcrm migrate`](../../mp-backend/internal/app/installation.go) creates the private webhook key on first installation. Startup and `mpcrm migrate status` read the existing file. Back up `webhooks/key` on the installation state volume together with PostgreSQL, including the journal and queue. Protect that file separately. The AES-GCM ciphertext in the subscription binds the endpoint and HMAC secret to the subscription, API key, object, event selection and origin. The database retains the HTTPS origin and a URL digest for duplicate detection. Restoring a different installation key prevents decryption. Restore the matching key or replace the affected subscriptions. The service never sends unsigned events as a fallback.
