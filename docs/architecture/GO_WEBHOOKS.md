# Outgoing record webhooks in Go

The [Outgoing webhooks tab](INTEGRATIONS.md#api-key-lifecycle) lists independent rules. Existing [signed subscriptions](#configure-a-subscription) continue to use API keys, separate addresses and signing secrets. The two delivery paths share the [journal](GO_HISTORY.md), [worker group](GO_JOBS.md#execution-and-recovery) and [HTTPS adapter](../../mp-backend/internal/adapters/outbound/client.go). Each path rechecks access and releases its database transaction before connecting.

## Standalone rules

A human session with [`admin/outgoing`](ACL.md#file-and-administration-permissions) can view the list and delivery history with `read`. The editor and mutations require `update`. Writes require the trusted origin and CSRF token. No API user, key or workflow is created. The [dialog](../../mp-frontend/src/workspace/OutgoingEditor.tsx) combines the automation trigger and HTTP request editors. Choose an [automatic trigger](#automatic-triggers) or a [manual action](#named-actions) and a [request body](#workflow-request-bodies). Except for global actions, choose a readable object other than User. The recipient must be on the server's [approved origin list](#direct-workflow-requests). The direct request limits, allowed headers and transport checks apply here too.

| Browser request under `/api/web/admin/outgoing` | Contract |
| --- | --- |
| `GET` | Filter labels with `search`, `limit` and `offset` as in the [key directory](INTEGRATIONS.md#api-key-lifecycle). Returns summaries in `items`, a `more` flag and approved `origins` for editors when configured. |
| `POST` | Create from the settings below. Returns 201 with the rule ID, revision and safe settings. |
| `POST /preview` | Render a [sample request](#preview-and-test) from the editor without saving or contacting the recipient. |
| `POST /test` | Send the example once per configured recipient and return individual results. |
| `GET /{id}` | Load the safe settings for editing. |
| `PUT /{id}` | Send the revision and replacement settings. The editor becomes the publisher. |
| `PATCH /{id}` | Send `revision` and `active`. Optionally specify `recover` as `primary` or `additional` to restore that disabled recipient for new events. The publisher stays the same. |
| `DELETE /{id}` | Send the current `revision`. Removal returns 204 and closes access to the rule's history. |
| `GET /{id}/history` | Read up to 50 recent deliveries per recipient. The current probe stays visible ahead of the newest deliveries. Each item has a delivery `id`, `destination` (primary or additional), creation time `at`, `state` and an optional HTTP `status`. |

```json
{
  "label": "New invoices",
  "additional": {
    "active": false,
    "origin": "https://events.example.org",
    "url": {"literal": "/trial"}
  },
  "active": true,
  "object": "Invoice",
  "scope": "record",
  "trigger": {"events": ["create"]},
  "http": {
    "origin": "https://events.example.org",
    "method": "POST",
    "url": {"literal": "/invoices"},
    "bodyMode": "fields",
    "bodyFields": ["name"]
  }
}
```

The primary address uses `http.origin` and `http.url`. Set `primaryDisabled` to true to pause just that recipient. The optional `additional` address has its own approved origin, URL and explicit `active` switch. Omit it on replacement to remove the address. Both recipients use the same method, timeout, headers, body, [batch size](#batch-delivery) and [rate setting](#address-rate-limits). The rule's `active` switch governs automatic and manual delivery to both. Directory rows include `primaryDisabled` when set and `additionalActive` when a second address exists.

The **Versions** tab opens a local copy via `GET /admin/outgoing/{id}?version=N`. The normal editor GET lists the available numbers in `versions`. The archive stores the sealed request and its original publisher and revision, with one immutable snapshot per functional publication. Upgrade can recover only the last retained publication of an existing rule. Deleting a rule removes its archive. The same update permission and redaction apply to both editors. A copy has no intermediate save, withdrawal or test delivery. Its active PUT includes `fromVersion` and the current revision. Private placeholders resolve against the selected publication. Validation and activation commit together under a new number or leave both the working rule and its active publication unchanged.

The editor withdraws an active rule on its first functional edit with `PATCH`. Closing without saving leaves that publication disabled and discards local edits. **Save** sends `draft: true` with `active: false` on creation or replacement. An incomplete request can be stored this way. When a publication exists, its request and publisher remain available for reactivation. The [rule store](../../mp-backend/internal/postgres/outgoing.go) keeps the working settings inside the sealed request. Only editing and explicit previews select the working copy. The table switch resumes the previous validated settings, or validates the first draft if no publication exists. **Publish** saves changes as a draft first, then submits the same settings with `active: true` and the saved revision for validation in the write transaction. A failed publication leaves the draft saved and the editor open. Typing a new parameter, column or option starts withdrawal on the first keystroke. The editor keeps focus and shows progress in **Publish** while blocking saves, previews, publication and dismissal. The [withdrawal check](GO_WORKFLOWS.md#publish-a-process) also applies to a lost PATCH response. Retry a failed withdrawal in the editor. Refreshing after a concurrent edit asks before discarding local changes. Add or clear the entry before saving because only added entries belong to the settings. Requests without `draft` retain the original validation contract.

The editor and list report `workingVersion` and `activeVersion` separately from the optimistic lock `revision`. The first saved version is 1. Changes after publication advance the working number once until the next publication. Inactive rules have active version zero. Legacy rules start at version 1.

Use a literal path or a full URL at the chosen origin. The [rule service](../../mp-backend/internal/core/integrations/outgoing.go) encrypts the whole HTTP configuration with the [installation key](#recovery). It binds the ciphertext to the rule ID, revision, publisher, object and any subscribed action key. Saved settings omit the path, all header entries and custom bodies. On edit, keep the indicated `keepURL`, `keepHeaders` or `keepBody` flags to reuse the corresponding stored values. Omit a flag when supplying a replacement. An additional address has its own `keepURL` flag. Each saved URL stays bound to its slot and origin. Adding or replacing either URL requires supplying any private headers or custom body again, even when the new recipient starts disabled. Stale revisions return 409.

## Named actions

Choose **Action** in the rule's trigger settings. Select a [named action](GO_WORKFLOWS.md#named-actions) or use **Add action** to create one in a nested dialog. The new command is available immediately. Saving the rule registers the subscription. Other rules and automations can use the same key. Watched fields and filters apply to automatic triggers. A button click supplies no journal event.

For example, to send invoices from a selection, first define a `sendInvoices` action on `Invoice` with `scope: "selection"` and `placements: ["button", "api"]`. Then submit the following record rule to `POST /api/web/admin/outgoing`. The action key sits alongside `trigger`. Leave `trigger` empty to start only on demand.

```json
{
  "label": "Send invoices",
  "active": true,
  "actionKey": "sendInvoices",
  "object": "Invoice",
  "scope": "record",
  "trigger": {},
  "http": {
    "origin": "https://events.example.org",
    "method": "POST",
    "url": {"literal": "/invoices"},
    "bodyMode": "fields",
    "bodyFields": ["name"]
  }
}
```

A subscribed rule requires [action editing rights](ACL.md#file-and-administration-permissions) in addition to webhook permissions. The [repository](../../mp-backend/internal/postgres/outgoing.go) stores the reference with the trigger so it can enumerate active subscribers without opening every encrypted request. Pausing or removing a rule, or disabling its last address, stops new starts for that rule. Existing commands with a fixed `outgoingId` keep their [earlier binding](GO_WORKFLOWS.md#existing-commands).

A record rule accepts a record or an explicit selection on its object. By default each request receives one record, including `context.id`, `context.version` and any selected fields. For a [batch](#batch-delivery), header bindings use the first record’s ID and version. The automatic JSON envelope uses `event: "action"`. **Changes only** requires a journal event and cannot be used here. Object scope supplies no record. For a command independent of any object, set `scope` to `global` and `object` to `""` on both the rule and the action. Global buttons appear in the navigation rail and never inherit an open record.

Action-only rules can declare `parameters`. For instance, declare a required text input named `region` and include `{{input.region}}` in a custom body. A caller supplies `{"values":{"region":"north"}}`. For a manual launch `context.actor` identifies the caller. Before sending, the worker rechecks the publisher's rights and the caller's current access, including the API credential and input references.

The [launch API](GO_WORKFLOWS.md#discover-and-invoke-actions) checks the placement, scopes, inputs and access to the entire selection before queuing any work. The [repository](../../mp-backend/internal/postgres/outgoing_actions.go) records one receipt and enqueues deliveries in selection order, one per record or batch and enabled address, in the same transaction. Each address retains its own queue. Repeating the accepted request returns the same receipt, even after changing the action. Each webhook start in the receipt identifies the queued work for one rule. Each individual delivery has its own idempotency key and appears in the rule's history.

## Preview and test

In the [editor](../../mp-frontend/src/workspace/OutgoingExample.tsx), choose a sample record and select **Preview request**. Object and global scope have no sample record. For action-only rules, enter sample inputs in `values`. Preview uses unsaved edits. Changing the settings, inputs or record clears the example. **Send test request** makes real requests, even when the rule or either address is disabled. Choose recipients that can safely process the example.

Both browser commands use the same fields as creation. Include `id` and `revision` together when editing a saved rule, using the same flags for private values as on save. Add `recordId` for record scope. Preview returns `preparedAt`, the selected record’s `version` when applicable, the method, headers, content type, rendered body and `items` with one entry per recipient. The server omits retained paths, headers and custom bodies. It supplies transport headers including a separate `Idempotency-Key` per recipient only when sending.

For a test, repeat the preview input with the returned `preparedAt` and `version`. The [server](../../mp-backend/internal/postgres/outgoing_example.go) checks editing rights, the rule revision, allowed origins and the editor’s current record and field grants on both commands. A changed record version returns 409. The example bypasses trigger matching and uses the editor as `context.actor`. Automatic record bodies use `event: "test"` and the preparation time. **Changes only** uses the latest visible journal event. A pipeline trigger uses the latest visible stage change for `context.from` and `context.to` when available. The automatic `record` and `fields` bodies keep the test event and time through preview and delivery. Neither command saves the rule, updates the record or signals a card view.

After releasing the database transaction, a test sends both requests concurrently through the direct HTTPS adapter. Each item reports its `destination` and HTTP `status` or `failed: true` for a transport or invalid response error. The optional `response` contains text or JSON as a string. A recipient could echo private values, so a request using a retained path, body or headers returns only its outcome. Tests create no jobs or history. They leave activation, quotas and retry schedules unchanged, including on HTTP 429.

## Automatic triggers

Use the [automation trigger editor](GO_WORKFLOWS.md#triggers-and-human-work) and its event names, field modes, filters, date offsets and schedule formats. Incoming `webhookKey` and subprocess bindings belong to published workflows. Standalone rules receive their automatic events directly from CRM.

* Use `scope: "record"` for record creation, card views, edits, deletion, restoration, relationship changes, assignments, pipeline transitions, task events and date fields. **Record conditions** accepts up to 32 alternatives. **Multiple launch methods** also lets a rule combine these conditions with a pipeline transition or date field.
* For example, use `events: ["update"]`, `fields: ["status"]` and `filter: {"field":"status","op":"eq","value":"paid"}` to react to a payment. Add `beforeFilter: {"field":"status","op":"eq","value":"new"}` to require payment from the initial state. With `bodyMode: "fields"` and `bodyFields: ["number","address"]`, the request includes the order number and address. The status remains local.
* Use `scope: "object"` for a cron or calendar schedule. These requests have no current record. Choose a custom body or no body.

The [record transaction](../../mp-backend/internal/postgres/outgoing_triggers.go) checks conditions with the writer's permissions. Several matching conditions on a single committed change queue one request per enabled recipient. Rollback and command replay leave no additional delivery. Link, assignment and task conditions use the underlying journal action in the JSON envelope. Deletion reads the trash projection. Permanent deletion requires an administrator and allows no automatic record body. A pipeline rule follows transitions of the selected object without requiring a workflow on each edge. A transition takes precedence over another matching update condition and supplies `context.from` and `context.to` from the original journal entry. Reading these stages requires current record and history access.

The [card view command](../../mp-backend/internal/postgres/workflow_views.go) uses the viewer's permissions and shares one replay receipt across workflows and webhooks. Ordinary reads, refreshes and prefetches cause no request. A separate opening has its own receipt.

The [scheduler](../../mp-backend/internal/postgres/outgoing_occurrences.go) creates an internal `outgoing_occurrence` job when an object schedule is activated or a record acquires a date. Changing or clearing the date or removing the record retires the prior appointment. Restoring the record considers its date again. Saving a rule does not scan existing records. At the due time, the worker checks the active revision, queues the delivery and advances a repeating schedule in the same transaction. The next start is relative to the scheduled instant, independent of the recipient's response. A recipient switch preserves the shared timer. If a recipient was enabled after the timer was created, only occurrences due since that activation reach it. Late processing cannot replay earlier events to that recipient. Re-enabling an expired single start does not repeat it.

All sources queue one `outgoing_webhook` job per enabled recipient with the rule ID, revision and recipient slot. Record events reference the journal entry. Card and date jobs reference the record and its version. Each recipient has its own [queue of deliveries](GO_JOBS.md#groups-and-queues) and earliest valid rule revision. Disabling a recipient cancels its waiting jobs. Enabling or replacing it starts with new events. Earlier claimed jobs are checked again before sending. The other recipient keeps its backlog when its request and publisher stay unchanged. Renaming a rule alone preserves both queues, pending probes, scheduled starts and field-date appointments. A change to the publisher, trigger or shared request invalidates both backlogs, as does disabling or removing the rule. An in-flight request can still complete.

The [worker](../../mp-backend/internal/postgres/outgoing_delivery.go) verifies the revision, publisher's current editing grant, object, record and fields. Changes also need `read_feed`. The request context supplies the publisher as `context.actor` and, for a record, its ID and event version. The worker renders the request and checks its lease before sending. The delivery ID is the `Idempotency-Key`. Deduplicate it at the receiver because recovery can repeat a request. History shows queued and running work, skipped deliveries after loss of access, successful 2xx responses and failures. It contains no addresses, request contents, response text or raw transport errors.

## Delivery recovery

A new delivery is eligible immediately, subject to the [group release policy](GO_JOBS.md#groups-and-queues) and [URL quota](#address-rate-limits). The worker uses the job ID as `Idempotency-Key` and starts `X-MP-Retry-Count` at zero. Each admission increments the durable attempt counter before network I/O. A lost response or a worker crash can leave the outcome uncertain. Deduplicate by delivery ID even when a retry count is missing at the receiver.

After a transport failure or a non-2xx response other than HTTP 429, the same delivery stays at the head of that rule’s recipient queue. The [recovery worker](../../mp-backend/internal/postgres/outgoing_recovery.go) tries once at 10, 30 and 60 seconds and at 2, 5, 10, 20, 40 and 60 minutes from the first failure. A later `Retry-After` postpones the next attempt. A worker that misses several marks makes one attempt when it resumes. Waiting for a quota or an HTTP 429 pause suspends the outage clock. No waiting delivery occupies a worker or blocks another recipient.

In **Delivery history**, `retrying` indicates a failed request awaiting a probe. `waiting` indicates a quota pause. The optional `nextAt` is the earliest time for a queued continuation. Each delivery retains up to 50 recent `attempts`, each with the start time `at`, `retryCount` and an HTTP `status` if a response was recorded. Older deliveries can have no attempt details. This history excludes URL paths, headers, payloads, response text and error details.

After success, the worker releases the accumulated backlog one delivery per second or slower if the configured quota requires it. An ordinary release keeps the original recovery boundary. If the recipient fails again, the next successful probe extends the paced backlog to cover requests queued during this new outage. A changed or inaccessible batch is skipped. The next queued batch for the same recipient inherits the outage time or drain boundary, while keeping its own identity, content and attempt counter. A failed probe at or after one hour disables just that recipient and cancels its backlog. A changed publication fences any earlier in-flight failure. If the last enabled recipient fails, the same transaction disables the rule and updates the [administrator inboxes](GO_COLLABORATION.md#delivery-and-freshness). The server logs one error with the rule ID after commit. This does not create a task.

In **Outgoing webhooks**, use **Restore** for a disabled address. If all recipients are off and the webhook is inactive, the command explicitly offers to enable it too. Restoration checks the current revision and permissions. It sends no probe and queues only future events. Use [Test](#preview-and-test) separately to check the remote endpoint.

## Batch delivery

For automatic JSON (`record`, `fields` or an eligible `changes` event), **Sending → Batch delivery** switches the body from one JSON object per request to an array. Omit `http.batchSize` for individual delivery. Set it to an integer between 1 and the [explicit selection limit](RECORDS.md#root-record-limit) of 200 to enable batches. Custom bodies retain the author’s format. Requests without a body have no batch setting.

For example, use `"bodyMode": "fields", "bodyFields": ["name"], "batchSize": 10`. A selection of 21 records in a single [webhook action](#named-actions) or a selection-scoped [workflow](GO_WORKFLOWS.md#discover-and-invoke-actions) sends arrays of 10, 10 and 1 in selection order when the messages fit. Each independent event, single-record run or preview gets a one-element array. Separate launches never share a batch. Every attempted delivery consumes one [address quota](#address-rate-limits) slot when enabled.

The [planner](../../mp-backend/internal/postgres/workflow_http.go) measures the complete selection before the first send, including encoded strings, commas and brackets. It closes a batch early when the next record would exceed 100,000 bytes for a direct request or 4 MiB for a signed step. If one record cannot fit, the webhook action rejects preview and launch with HTTP 413 (`HTTP_RECORD_TOO_LARGE` in v1). A workflow fails at the step with `httpRecordTooLarge` in history. Reduce the fields sent. The delivery worker checks the limit again before each request.

The [webhook queue](../../mp-backend/internal/postgres/outgoing_actions.go) fixes each batch’s record IDs. A workflow saves the boundaries in its private frame and advances the step iteration only after a response. A direct step exposes the last response to the next step. The ordinary [response policy](#direct-workflow-requests) applies to each request. A transport retry, a quota wait or a worker restart preserves the pending batch and its key. Acknowledged batches stay complete.

Before network I/O the worker records a digest of the encoded batch in its private checkpoint or frame. Each retry checks live permissions and reconstructs that same ordered array. If the authorized body has changed, the worker stops retrying that delivery and reports `httpBatchChanged` in history. A lost response can mean the recipient already processed the original request. Check its outcome there before starting a new launch. No payload, digest, private path or header appears in delivery history.

## Address rate limits

Under **Sending**, turn on **Rate limit** to set the number of requests per second, minute or hour. Both [HTTP steps](GO_WORKFLOWS.md) and standalone webhooks use the [same controls](../../mp-frontend/src/workspace/WorkflowRequest.tsx). Omit `http.rateLimit` to leave the limit off, the default. For example, `"rateLimit": {"requests": 2, "period": "minute"}` spaces attempts at least 30 seconds apart. Use a whole number from 1 to 1,000,000 and a period of `second`, `minute` or `hour`. The shortest interval is one microsecond.

The [worker](../../mp-backend/internal/postgres/http_rate.go) uses the fully resolved HTTPS URL, including its path. Requests to different paths on the same host proceed independently. Parallel workflow runs, retries and rules using the same URL share the next available time across workers and restarts. Each admitted attempt reserves its own configured interval for the address, including when the request later fails. A request without a local limit still waits for an existing reservation. Signed workflow steps use the subscription's endpoint digest. The [automatic signed subscription](#receive-events) retains its separate retry policy.

The worker checks access, validates the request and reserves a slot under the job lease, before network I/O. It uses PostgreSQL time and rounds fractional intervals up to whole microseconds. A waiting delivery releases the [queue](GO_JOBS.md#execution-and-recovery) and checks both access and quota again when due. It never banks unused slots. Replacing a URL starts with the new address's own quota and invalidates the previous recipient's backlog.

HTTP 429 pauses that URL even when the local rate limit is off. The worker accepts `Retry-After` in seconds or as an HTTP date. An absent, invalid, zero or expired value defers the next attempt by one second. The later of that deadline and any existing reservation applies. The same delivery retries with its original identity. A quota wait counts neither as a transport failure nor as time unavailable. The workflow stays at the HTTP step and receives no response data until a different status arrives.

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

Signed deliveries and [direct requests](#direct-workflow-requests) share the [body editor](../../mp-frontend/src/workspace/WorkflowRequest.tsx). Choose the body independently of the trigger’s watched fields. A launch without records can send a custom body or no body. Record selections also support automatic JSON and [batch delivery](#batch-delivery).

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

The timeout defaults to 10 seconds and can be reduced to any whole number of seconds from 1 to 10. Request and response bodies each have a 100,000-byte limit. Except for [HTTP 429](#address-rate-limits), a definite response, including a 4xx or 5xx, yields `step.status`, `step.contentType` and `step.body` for subsequent bindings. The body contains parsed JSON for JSON media types and UTF-8 text otherwise. Invalid or oversized responses fail the step. Uncertain transport failures retry with the same delivery ID. The private execution frame holds response values under the same access checks as record reads. Run history contains only delivery state and identity.

## Recovery

[`mpcrm migrate`](../../mp-backend/internal/app/installation.go) creates the private webhook key on first installation. Startup and `mpcrm migrate status` read the existing file. Back up `webhooks/key` on the installation state volume together with PostgreSQL, including the journal and queue. Protect that file separately. Schema migration creates the [standalone rule table](../../mp-backend/internal/postgres/outgoing.go) once and records its identity. The migration adds a webhook reference to the personal inbox and registers [outgoing action receipts](../OPERATIONS.md#updating-and-rolling-back) and `mpcrm_records.http_quotas`. The quota table stores only an address digest and the next eligible time. [Scheduled cleanup](GO_JOBS.md#execution-and-recovery) removes expired slots. Existing subscriptions and pending deliveries stay in place. A missing registered table stops reconciliation. The AES-GCM ciphertext in the subscription binds the endpoint and HMAC secret to the subscription, API key, object, event selection and origin. The database retains the HTTPS origin and a URL digest for duplicate detection. Restoring a different installation key prevents decryption. Restore the matching key or replace the affected rules or subscriptions. The service never sends unsigned events as a fallback.
