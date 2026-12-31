# Integrations

External services use the [versioned HTTP API](API.md#route-families) under `/api/v1`. A human with the appropriate administration grant manages the integration through `/api/web`. The [v1 router](../../mp-backend/internal/api/v1/router.go) accepts a single `Authorization: Bearer …` header and ignores browser cookies. Keep credentials private and use HTTPS outside isolated development.

## API key lifecycle

An administrator can delegate [API key viewing or editing](ACL.md#file-and-administration-permissions). Editing includes viewing and all three modification commands. Listing requires `read`, issuance requires `create`, and rotation and revocation require `update`. Use the [browser session, trusted origin and CSRF header](AUTHENTICATION.md#request-protection). The [key repository](../../mp-backend/internal/postgres/record_keys.go) rechecks authority in the transaction.

| Browser request | Input | Result |
| --- | --- | --- |
| `GET /api/web/admin/api-keys` | Optional `search`, `limit` and `offset` | 200 with `items` and `more`. Active and revoked keys are included. |
| `POST /api/web/admin/api-keys` | A JSON object with `name` and `scopes`. | 201 with `id`, `userId`, `token` and `scopes`. |
| `POST /api/web/admin/api-keys/{id}/rotate` | Empty body, no query parameters or `Idempotency-Key`. | 200 with the same IDs and scopes and a fresh `token`. |
| `DELETE /api/web/admin/api-keys/{id}` | The key ID from creation. | 204. Revocation keeps the API User for audit references. |

The [API tab](../../mp-frontend/src/workspace/Integrations.tsx) in Integrations retains the `/crm/integrations` route. The list uses the read grant. The issuer can retrieve the new credential once. The browser offers rotation and revocation for listed keys when the account also has update access. Each item contains `id`, `userId`, `name`, `scopes`, `createdAt` and, after revocation, `revokedAt`. Creation time belongs to the original API User and survives rotation. Items are newest first with key ID as a tie breaker. Use a case-insensitive name fragment of up to 160 characters. Pagination starts at offset 0 with 50 items. Limits range from 1 to 100 and offsets from 0 to 1,000,000. Refresh after a change because concurrent creation can move page boundaries.

The **Outgoing webhooks** tab at `/crm/webhooks` requires `outgoing.read`. It lists [standalone rules and delivery history](GO_WEBHOOKS.md#standalone-rules). With `outgoing.update`, create a rule even on an empty installation, edit the trigger and request together, pause delivery, [restore a recipient for new events](GO_WEBHOOKS.md#delivery-recovery) or remove the rule. The same grants control existing [signed subscriptions](GO_WEBHOOKS.md#configure-a-subscription). Open them from an active integration with `records:read` on the API tab. Without key directory access, enter a known public key ID on the webhook tab. The separate `webhooks.update` grant applies to [incoming workflow bindings](GO_WORKFLOWS.md#publish-a-process).

Both tabs keep independent local searches in workspace memory when the directory is available. The [directory query](../../mp-frontend/src/workspace/integration-directory.ts) sends the name fragment to the server and starts at offset zero on each change. The server filters before pagination. The workflow editor uses the same directory with its own search input.

The React dialog owns the one-time value until it closes. It never writes the value into the key list or the mutation result cache. The [membership dialog](../../mp-frontend/src/workspace/Memberships.tsx) manages both human and API Users through [versioned membership changes](RECORDS.md#atomic-membership-edits) on Role and Group. Membership changes require their own administrative access and always use a reviewed source version. A human account block cannot suspend an API User. Key revocation is irreversible.

For a read-only record client, a creation request can use the following body.

```json
{"name":"Order reporting","scopes":["records:read"]}
```

The [key settings](../../mp-backend/internal/iam/record_keys.go) require a trimmed name of 1–160 Unicode code points without control characters and an explicit array of unique supported scopes. The response sorts the scopes. Keep the key `id` for management and use `userId` for the new [API User](IDENTITY.md#account-types). Issuance grants no roles and copies no permissions from the issuer. A human administrator assigns direct roles or group membership to the API User separately.

Creation and rotation each return the secret once. Store it privately before closing the response. The database retains a digest. Rotation invalidates the previous credential generation while preserving the API User, memberships, command receipts and subscriptions. If a rotation response is lost, rotate again with the same key ID. A revoked key cannot be rotated. Repeating revocation of an existing key is safe. Invalid settings or IDs can return 400, an insufficient grant 403 and a missing key 404.

## Scopes and effective access

Authentication establishes the API User and key. A scope allows the client to request an operation. The API User also needs the applicable [object, row, field or resource grants](ACL.md). The server checks current permissions at execution time, including on retries.

| Scope | Operations |
| --- | --- |
| Empty array `[]` | `GET /api/v1` only. A successful response is `{"version":"v1"}`. |
| `records:read` | Discover visible records and fields, run authorized queries and read accessible data including [record discussions](GO_COLLABORATION.md#integration-comments). |
| `records:read` and `records:write` | Post comments, edit or delete the API user's own comments and submit permitted record changes, integration intake and workflow starts. A write scope alone cannot replace read access. |
| `storage:{purpose}:read` or `storage:{purpose}:write` | Download or upload [raw files](GO_STORAGE.md#integration-api) in `files`, `backups` or `logs`. Supply a separate scope for each purpose and direction. |

[Record attachment upload and binding](GO_ATTACHMENTS.md#read-discard-and-recover) use both record scopes and both `storage:files` scopes, plus file, record and field grants. Raw storage and bound attachments have separate IDs and authorization checks. API scopes grant no browser settings access.

## Discovery and requests

1. Check the credential with `GET /api/v1`. Missing, malformed or revoked credentials return 401 with `WWW-Authenticate: Bearer`. An unavailable key service can return 503.
2. Fetch `GET /api/v1/openapi.json`. The [per-key document](GO_OPENAPI.md) shows available operations, object paths, properties and action inputs. A key with no record read scope and no permitted storage transfers receives 403. Keep the document private. Refresh it when permissions or published definitions change.
3. For an object, read the [record schema and row capabilities](QUERY_API_GO.md#record-schema-for-editors) and request the needed fields. Use [record queries](QUERY_API_GO.md#query-one-object) for pages, filters and relation projections. A visible relation label can refer to a target without permission to open its card.
4. Send expected versions and use [idempotency keys](RECORDS.md#retrying-a-mutation) where supported. For matching an incoming record by an approved unique key, follow the [upsert contract](RECORDS.md#integration-intake). A queued review needs a human decision.
5. Check HTTP status and the [integration error object](API.md#field-validation-responses). Refresh state before resolving a 409. For a streamed query, advance only after receiving the complete page and terminal frame.

For example, to keep protected personal fields out of an integration's discovery and record responses, omit [protected field access](ACL.md#protected-field-values) from all applicable direct and group roles of that API User. Review separately visible calculations and relation labels.

## Workflow and event delivery

| Direction | Configuration and invocation |
| --- | --- |
| Client starts an action | Discover `GET /api/v1/actions`. Optionally preview the input at `POST /api/v1/actions/{key}/preview`. Start it at `POST /api/v1/actions/{key}/run` with a required `Idempotency-Key`. Follow the run returned in the 202 response. |
| Incoming webhook starts a process | Bind the published trigger's `webhookKey` to the dedicated API key UUID. Call `POST /api/v1/webhooks/{key}` with that credential and the same replay rules as an action start. The path identifies the process. |
| CRM sends a standalone request | Configure a [rule](GO_WEBHOOKS.md#standalone-rules) with a session at `/api/web/admin/outgoing`. The worker uses the publisher’s current access. |
| CRM sends a signed event | Manage subscriptions at `/api/web/admin/webhooks`. The configured API User needs access to the selected object's records and history. The delivery worker checks the subscription and current authorization before each attempt. |

See [workflow actions](GO_WORKFLOWS.md#discover-and-invoke-actions) for inputs, placements, cancellation and retry. For [outgoing delivery](GO_WEBHOOKS.md#receive-events), use the subscription's separate signing key. Authenticate the exact body, check freshness and deduplicate by delivery ID. Acknowledgment uses HTTP 2xx. Delivery can repeat or arrive out of order.
