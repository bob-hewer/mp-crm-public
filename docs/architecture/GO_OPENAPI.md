# Integration API discovery in Go

`GET /api/v1/openapi.json` returns an OpenAPI 3.1 document for one API key. Authenticate with the same `Authorization: Bearer …` header used to call the API. Browser sessions have no authority here. Obtain the document over the same protected connection as the data and treat it as private. It can name customer objects, fields and business actions.

The [platform contract](../../mp-backend/internal/api/v1/openapi.json) defines the stable routes, media types, error responses and shared schemas. The [v1 adapter](../../mp-backend/internal/api/v1/openapi_projection.go) embeds that file. For each request it makes a fresh document, removes static examples, selects operations and replaces templates with the caller's concrete paths. It keeps the Bearer security scheme and follows local references transitively to retain only reachable components. A missing reference aborts discovery.

## Scope and freshness

The [repository](../../mp-backend/internal/postgres/records_openapi.go) checks the active key and builds its [catalog](../../mp-backend/internal/core/integrations/catalog.go) in one serializable transaction. It uses the same published metadata, current role and group assignments, field visibility, relation targets and process versions as the corresponding data services. The catalog excludes raw definitions, access policies, expression programs, workflow steps, delivery addresses and credentials.

- `records:read` exposes the query and catalog services, readable objects and their visible attributes. An owner with no readable objects can receive an empty object catalog. Record changes and workflow starts also require `records:write` and the relevant grants.
- Storage is checked independently for each namespace and direction using the key scope and the owner's file permissions. A storage-only caller sees its permitted transfers without the record catalog or metadata revision.
- A missing, invalid or revoked key returns 401. A valid key without record read scope or any permitted file transfer receives 403. Authentication or catalog service failure returns 503. Discovery never falls back to the full platform document.

For an integration such as an MCP client, omit [protected field access](ACL.md#protected-field-values) from every direct and group role of its API User on the relevant object. The key's discovery document will then omit protected properties from read, create and update schemas. Review separately authorized formula results and relation labels when configuring the integration.

Responses use `Cache-Control: no-store`. Successful responses also vary on `Authorization`. The server shares no rendered document across requests. The top-level `x-mpcrm-revision` identifies the accepted record metadata publication. Membership changes, key rotation and workflow publication can change the document independently of this revision. Refresh discovery when those change.

## Reading the document

For a readable object named `Invoice`, look for `/api/v1/records/Invoice` and `/api/v1/records/Invoice/{id}`. Specialized operation IDs append the object, workflow or storage key, for example `getRecord_Invoice`. Remaining path parameters, required headers and error responses follow the platform contract.

The [schema projection](../../mp-backend/internal/api/v1/openapi_fields.go) provides separate property sets for reads, creates and updates. `Record_Invoice.values` references `RecordValues_Invoice`. A permitted update uses `UpdateRecordValues_Invoice`, and a permitted create uses `CreateRecordValues_Invoice`. Singular compound fields use flat attribute keys. Multiple values normally retain their array and item shape. For the [system tags field](FIELD_VALUES_GO.md#system-tags), reads return an array of names. The write schema also accepts a single name or `null`. Clients can discover the authorized directory at `GET /api/v1/tags`. Relation names are outputs. Supply IDs and any required parent type on writes. Generic cross-object payloads such as related graph nodes retain the platform envelope. Resolve each node's object before constructing its values.

| Extension | Meaning |
| --- | --- |
| `x-mpcrm-field`, `x-mpcrm-type` | Logical field and field type for a wire property |
| `x-mpcrm-targets` | Readable target types of that relation |
| `x-mpcrm-actions` | Candidate record operations for this object |
| `x-mpcrm-stage-field`, `x-mpcrm-transitions` | Visible pipeline field and candidate transitions |
| `x-mpcrm-unique-keys` | Complete visible sets of logical fields for upsert matching |
| `x-mpcrm-action` | Published API action, scope, version and declared parameters |

Action preview and run paths carry a typed request body for each executable action. A [standalone action](GO_WORKFLOWS.md#discover-and-invoke-actions) has one pair of paths regardless of the number of handlers. Its run response includes `launches` when more than one handler starts. The credential-specific document describes its choices, structured columns and relation targets visible to the caller. The action list exposes parameter kinds and required flags. Browser forms, launch expressions and the explicit run result stay on the browser interface. Incoming webhook paths appear only for active processes bound to this credential. Their input follows the platform workflow envelope. Keep the required `Idempotency-Key` stable when retrying the same request. [Outgoing webhooks](GO_WEBHOOKS.md) have a separate administration grant.

Discovery describes candidate operations across accessible records. Ownership, group membership, record state, target visibility, field rules, workflow permissions and current versions can narrow a particular operation. Use the record schema and row capabilities endpoints for more detail. Each request still performs its own authorization and validation.

## Extending discovery

Add the platform operation and response contracts first. Provide the operation's visibility decision and specialize its inputs or output if they depend on the caller. Extend the [projection tests](../../mp-backend/internal/api/v1/openapi_projection_test.go) to cover the operation under applicable grants and the [PostgreSQL checks](../../mp-backend/internal/postgres/records_openapi_test.go) when a permission source changes. The projection tests check coverage of the platform operations, distinct operation IDs, path parameters and component references.
