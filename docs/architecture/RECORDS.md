# Records

## Go record API

### Root record limit

Count the records the client is listing or acting on. Both APIs accept up to **200 roots per page or explicit batch**. For example, 200 orders with several line items each occupy 200 slots. Fetching line items as the main object counts those items as roots. A relation picker counts candidates. References inside values, related records and cascade effects use their own graph limits. Byte limits still apply.

- Use 50 as the default list, search and picker size. Send an integer `limit` from 1 to 200. An explicit 0 or 201 returns HTTP 400. A [query](QUERY_API_GO.md#query-one-object) can return fewer items when it reaches the size budget. Continue with `nextCursor`. The full matching count can exceed 200.
- The browser's [complete search snapshot](QUERY_API_GO.md#browser-result-pages) can return more than 200 matches in a single size-limited response. It accepts no paging arguments. The server reads bounded groups of rows within the same transaction.
- Each explicit list of roots has the same maximum, including `ids` for row capabilities, `exclude` for a selection, `items` for either bulk mode, JSON import `rows` and export `ids`. An oversized request is rejected before execution. The server never silently discards the extra inputs.
- For larger selections use [all matching records](#selecting-and-changing-multiple-records) and `mode: "chunked"`. Use [NDJSON file import or whole-object export](GO_JOBS_API.md#bulk-imports-and-exports) for larger transfers. The server processes at most 200 roots per step. A selection token carries its own total. Separate HTTP requests have independent commit boundaries.

### Shared example for the record editor

[The quote fixture](../../mp-backend/internal/app/testdata/quote.json) supplies metadata, decimal prices, a leap day and expected record values for a fresh installation. [The HTTP test](../../mp-backend/internal/app/record_graph_integration_test.go) uses an administrator and a key with record access. Browser tests can replay the same steps.

1. Submit `objects` with the current revision to `POST /api/web/admin/metadata`. Use an empty object namespace for the example so numbering starts at one.
2. Create a `RateCard` through `/api/v1/records/RateCard` using `tariff` as `values`. Copy the returned UUID into `line.tariffId`.
3. Create a `QuoteLine` through `/api/web/records/QuoteLine` using the extended `line` as `values`. Both price fields should equal the initial rate.
4. PATCH the rate card with its latest version and `change` as `values`. Read the line on both transports. Compare the subset of `values` in `expected`. The stored offer keeps the original price until the tariff link changes. The live lookup follows the rate card immediately.
5. Delete the line at its latest version. Its ordinary integration GET returns 404. The browser can also [expand the attachment tree](GO_ATTACHMENTS.md#expand-the-attachment-tree) of an active record. See [file examples](GO_ATTACHMENTS.md) and [discussion examples](GO_COLLABORATION.md) for staging files and creating comments before deletion.

[Computed fields](CALCULATIONS.md#computed-fields-in-go) use the ordinary read-only scalar representation in `values` for both API families. Omit these keys from writes. A missing result and an explicitly returned null have different meanings.

The web and v1 adapters use the same [PostgreSQL record repository](../../mp-backend/internal/postgres/records.go). Both APIs expose the shared record routes by default. Creation drafts exist only on the browser API. The [object ACL](ACL.md) limits rows and values for each authenticated actor. Human sessions and integration keys remain separate credentials. Audit values and credential fields are server-owned. Generic mutations cannot modify the User object.

Use the [object catalog and row actions](QUERY_API_GO.md#object-catalog-and-row-actions) to build menus and the [saved views](QUERY_API_GO.md#saved-views) to initialize tables. For a creation form combine accepted edits with [creation defaults](FIELD_VALUES_GO.md#creation-defaults) and [private draft results](CALCULATIONS.md#private-draft-results). See [multi-record commands](#selecting-and-changing-multiple-records) for checkbox and query selections.

Record URLs are relative to either `/api/web` or `/api/v1`. See the [integration OpenAPI document](../../mp-backend/internal/api/v1/openapi.json) for request schemas and status codes. Web mutations require the trusted origin, session cookie and CSRF header.

| Operation | Behavior |
| --- | --- |
| `POST /api/web/records/{object}/drafts` | Opens a private server-side draft and returns its UUID and revision. No business row exists yet. |
| `GET`, `PATCH`, `DELETE` on `/api/web/records/{object}/drafts/{id}` | Read the known draft, validate and apply an edit, or discard the draft. DELETE takes the draft revision in the query. |
| `POST /api/web/records/{object}/drafts/{id}/validate` | [Check a proposed draft edit](FIELD_VALUES_GO.md#browser-editor) without changing the revision. Use `final: true` to check creation requirements for the whole graph. |
| `POST /api/web/records/{object}/drafts/{id}/save` | Validates and commits every node and relation. Takes the expected draft revision in the body. |
| `POST /records/{object}` | Creates the record with the supplied UUID `id`, or generates one. Returns the committed `{id, version, values}`. |
| `GET /records/{object}` and `GET /records/{object}/{id}` | Read a page ordered by ID or a single active record. The default `limit` is 50, with a maximum of 200. |
| `PATCH /records/{object}/{id}` | Applies the supplied `values` against the supplied record `version`. Omitted fields keep their values. |
| `POST /api/web/records/{object}/{id}/validate` | [Check a proposed PATCH](FIELD_VALUES_GO.md#browser-editor) without changing the saved record. |
| `POST /records/{object}/duplicates` | Find [visible matches](#finding-duplicates) by submitted values. |
| `POST /records/{object}/merge` | [Preview or confirm](#merging-two-cards) a versioned pair. |
| `POST /api/v1/records/{object}/upsert` | Integration only. [Update or create](#integration-intake) by unique keys, or receive a conflict receipt. |
| `GET /api/web/records/{object}/conflicts` | Administrator only. List [integration conflicts](#reviewing-integration-conflicts). |
| `POST /api/web/records/{object}/conflicts/{id}/resolve` | Administrator only. Record a decision against the chosen version. |
| `POST /records/{object}/{id}/lifecycle-preview` | [Count affected records](#cascade-preview-and-restoration) before a move or restore. |
| `DELETE /records/{object}/{id}?version=N` | Moves an active row to the [trash](#trash-and-restoration) with the `delete` grant. Returns 204. |
| `POST /records/{object}/{id}/archive` | Moves an active row to the same trash under the `delete` grant. Send `{"version":4}`. Returns 204. |
| `GET /records/{object}/trash` | Returns `{items, limit, offset}` for trashed rows in the reader's scope. |
| `GET /records/{object}/trash/{id}` | Returns the trashed row with its current version and `deletedAt`. |
| `POST /records/{object}/trash/{id}/restore` | Send `{"version":5}`. Returns 200 with the active record. Requires both `read` and `delete`. Optional `values` also require ordinary update permission. |
| `POST /records/{object}/trash/{id}/purge` | Permanently removes a trashed row. A human administrator must send `{"version":5,"confirm":true}`. Returns 204. |
| `POST /records/{object}/trash/empty` | Confirm permanent deletion of every current tombstone of this object. Returns 201 with a job receipt or 200 for an empty trash. |
| `GET`, `PUT`, `DELETE` on `/records/{object}/{id}/relations/{field}` | Read, replace or clear the endpoint. PUT takes the record version and only that field's writable values. DELETE takes the version in the query. |
| `PUT` or `DELETE` on `/records/{object}/{id}/relations/{field}/{targetObject}/{targetId}?version=N` | [Set or remove one member atomically](#atomic-membership-edits). Other members of a collection are preserved. |
| `POST /api/web/records/{object}/{id}/relations/{field}/validate` or `/delta` | [Check or apply additions and removals](#atomic-membership-edits) against a single source version. |

GET requests for active records, individual relations and the trash list accept `includeAvatar` (default `true`) and `includeCover` (default `false`) as query parameters. For example, `GET /records/Invoice?limit=20&includeAvatar=false&includeCover=true` requests covers and skips avatars. Look for an optional `avatar` or `cover` beside each row's `values`. See [record images in collections](GO_IMAGES.md#record-images-in-collections) for the download contract.

The [shared HTTP handler](../../mp-backend/internal/api/recordhttp/handler.go) validates pagination for active records, trash and integration conflicts before calling the repository. Supply `limit` and `offset` at most once each, as decimal digits without signs or leading zeroes. The offset defaults to 0 and can reach 2,147,483,647 on every supported integer width. Invalid parameters return HTTP 400. The trash and conflict lists allocate space as they read results, so an empty page needs no storage for the requested page size.

For projected pages, filters, sorting, counts and cross-object title lookup, see [reading records over HTTP](QUERY_API_GO.md). The [query plan](QUERIES.md#go-record-queries) shares the authorization and projection path used here.

Both APIs support [record discussions](GO_COLLABORATION.md). The browser API also supports [WebSocket updates and conflict comparison](LIVE_UPDATES.md#go-browser-protocol), [record history](GO_HISTORY.md), [notifications](GO_COLLABORATION.md#delivery-and-freshness) and [Web Push](GO_PUSH.md).

### Trash and restoration

The [Trash section](NAVIGATION.md#entry-and-route-ownership) requests `GET /api/web/trash` once when its overview opens. The browser receives `{"items":[{"object":"Task","total":1}]}`. Counts include only trashed rows in the reader’s current scope. Omit inaccessible objects, User and objects with no matching rows. The overview loads no record contents or schemas. Opening a group obtains its current rows and capabilities independently, since membership can change after the overview loads.

The [trash view](../../mp-frontend/src/workspace/Trash.tsx) checks the row’s current version and capabilities before offering restoration or permanent deletion. After a change it returns to the first page and invalidates the overview counts. For a [service-only object](GO_METADATA.md#factory-protection) it also invalidates task lists, task workspace pages, task catalogs, planning data and the global calendar. This lets a restored task reappear in its authorized views without exposing a standalone directory.

Use the [trash repository](../../mp-backend/internal/postgres/records_trash.go) through the same URL prefix as the active record. Archiving and deleting both hide the record from active queries, details and relation membership. Each requires its own [row grant](ACL.md) and the current active version. A trashed business record retains its UUID, physical links and values. It releases its [unique keys](GO_METADATA.md#composite-uniqueness-in-go), including one-to-one claims, when the move commits. After 100 full days in the trash a record is eligible for [automatic purge](GO_JOBS.md#trash-retention). Show `deletedAt` and the retention period. Cleanup runs daily and can be delayed by required links, concurrent work or a paused queue. Restoring and then deleting a record restarts its retention period.

To build a trash view, fetch `GET /records/Order/trash?limit=50&offset=0`. The server applies `read` scope before pagination and orders by deletion time descending, then UUID ascending. The default limit is 50, the range is 1–200 and the offset starts at zero. Each item and the separate trash detail response use the same shape. An authorized result can look like this.

```json
{
  "id": "09aa57a3-82d0-468c-9091-95706e6c6d15",
  "version": 5,
  "deletedAt": "2026-03-19T13:41:26.391Z",
  "values": {"name": "Repair"}
}
```

The timestamp is UTC. The [delete grant](ACL.md#role-templates-creation-and-migration) controls both directions within the caller’s read scope. The [read projector](#go-read-projection) applies current field and attribute permissions. Links to active records use the same [label and navigation rules](#relation-labels-and-navigation) as the active list. A linked name may therefore change while the record is in the trash. File downloads require an active owner. In the trash the image options apply only to open links to active records. Trash responses omit the source record's previews, edit states and warnings. For integration keys, viewing requires `records:read`, archiving and deleting require `records:write`, and restoring requires both. API keys cannot purge records. The generic trash operations exclude User. Only an administrator can change Group or Role. General is protected from removal.

Refresh the trash after a 204. Send the **trash version** from the list or detail when restoring or purging. Each move and restoration advances the version and updates audit fields. A stale version returns 409 `RECORD_VERSION_CONFLICT`. A row in the wrong lifecycle state or outside the allowed row scope returns 404. Missing object or operation permissions return 403. Use a fresh request after reloading the row or [replay the original request](#retrying-a-mutation) after a lost response.

Restoration competes for the same keys as an ordinary write. HTTP 409 `record_restore_unique_conflict` on web or `RECORD_RESTORE_UNIQUE_CONFLICT` on v1 leaves the record in the trash. Use the visible values from the trash detail to [find the active card](#finding-duplicates). The user can correct the active card and retry, keep both versions in their present states, or transfer selected values by [merging](#merging-two-cards). Two tombstones in one atomic restore can conflict with each other even when no active card matches.

The [restore transaction](../../mp-backend/internal/postgres/records_trash.go) checks required scalar values, collections and links on the final active graph. If an entry needs its folder, restore the folder first. Restoring an entry rechecks current relation filters and dynamic validation. Existing scalar values can survive becoming read-only. Surviving active endpoints whose membership changes receive new versions, and the server refreshes dependent computations. Refresh the affected records as well as the restored one. A rejected transition rolls back all changes. A validation failure involving other rows returns 400 `INVALID_RECORD` without identifying those rows.

When a new requirement blocks a single restore, submit a correction such as `{"version":5,"values":{"code":"A01"}}`. The nonempty `values` object accepts ordinary writable inputs other than relations on the selected root. The [graph writer](../../mp-backend/internal/postgres/graph_repository.go) checks these edits under current permissions and field rules. A successful correction and restore advance the version once. On failure, the record keeps its previous version in the trash. Bulk commands accept no corrections. Resolve incompatible schema changes on dependent records before retrying a cascade.

#### Emptying the trash

Before [purging](../../mp-backend/internal/postgres/records_purge.go), ask for explicit confirmation and warn that recovery from the trash becomes impossible. Omitting `confirm: true` returns 400. Purge requires administrator status, `read` and `delete`. It detaches remaining physical links and removes the typed row and its identity. A surviving record, including another tombstone, must retain at least one stored member of each unconditionally required relation affected by the purge. Removing its last member returns 409 `RECORD_IN_USE`. The same error protects Role records because policy files can still refer to their keys. A trashed role can be restored. An atomic selection may remove mutually dependent records together. The server checks all versions before changing the first row and updates each selected record once.

For one record, use `POST /records/{object}/trash/{id}/purge` with the current trash version and confirmation. For selected rows in the trash, send [a batch command](#selecting-and-changing-multiple-records) with `action` set to `purge` and include `confirm: true`.

To empty an object's trash, offer the action only when the object catalog advertises `purge`. Warn that permanent removal covers **all** current trash records of this object, including rows outside any filter or page. Earlier committed pages cannot be undone. After confirmation send `POST /records/{object}/trash/empty` with exactly `{"confirm":true}`. Use a fresh `Idempotency-Key` for the command. The server captures the IDs and versions in the submission transaction. Later additions stay in the trash. If exact membership must be reviewed before submission, obtain a selection first and submit that token to `/bulk` instead.

* HTTP 201 returns a [chunked job](#selecting-and-changing-multiple-records). Poll `GET /records/{object}/bulk/{id}` with the returned `jobId`. A stale version, restored row or blocked dependency can stop a page. Refresh after success or failure.
* HTTP 200 returns `{"mode":"chunked","action":"purge","state":"succeeded","total":0,"processed":0}` with no job when the trash is already empty.
* More than 100,000 rows returns HTTP 400 without queuing a partial selection. Submit smaller filtered selections with `trash: true` or use batches of explicit trash IDs and versions. Re-read the first page after each successful removal so that offset changes cannot skip records.

#### Cascade preview and restoration

On either API, send `POST /records/Order/{id}/lifecycle-preview` with `{"version":4,"action":"delete"}`. Supply the active version for `delete` or `archive` and the trash version for `restore`. Do not send an idempotency key. A successful response includes the root exactly once.

```json
{"total":7,"counts":{"Order":1,"Item":3,"Project":1,"Line":2}}
```

Use these counts in the confirmation dialog, then send the normal versioned command. The preview runs the transition in a transaction and rolls it back. It reserves nothing. Reload on a conflict. The actual command recomputes membership and verifies permissions. The preview needs read access to the root and the operation itself. Each dependent requires read access and the corresponding action. A refusal aborts the transaction without returning partial counts or a list of hidden IDs.

Only a restore preview accepts corrections, for example `{"action":"restore","version":5,"values":{"code":"A01"}}`. The [trash view](../../mp-frontend/src/workspace/Trash.tsx) prompts for missing required inputs on the selected record when the server identifies the field and the current schema and row expose it for editing. This form excludes relations, images and attachments. It retains entered values if another required field needs attention. Preview the corrected record again, then confirm the result and send the same version and values to the restore endpoint.

The [endpoint flag](GO_METADATA.md#default-titles-and-paired-relations) applies when archiving or deleting a record. If two orders still share a project, losing one order leaves the project active. Losing the last one moves the project and any eligible project lines to the trash. The check includes active peers outside the current view. Cycles terminate and each record changes once. An atomic transition including roots and dependents is limited to 2,048 records. HTTP 409 `cascade_limit` on web or `CASCADE_LIMIT` on v1 leaves it unapplied. Reduce the selection or process dependent records first. Ordinary unlinking, merging and permanent purge do not start a cascade.

The [cascade planner](../../mp-backend/internal/postgres/cascade.go) also follows a CRM record's [owning task](GO_TASKS.md#synchronizing-a-crm-record-and-its-root-task) and that task's active descendants. The ownership edge lives in `task_contexts` outside the relation catalog. Preview counts, authorization and size limits apply to the entire tree. Other tasks attached to the record, blockers, waiting tasks and ordinary associations stay outside the cascade unless they independently belong to the tree. An ordinary task with active children still requires those children to be moved or removed first.

The owner cannot enter the trash while its source stays active or leave it while the source stays in the trash. A legacy root left active after its source was removed can enter the trash together with its descendants. Deleting a [task board](GO_TASKS.md#list-boards-and-backlog) separately checks the remaining boards and releases its tasks to the backlog. Those released tasks count against the transaction limit but stay active.

Restore follows the recorded cause of removal within the original operation, including nested dependents. Items trashed independently remain in the trash. When several roots remove the final peers together, the server records one triggering parent for each dependent. Restoring all roots together recovers the group. Restoring one root alone follows only its recorded descendants. Restoration rechecks current constraints and permissions. If a surviving record already holds a required unique value, the entire restore rolls back. The normal retention and purge rules apply to each tombstone.

### Selecting and changing multiple records

Use the same paths under `/api/web` and `/api/v1`. Browser POST requests require a trusted origin, session and CSRF token. Integration reads and selections require `records:read`. Submitting a change requires both record scopes. Supply one JSON object with `Content-Type: application/json` and keep it within 1 MiB. Send `Idempotency-Key` only on the mutation. The [saved view](QUERY_API_GO.md#saved-views) stores reusable criteria. A selection freezes the matching IDs and versions for one command.

| Request | Successful result |
| --- | --- |
| `POST /records/{object}/selections` | 201 with `token`, `count` and UTC `expiresAt` |
| `POST /records/{object}/bulk` | 200 after atomic commit or 201 with the queued job ID |
| `GET /records/{object}/bulk/{id}` | 200 with progress for the job ID, same subject, credential and object |

The [bulk editor](../../mp-frontend/src/workspace/Bulk.tsx) locks the selected field and its value while awaiting the response. Retrying the same values after a failed request retains the command key. For explicit checkboxes submit `items` directly to `/bulk`. Send distinct IDs and the versions the user reviewed. For example, an atomic update applies the same patch to both rows.

```json
{
  "mode": "atomic",
  "action": "update",
  "items": [
    {"id": "09aa57a3-82d0-468c-9091-95706e6c6d15", "version": 5},
    {"id": "9724a823-85f4-4c64-b153-d08ade4b5560", "version": 1}
  ],
  "values": {"priority": 2}
}
```

For **all matching records**, first POST to `/selections`. Carry over `filter` or `filterText` and optional `search` from the [object query](QUERY_API_GO.md#query-one-object). Omit paging, sort, projection, candidate and source options. Use `exclude` for up to 200 distinct unchecked IDs. An empty object selects every readable active record of that object. Set `trash` to true to select deleted rows instead.

```json
{
  "filter": {"field": "priority", "op": "eq", "value": 2},
  "exclude": ["09aa57a3-82d0-468c-9091-95706e6c6d15"]
}
```

The server selects in UUID order and rejects the whole request when it finds a 100,001st match. Narrow the criteria after this error. Show the returned count before confirmation and disable execution for zero. Later matches cannot enter the selection. The token stores no field values and cannot be used for export. The issuing subject and key have 30 minutes to submit it against the same object and lifecycle state. A consumed, expired or foreign token returns 404. Changes to the publication or ACL revision before submission return 409. Rebuild the selection and ask the user to review its new count. Changing the UI filter also requires a fresh selection.

Send exactly one of `items` (1–200) and `token` to `/bulk`. The following example submits a selection for background processing.

```json
{
  "mode": "chunked",
  "action": "archive",
  "token": "dabde772-4276-4f37-8b28-b03b53b120ea"
}
```

* `update` requires a nonempty `values` patch. Omit this property for every other action. Each selected record passes the ordinary field, relation and graph checks.
* `archive` and `delete` move active records to the trash under the same `delete` grant.
* `restore` and `purge` require trashed rows. Only `purge` requires and accepts `"confirm": true`. Warn about permanent deletion first. The same [restrictions](#trash-and-restoration) apply as for a single record.

Choose `atomic` for at most 200 records that must succeed together. The server checks every version and permission in one transaction. A failure rolls back the entire set. A successful response contains `mode`, `action`, `state: "succeeded"` and matching `processed` and `total` counts. Refresh affected rows, related rows and the list count after commit.

Use `chunked` for independent edits when partial completion is acceptable. The initial result additionally includes `jobId`. Keep it across navigation and poll the progress URL with that ID. A lost submission response can be [retried with the same key](#retrying-a-mutation). A replay returns the original job receipt. Poll for the current state.

For a single deferred update the browser can include `runAt` in the same command, for example `"runAt":"2027-01-15T09:30:00+03:00"`. Supply a nonzero RFC 3339 timestamp with an offset or `Z`, `mode: "chunked"`, `action: "update"`, one explicit versioned item and the changed `values`. Selections, other actions, atomic mode and integration requests reject this option. Both submission and execution require [`jobs.create`](GO_JOBS_API.md#operating-the-queues) in addition to the ordinary record permissions. Omitting `runAt` keeps normal dispatch and requires no job grant, even in chunked mode. Changing the timestamp changes the command and requires a fresh idempotency key.

The [worker](../../mp-backend/internal/postgres/records_batch_job.go) becomes eligible at that instant, subject to group dispatch and available capacity. A past time is already eligible. The delay reserves no record or queue. At execution the worker checks the current actor, publication digest, permissions, row version and ordinary graph rules. A stale record causes failure and stays unchanged. Inspect the [run summary](GO_JOBS_API.md#operating-the-queues) before deciding whether to review and submit another update.

```json
{
  "mode": "chunked",
  "action": "archive",
  "jobId": "c1b07aee-dbfb-4b89-b528-8ed6cca7e3fc",
  "state": "queued",
  "total": 231,
  "processed": 200
}
```

`queued` and `running` are intermediate states. Terminal states are `succeeded`, `failed` and `canceled`. `failure`, when present, is the last safe worker error code. Use `state` to decide when to stop polling. Each [job step](GO_JOBS.md#bulk-records) commits up to 200 records in input order or selection order. A conflict, rejected rule, revoked credential or changed publication can stop a later step. This includes a change to a later record caused by an earlier page. On failure report `processed` of `total`, refresh the data and review a new selection for any remaining work. Avoid resubmitting the entire command automatically.

### Retrying a mutation

A client can send one `Idempotency-Key` header with a persisted record or relation mutation on either transport. Use 1 to 128 printable ASCII characters. Each actor has a separate key space shared across their mutations. Use a new key for a new command. Clients that omit the key retain ordinary UUID and version conflict behavior.

PostgreSQL commits the key, request fingerprint, HTTP status and projected response in the same transaction as the mutation. A matching retry, including one racing the original or reaching a restarted daemon, receives the original successful response. This includes server-allocated record IDs and empty 204 responses. The fingerprint covers the method, endpoint, expected version, values, draft IDs and related nodes. For a single member DELETE, it also records whether the client requested the updated relation. Keep that choice on retries. JSON object order and whitespace do not affect it. A different command with the same key returns 409. A failed transaction leaves the key free for a corrected command.

A retry still authenticates and checks the required actions and current key scopes. The saved projection is withheld after a change to the published catalog, ACL revision, account type or administrator status. Policies, membership, changes to configured ownership and removal of records can invalidate the ACL revision even for another actor or object. A refused replay never reruns the mutation. Inspect the current record before issuing a new command with a new key. PostgreSQL retains the receipt key, fingerprint and status for the lifetime of the actor. A [maintenance job](../../mp-backend/internal/postgres/maintenance.go) can discard the response body after an ACL revision invalidates it. The key stays reserved.

After a transport failure, the browser retries a record PATCH once with the same key and command and adds `Prefer: return=minimal`. An authorized replay still returns the saved row. If access or the projection has changed, the server can instead confirm a committed HTTP 200 for the same human subject, key and fingerprint with HTTP 204 and `Preference-Applied: return=minimal`. It returns no record data. This fallback excludes integration credentials and pending role publication. The workspace confirms the save even when the live revocation has already closed the card. A mounted card refreshes its permissions and leaves if read access was lost. Both table editors close on confirmation. The main table follows its subscription and a linked table refreshes the authorized row. Further edits require a newer authorized version. A bare 204 does not confirm a retry. A confirmed booking replacement forms a new command with its own key. A retry repeats the final body including the replacement without asking the user again.

### Editing a server-side draft

Each new creation form opens a separate draft. The client keeps its UUID and current revision for that form. A reload can fetch the same UUID. Opening another form starts another draft. Closing the [creation card](RECORD_CARDS.md#editing-and-leaving) sends DELETE with the draft revision after any required confirmation. The server never picks a previous draft automatically. A draft belongs to its authenticated human subject. Integration keys have no draft routes. Redis holds its accepted input and extends the 24-hour expiry on access. Instances sharing the same configured database endpoint use the same draft namespace. Expiry or loss of the Redis state discards uncommitted input.

Append [`relatedFields`](QUERY_API_GO.md#related-display-fields) to the open, GET or PATCH URL to project display values for the root. Paths can cross both new nodes in the accepted graph and readable saved records. PATCH uses the candidate graph and returns its projection only after the revision check succeeds. The response's `relatedValues` stay outside Redis, `values` and `related`. Read again with the desired paths to refresh an external dependency without editing the draft.

For example, after opening a Payment draft at revision 1, send `PATCH /records/Payment/drafts/{id}` with `{"revision":1,"values":{"amountValue":"100.00","amountCurrency":"RUB"}}`. On success the response contains the new revision and current graph. A later blur can send only `{"revision":2,"values":{"name":"Deposit"}}`. A one-to-one picker excludes occupied records. Picking or changing a selection makes no reservation.

A draft PATCH validates the submitted logical fields using their current definitions. For a check without updating the draft use [draft validation](FIELD_VALUES_GO.md#browser-editor). Enter all attributes of a singular compound together on its first edit. Explicitly clearing a required field fails even in an incomplete draft. Unvisited required fields can remain absent. Unique fields are checked against the graph and current stored values. The service prepares one candidate from the owner’s current snapshot. After preview succeeds, Redis commits those prepared bytes only if the expected revision still matches and the draft is unfrozen. An invalid edit returns 400 with safely addressable issues and leaves the entire draft at its previous revision. A stale revision returns 409. Clients should serialize patches within a form and fetch the known draft after a lost PATCH response. Preview reads the database without reserving keys, creating records or running save rules. Preview and Save compile relation assignments against their stored memberships using the same planning rules. Preview checks explicit changes and any inverse endpoints they clear, including the readability of removed members. A graph may still be incomplete while editing. Save also verifies connectivity and all new records in its write transaction.

To commit the accepted graph, POST `{"revision":3}` to its `/save` endpoint. PostgreSQL rechecks authorization, required values, uniqueness, connectivity and the resulting relations in one transaction. If PostgreSQL definitely rolled back, the same draft revision remains editable and can be discarded. This includes a receipt write failure after the graph was written inside the transaction. If the connection loses the commit reply, the graph stays frozen until a retry of the same save resolves the outcome or the draft expires. A successful response contains the saved root record and closes the draft. The same owner can retry that UUID and revision after losing the response, even if Redis has since expired. The PostgreSQL receipt enforces the same access checks as a replay of a persisted record operation. Opening a draft accepts an optional `Idempotency-Key` scoped to the owner's Redis state. Other draft operations use the revision and do not accept that header.

For a browser session saving a `Task` draft, `/save` also accepts `taskContext` with the originating CRM record's `object` and `id`. [Quick entry on a card](GO_TASKS.md#browser-workspace) creates a child of that record's owning task in the receipt transaction. The object must have tasks enabled. The server checks access to the source, the parent and the new child, including the permissions needed to attach a task. A missing or inaccessible target rolls back the save. The context is part of the receipt fingerprint, so a retry must include the same target.

#### New records added through a relation

Keep new related records in the same private root draft. A draft PATCH can add or edit a new node by UUID in `related`. Supply a link in the submitted values using the [published endpoint](GO_METADATA.md#default-titles-and-paired-relations). For example, to add a new customer to an order at revision 2, submit the following patch.

```json
{
  "revision": 2,
  "values": {"customerId":"7cf0bdd2-bb2c-4c3b-ac32-5291d21552ef"},
  "related": [
    {"object":"Customer","id":"7cf0bdd2-bb2c-4c3b-ac32-5291d21552ef","values":{"name":"Acme"}}
  ]
}
```

Match [preview results](CALCULATIONS.md#private-draft-results) and child rule states by object and UUID. Reuse the same UUID for further edits. Drop a new node with `removeRelated` and remove references to it in that patch. Discarding the root abandons the new nodes and releases their [reservations](GO_GENERATED_VALUES.md#assignment-and-ownership).

Use the ID of a saved record directly in a link. A private creation draft rejects `related[].version` and leaves the accepted revision intact. Use a direct versioned command to edit saved records together. Save checks connectivity across the proposed graph, including inverse links.

### Saving a draft graph

Both APIs also accept direct POST and PATCH commands without server-side draft state. A command may carry up to 127 related records within a 1 MiB JSON body. The limit of 2,048 references includes explicit member operations, requested members and removals discovered when replacing a collection, even for `[]`. A replacement exceeding the budget returns `relation_limit` and rolls back. Split large edits into smaller membership changes. Declare each UUID once in `related` and refer to it in field values from any node. A related node without `version` is a new record. Supply the current positive version to edit an existing member of the connected graph. Version conflicts roll the whole graph back. All new nodes must be reachable from the root, including through inverse links. A draft UUID does not reserve a unique business value. A UUID collision at creation or a stale version at update returns 409.

To replace a permit from a saved vehicle, submit a single `PATCH /records/Vehicle/{id}` with the current vehicle version. The final graph must allow the previous permit to be detached. The new permit and the replacement link commit together.

```json
{
  "version":4,
  "values":{"permitId":"16825381-3301-42b9-9b0c-e9c80f528eaf"},
  "related":[{"object":"Permit","id":"16825381-3301-42b9-9b0c-e9c80f528eaf","values":{"name":"B"}}]
}
```

For a Ticket with a single team, multiple [system tags](FIELD_VALUES_GO.md#system-tags) and a currency field, submit the following body to `POST /api/v1/records/Ticket` after generating record IDs. The browser endpoint uses catalog keys in the tag array.

```json
{
  "id": "09aa57a3-82d0-468c-9091-95706e6c6d15",
  "values": {
    "name": "Repair",
    "budgetValue": "12345.67",
    "budgetCurrency": "RUB",
    "teamId": "c0ae1cd1-47bb-4972-a236-c3fc28fe763b",
    "tags": ["Mechanical", "Urgent"]
  },
  "related": [
    {"object": "Team", "id": "c0ae1cd1-47bb-4972-a236-c3fc28fe763b", "values": {"name": "Workshop"}}
  ]
}
```

The repository validates the published endpoints, field values and target types. One serializable transaction writes the identities, object rows, physical links, audit values and record versions. Publication cannot change the active SQL bindings during that transaction. An empty required field on a new node or an explicit attempt to clear one on an existing row returns 400. Checks on implicitly modified endpoints cover the affected field. Unrelated historical empty fields do not block a PATCH. A rejected request creates no new record or partial link, even when a database constraint fails on the last write. After correcting the problem, the caller may reuse the draft UUIDs. The repository evaluates [dynamic conditions](FIELD_VALUES_GO.md#dynamic-rules) and applies the [computed field policies](CALCULATIONS.md#computed-fields-in-go) to the proposed graph. Ordinary compound fields and collections work directly from their stored attribute declarations. A custom type that needs its own resolver, such as a contact link with an extra stored role, requires a record codec. The repository excludes these fields from reads and rejects submitted values before writing any node.

PostgreSQL can reject independent writes when serializable transactions read overlapping index pages. For standalone record mutations and replay-protected commands, the repository retries a server-reported serialization failure or deadlock in a fresh serializable transaction. It rebuilds the operation from the original command, checks the current permissions and expected versions, and waits between attempts outside the connection pool. A command has at most seven attempts including the first. Persistent contention returns a conflict. An obsolete record version still fails. A lost commit reply and a failure publishing permissions after commit do not trigger this automatic retry.

A sequential scan can make a serializable transaction track reads of an entire table, even when a command targets a single ID. While a serialization retry is pending, writers of the same root object type in this process and catalog revision ask PostgreSQL to prefer index scans and plan with the supplied parameters. This also covers new writers that overlap the retry. These settings are local to the write transaction. Reads, unrelated root types and subsequent writes after contention subsides use the ordinary planner settings.

Names of relation targets are derived from the current title field during reads. On write send a single link ID (and `ParentType` for a polymorphic link), or a collection of items containing `id` and, where required, `parentType`. Linked display names and audit fields cannot be authored in this payload. An ordinary compound value such as currency must be supplied or cleared as a whole.

### Editing a graph in Go

[Graph](../../mp-backend/internal/core/records/graph.go) owns the editable state of the tracked records and shares one immutable catalog. A new draft has a stable UUID and version zero. Existing records carry their visible original values and the version that was fetched. Assignments are retained separately, including explicit nulls. `Revert` discards a record’s pending assignments. `SetLinks`, `Links` and `Value` use the catalog’s endpoint and field definitions. `FieldChanged` compares the effective value with the loaded baseline, including changes made from the inverse side. An inverse relation can be inspected before either draft is written. Reverting the graph clears pending membership and field edits and discards attached drafts. The [field-value contract](FIELD_VALUES_GO.md) describes the canonical values for each kind.

Use `EditMembership` to add or remove a single member. It updates earlier `SetLinks` assignments on either side while preserving unrelated collection members. Adding to a singular endpoint replaces its previous value, so removing that addition leaves the endpoint empty. A later edit to the same membership supersedes an incompatible pending member edit from either side. The same applies to a later `SetLinks`. Two contradictory explicit replacements remain invalid. These rules also apply inside `BeforeSave`.

The [repository](../../mp-backend/internal/postgres/graph_repository.go) authorizes the participating identities, checks versions, validates the graph and applies its SQL plan in one transaction. `Graph.Save` replaces its baselines and versions only after the commit is acknowledged, including any drafts added by a rule. On failure it retains the caller’s pending edits. An unacknowledged commit has an unknown outcome. API clients can replay the original idempotency key before attempting corrections.

`GraphRules.BeforeSave` is a synchronous integration point for record saves. It receives a working copy in the transaction, with current authorized baselines for existing nodes. Changes it makes go through the same checks as user edits. A serialization retry can run this rule again. Rules must keep effects within the graph. The `Committed` callback runs only after an acknowledged commit, and replaying a stored response skips both callbacks. The callback is an in-process notification. [History](GO_HISTORY.md) records durable changes inside the transaction separately. Delivery to an external integration still requires its own acknowledged outbox.

Reading a logical field through `Graph.Value` overlays its assigned attributes on its loaded attributes. Call `Current` for a detached snapshot of the complete record. Each published catalog indexes command attributes by logical field and lists the required fields for creation. Its repository model prepares codecs, write policies and value constraints once per revision. PATCH validates the submitted fields and [affected rules](FIELD_VALUES_GO.md#validation-on-partial-updates). Creation also checks omitted required scalar fields. Authorization uses the current principal and row scopes.

### Errors and warnings

For autosave, PATCH only the fields the user chose to edit. Omission preserves a stored value. Resubmitting the same value still selects its checks. An explicit null in a mandatory field is invalid even when the stored value is already null. Zero and false count as present. See [validation on partial updates](FIELD_VALUES_GO.md#validation-on-partial-updates) for the example order definition and the rules that select checks.

| Result | Browser API | Public API |
| --- | --- | --- |
| Detail GET or accepted root PATCH, HTTP 200 | `warnings[]` if any | `warnings[]` if any |
| Rejected command with an addressed `required`, `invalid_value` or `invalid_when`, HTTP 400 | `error: "validation_failed"`, `action`, `issues[]` | `error.code: "VALIDATION_FAILED"`, `error.action`, `error.issues[]` |
| Other invalid record values, HTTP 400 | `error: "invalid_record"`, optional `issues[]` | `error.code: "INVALID_RECORD"`, optional `error.issues[]` |

Use the status and reason codes for control flow. Every field diagnostic has a `severity` of `warning` or `error`. Group by `object`, `id` and logical `field`. One command can affect several records and several issues can refer to the same field. Preserve `attribute`, `path` and `params` when provided. An issue may identify the submitted edits responsible for the failure in `causedBy`. Each entry addresses a visible input and its action. Unknown or private causes can be omitted. The array does not establish chronological order. A [calculation overflow](CALCULATIONS.md#result-limits-and-recovery) can identify both the result and an edited quantity.

#### Diagnostic events

For rejected record operations with field or workflow issues, the browser
returns `diagnostic` and v1 returns `error.diagnostic`. Each is a single
[event](../../mp-backend/internal/core/diagnostics/event.go) for the whole
operation. Its UUID `eventId` matches the server validation log's request ID
and `X-CRM-Event-ID` when field validation was logged. Retain that ID when
projecting the event into a report or retry history. A second delivery of the
same ID must not generate another notification. The ID grants no access.
Server reports check the current reader’s permissions. A recipient can
reread an already delivered [personal explanation](CLIENT_RUNTIME.md) without
another server request. The server assigns the event ID. Client identifiers
cannot override it. The validation logger reports an occurrence once with
the total and at most 16 reason addresses. A logging failure leaves the
response unchanged.

Keep the operation `action` and `code` separate from each entry in `reasons`.
Each reason includes a stable code, target and [portable message](LOCALIZATION.md#portable-messages).
Use the public code as the default lookup key, with the same safe parameters
as the issue. Preserve existing code-specific formatting and fallback when a
translation is missing. A record target uses the decoded JSON Pointer segments
(including zero-based indices), falling back to the field key. An empty path
addresses the record. A workflow target identifies a node and input.
Collection input paths use `[input, "0", column]` for a first-row cell.
In browser responses the optional `label` is a literal authorized caption.
API v1 omits internal captions from diagnostic reasons. Independent cells and
parameters are checked against the same initial frame. Any failure leaves
the frame unchanged. The first 100 workflow input reasons are returned with
the exact count omitted. Legacy clients can read the first `issue`.
Environment settings use the same event with scope `environment` and
a declared setting name. Rejected batches never reveal submitted values.
`attribute` preserves a separate storage key. `causedBy` links authorized
targets and actions. `row` is one-based. A producer omitting reasons sets
`truncated` and includes positive `additional` only when the exact omitted
count is known. Existing issue lists remain available. The
[client](../../mp-frontend/src/diagnostics.ts) retains those lists when
an event is absent or its envelope is malformed. If only a message is
invalid, keep the reason's code and target and discard its arguments.
Skip an unusable reason without losing its siblings or the event ID.
Include local omissions in the truncation count when the total is known.

#### Outstanding problems on a saved record

Suppose an order is already in `work` when the administrator introduces two new rules. A detail GET or a successful PATCH changing only its title can include the following fragment.

```json
{
  "warnings":[
    {
      "object":"ServiceOrder","id":"09aa57a3-82d0-468c-9091-95706e6c6d15",
      "field":"folder","code":"required","severity":"warning"
    },
    {
      "object":"ServiceOrder","id":"09aa57a3-82d0-468c-9091-95706e6c6d15",
      "field":"balance","code":"invalid_when","severity":"warning",
      "params":{"message":"Prepayment required"}
    }
  ]
}
```

Keep the returned version and replace the saved card's warnings after each detail response. Missing `warnings` clears earlier warnings for that card. Highlight them inline without blocking unrelated edits. A warning does not imply the last edit caused the problem. List and query projections skip editor checks. They cannot establish that a card has no warnings. Inaccessible inputs, incomplete field projections and filtered memberships can prevent a warning from being shown.

#### Correcting a rejected operation

Sending `{"version":4,"values":{"stage":"review"}}` to `PATCH /api/web/records/ServiceOrder/09aa57a3-82d0-468c-9091-95706e6c6d15` checks the same two conditions from either `queue` or `work`. An example browser response follows.

```json
{
  "error":"validation_failed",
  "action":"update",
  "message":"ServiceOrder 09aa57a3-82d0-468c-9091-95706e6c6d15: balance: invalid_when",
  "issues":[
    {
      "object":"ServiceOrder","id":"09aa57a3-82d0-468c-9091-95706e6c6d15",
      "field":"balance","code":"invalid_when","severity":"error",
      "params":{"message":"Prepayment required"},
      "causedBy":[{"object":"ServiceOrder","id":"09aa57a3-82d0-468c-9091-95706e6c6d15","field":"stage","action":"update"}]
    },
    {
      "object":"ServiceOrder","id":"09aa57a3-82d0-468c-9091-95706e6c6d15",
      "field":"folder","code":"required","severity":"error",
      "causedBy":[{"object":"ServiceOrder","id":"09aa57a3-82d0-468c-9091-95706e6c6d15","field":"stage","action":"update"}]
    }
  ]
}
```

1. Keep the saved version, saved stage and pending input separately. The rejected operation changed nothing. Canceling the edit leaves the order at its previous stage.
2. Use the same response for every editor. A board or table can open a correction dialog with all reasons and the available editors. An open card can mark each affected field and show a summary at the triggering control. Obtain labels, types and write permissions from the authorized schema and card. A failing condition may require a separate business action. Render `params.message` as plain text and localize `required` by code. Avoid inferring edit permission from the presence of an issue.
3. Submit the intended stage and corrections together. With an editable balance and a total of 100, a possible retry is `{"version":4,"values":{"stage":"review","folder":"Project","balance":80}}`. If a separate payment has already changed the order, refresh the version and issue the stage and folder change against the updated record. Use a fresh idempotency key for changed payloads. On HTTP 409 `record_version_conflict`, reload and reconcile pending edits.
4. Replace the errors for that attempt with the new result. After payment alone, another failed transition will identify only the missing folder. On success, use the returned values, version and warnings.

Independent affected rules are checked together on a valid proposed graph. A malformed field, a failed access check or a failure to construct the graph can prevent later checks. Access denials and unavailable or unauthorized records carry no field diagnostics. The example uses an ordinary editable enum. For a field controlled by a pipeline, submit the corrections through the [transition command](GO_PIPELINES.md#read-and-transition-a-card).

A known duplicate business value or occupied unique relation returns 400, associated with the submitted field when it can be safely disclosed. A stale record version and reuse of an idempotency key for different input return separate 409 codes. An authorized replacement through the inverse endpoint releases the old FK before the new member claims it, provided the final graph satisfies requiredness and cardinality.

### Paired relations and unique sets

The [metadata binding](GO_METADATA.md#default-titles-and-paired-relations) determines whether to render a single reference or a collection. In a one-to-one pairing both ends use flat IDs. For example, PATCH the vehicle with `{"version":4,"values":{"permitId":"16825381-3301-42b9-9b0c-e9c80f528eaf"}}`. On the Permit side the reciprocal attribute is `vehicleId`. Send an explicit null to clear a single reference. The same semantics apply to PUT on the relation resource under both API prefixes. Access checks cover the submitted endpoint, target visibility and the affected physical owner. A successful replacement updates versions for the affected records. Refresh the previous and current endpoints.

Trash hides an endpoint from active reads but retains the physical link for restoration. An omitted field preserves that link. An explicit single reference replacement or null takes precedence, including on the inverse side of a one-to-one relation. The old tombstone can acquire a new version when detached. A collection replacement, including `[]`, edits **active** members only. For example, a trashed order line retains its order when the order's active lines are cleared. Restoring the line can make it visible again. Submit only fields actually edited by the user.

A replacement can release the current member of the submitted endpoint. Claiming a member occupied by another row requires an explicit release in the same graph. A conflicting claim returns `relation_occupied` and contradictory graph assignments return `conflicting_relation`. The server rolls back the complete operation if any affected required relation would be empty. Deleting a record hides it from active relations and refreshes the surviving endpoints. If this would orphan a required relation the delete fails without exposing incident record identities. An inactive business owner releases its unique foreign key.

For [composite keys](GO_METADATA.md#composite-uniqueness-in-go), draft preview overlays submitted members onto stored values, including changes made through inverse endpoints. A preview cannot reserve a key. On save, the database constraint settles competing writes. A graph may exchange keys among existing records in one transaction. A duplicate returns HTTP 400 with `code: "unique"` on a submitted field. A duplicate introduced via an inverse assignment points to that submitted relation. The diagnostic omits the competing row's identity and any hidden values. Refresh and correct the indicated assignment before resubmitting.

### Finding duplicates

For a form, offer a link to the matching card on blur, on a `unique` or `relation_occupied` issue, or after a rejected restoration. Send `POST /records/{object}/duplicates` with `{"values":{"phone":"+12025550129","email":"a@example.test"}}`. Supply optional `excludeId` for the active card being edited. Send only current input attributes in the normal write format. Include unchanged members of a composite key and both attributes of a polymorphic link. Do not copy display names, audit fields or computed results into the request. This read does not require a saved draft. Omit `Idempotency-Key`.

```json
{
  "items": [
    {"id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":4,"fields":["phone"],"unique":true},
    {"id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":4,"fields":["email"],"unique":false}
  ]
}
```

Group the response by `id` and display the matching logical fields together. Fetch the current card through its ordinary detail endpoint. A match with `unique: true` covers one complete key. A group match also includes `groupId`, for example `"groupId":48231` with `"fields":["invoice","order","orderLine"]`. Resolve it by `id` in `indexes.groups` for the same object. Single-field matches omit `groupId`. A match with `unique: false` is a suggestion from one [configured duplicate field](GO_METADATA.md#independent-duplicate-fields). Check each selected field independently. Each field supplies up to 50 active suggestions in UUID order. The response covers at most 200 distinct cards. Exact unique matches take priority, then fields take turns filling the remaining places. A selected card retains all matching reasons, so `items` can have more than 200 entries. Group by card ID before counting. Ignore missing, null and blank inputs for suggestions. A shared mailbox or a common name can belong to several people.

For example, with `settings.indexes` set to `{"fields":[{"field":"name","dedup":true},{"field":"email","dedup":true}]}`, send `{"values":{"name":"Anna Smith","email":"anna@new.example"}}`. A record named `ANNA SMITH` with a different email produces `fields: ["name"]` and `unique: false`. Offer comparison or merge even if the user can save the new record. If two fields match, show both reasons on the same card. The UI can send just the changed field for a single suggestion or several together. Cancel or ignore responses for values that have since changed.

The [matcher](../../mp-backend/internal/postgres/records_duplicates.go) applies the write codecs, including trimming contacts and lowercasing email domains. Advisory comparisons on short and long text ignore case and outer spaces. Other values compare by their stored types, including both components of money and the target UUID of a relation. A lookup-only entry produces no suggestions. A visible complete unique key can still return a collision with `dedup: false`. Integration upserts use only exact unique keys. An exact individual key match takes precedence over an identical suggestion. Case folding never weakens a database key. The matcher does not infer a country code, guess spelling variants or match partial groups.

Only active readable rows with filterable and readable attributes can match. The server checks referenced identities as well. Controls hidden by metadata, inaccessible candidates, incomplete inputs, another draft node or a concurrent change can leave `items` empty even after a validation error. Keep the validation message and omit navigation in that case. Search neither reserves keys nor overrides write validation.

### Merging two cards

Use `POST /records/{object}/merge` under either API prefix without `Idempotency-Key`. A duplicate suggestion never commits a merge. Require an explicit decision after comparing both records. **Confirmation permanently removes the duplicate.** There is no undo through the trash.

#### Preview and compare

Send the two IDs and their current versions with `confirm: false`. Omit `values` for the first preview. The server orders the pair by creation time, then by ascending UUID for equal timestamps. The older original stays on the left as `target`. The more recent duplicate goes on the right as `source`. Use the returned order for edits and confirmation, even when the first request named the cards in reverse.

```json
{
  "target":{"id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":4},
  "source":{"id":"12bb8d53-a51d-46b7-95b3-575b3d2c4ffd","version":2},
  "confirm":false
}
```

The [merge transaction](../../mp-backend/internal/postgres/records_merge.go) checks the proposed save and rolls back. Preview reserves nothing. For example, the older card already has a name and a zero balance but has no email address. A successful response may look like this.

```json
{
  "target":{"id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":4,"values":{"name":"Ana","balance":0,"email":null}},
  "source":{"id":"12bb8d53-a51d-46b7-95b3-575b3d2c4ffd","version":2,"values":{"name":"Ana López","balance":25,"email":"ana@example.test"}},
  "suggestedValues":{"email":"ana@example.test"},
  "targetWasTrashed":false,
  "sourceWasTrashed":false,
  "linked":3,
  "applied":false
}
```

Use the record schema and the two authorized projections to render the comparison. Omission can indicate a restricted field. Never substitute an empty value for an omitted attribute. Skip rows empty on both sides. A blank string, null or an empty list is empty. Zero and false are filled. Preserve a populated target by default. `suggestedValues` supplies only the writable changes proposed to fill blanks from the source. The default proposal skips a link when the original has a hidden or trashed member or the source projection is incomplete. Pick a compound value as a unit. Omit calculated results, system fields, inverse links and display labels. For a collection supply the complete desired list with the ordinary [write representation](FIELD_VALUES_GO.md).

#### Choose and confirm

Start the local patch with a copy of `suggestedValues`. Delete an entry to retain the left field or replace it with a chosen right value. Send the **complete chosen patch** in `values`. An explicit `{}` keeps the target fields intact. Omitting `values` asks the server to use its current proposal. Preview the edited patch again with `confirm: false`. The returned projections still show both original cards. The suggestions remain the default proposal, independent of the patch. Display the chosen changes and `linked`, the number of distinct owners whose links will move, including owners in the trash.

Explain the irreversible removal and any restoration indicated by `targetWasTrashed`. On confirmation send the same ordered pair, versions and chosen patch with `confirm: true`.

```json
{
  "target":{"id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":4},
  "source":{"id":"12bb8d53-a51d-46b7-95b3-575b3d2c4ffd","version":2},
  "values":{"name":"Ana López","email":"ana@example.test"},
  "confirm":true
}
```

HTTP 200 returns `applied: true`, the saved `target`, the former `source` projection and the pre-merge status flags. Reload affected lists and related cards. After a lost response check the two identities before retrying. On version conflict reload and compare again. A reversed confirmation fails with HTTP 409. Addressable rule violations return HTTP 400 with [field diagnostics](#errors-and-warnings), including the affected owner and `merge` in `causedBy`. If a default proposal fails validation, retain the input cards, adjust the problematic choice, and preview an explicit patch. Inaccessible links can produce an opaque conflict. Every failure rolls back the complete operation.

#### Ownership and integrity

Both cards must be readable under one object. The caller needs target update, source delete and ordinary write and relation grants for transferred endpoints. User, Role and Group cannot be merged. At most one card can already be in the trash. It requires delete permission for restoration. An older trashed target is restored as part of the merge. A trashed source is permanently removed. Restore a cascade group separately before merging a member.

The [link planner](../../mp-backend/internal/postgres/merge_links.go) redirects incoming references and collapses duplicate memberships. Trashed owners require delete permission and stay in the trash with their original expiry. Direct references from either card to the duplicate, occupied one-to-one links, over 127 redirected owners or an oversized graph require separate correction. The operation never truncates the graph.

The write plan releases duplicate keys in the transaction and applies selected values and active transfers in one graph save. A transferred order therefore sees the customer's chosen final status. Removing the duplicate bypasses deletion cascades so redirected children survive. The [merge journal](../../mp-backend/internal/postgres/records_merge_schema.go) retains the object, both IDs and incoming versions, actor, time and redirected owner count, without copying deleted business data.

### Integration intake

Choose the command according to what the sender knows.

* For a website form, mailbox or messenger, store each submission first as its own business record. For example, configure an Inquiry object with non-unique submitted contact fields and a unique pair of channel and external message ID. Use `POST /api/v1/records/Inquiry` and a stable `Idempotency-Key` per event. Two different messages from the same phone are two inquiries. Preserve the submitted message and contact details even if they are unsuitable for a customer field. Use text fields for raw input that can fail a phone or email codec. Use the [lookup](#finding-duplicates) on Customer with the validated values and set the inquiry's customer link after identification. Keep API credentials in the trusted connector. These example objects and the linking workflow are instance configuration.
* For an integration authorized to synchronize a business card, send `POST /api/v1/records/Customer/upsert` with `{"values":{"phone":"+12025550129","name":"Alex"}}`. Include `records:read` and `records:write`, and a stable `Idempotency-Key` for retries. Omit unknown values. Supply at least one complete non-null unique key. A shared contact alone cannot select a destination. Standard POST remains create-only.

The [upsert](../../mp-backend/internal/postgres/records_upsert.go) checks the active records inside the write transaction. No match leads to creation with ordinary defaults. A single ID leads to a versioned patch of the submitted values, even when several keys match that ID. The server ignores advisory matches when deciding where to write. A matching name alone cannot update a person. Normal permissions and validation apply to the selected operation. Both return HTTP 200 with the saved record. A missing key, invalid shape, failed validation or insufficient access is an error. Retain the original event until acknowledged.

The server queues an authorized submission for review if keys identify different cards, a competing key is unavailable or a nonempty phone or email differs from a nonempty value on the selected card. This includes replacing a known email with an unclaimed email from a web form. A previously empty contact can be filled. An explicit null still requests clearing the field. Omit unknown contacts. A queued conflict retains the original submitted tag names for review. It changes no cards and adds no tags to the shared catalog. HTTP 202 returns only `{"conflictId":"c9724653-b78b-4b89-b272-1110913c3a36"}`. This acknowledges durable intake. Do not treat it as a customer ID, retry as a new submission or wait for an automatic merge. The [replay rules](#retrying-a-mutation) apply to the receipt too.

### Reviewing integration conflicts

Use a separate administrator view. Incoming values can describe multiple people, so access to one card cannot grant access to this [queue](../../mp-backend/internal/postgres/record_conflicts.go). Only a human administrator can list and resolve entries. Both routes use the browser session.

* `GET /api/web/records/Customer/conflicts?state=open&limit=50&offset=0` returns `{items,limit,offset}`, newest first. The defaults are shown. Limit is 1–200. Each item has `id`, `createdAt`, `actorId` (the submitting API account), `reason` and the submitted `values` subject to current field visibility. Show an explanation for `multiple_matches` (different cards), `contact_mismatch` (a filled contact would change) or `key_occupied` (a collision during the write). Use `state=resolved` for history, which also includes `resolvedAt` and `targetId`.
* Use the submitted key attributes to search for current candidates. Keep the original data visible alongside the cards. The administrator can select a target, create a separate card or complete a merge first. Reload the destination before confirming.
* `POST /api/web/records/Customer/conflicts/{id}/resolve` takes `{"target":{"id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":4},"values":{"name":"Alex"}}`. Supply only the reviewed patch. Explicit `"values":{}` records the decision to keep the target unchanged. HTTP 200 returns the destination record. This request does not accept `Idempotency-Key`. A stale target or an already resolved conflict returns 409. Refresh the view after a lost response.

The decision and the patch are atomic. Validation errors leave the conflict open. The original submitted values, submitting account, resolution time, reviewer and target are retained separately from the trash. Include the queue in database backups and apply the same access restrictions as for the records. There is no automatic expiration of conflict history.

## Go read projection

The [Go projector](../../mp-backend/internal/core/records/projection.go) converts loaded record values to their JSON response shape. A reader must authorize the object, each field and any linked display values before calling it. The projector does not read storage or grant access. Both Go record transports use this projection.

Construct a projector once for a compiled metadata revision. Supply values by logical field key, as an ordered list of items for each field. Supply the visible roles declared for the field type. For a current link whose identity is unavailable, the reader may supply just the authorized name. Keeping roles together preserves the association between the ID, display name and object type of a reference.

| Loaded field | Result |
| --- | --- |
| A singular currency field named `amount` | `amountValue` and `amountCurrency` appear as separate properties. |
| A singular polymorphic reference named `owner` | `ownerId`, `ownerName` and `ownerParentType` come from the same item. |
| A multiple polymorphic reference named `related` | `related` holds an array of objects with `canOpen` and the permitted `id`, `name` and `parentType` roles. |
| A collection with one URL per item | The logical field holds an array of URL strings in the supplied order. |
| A custom collection with several roles | Each array element is an object keyed by role. |

An omitted field stays absent. An included singular field with no items yields null for each generated property, and an included empty collection yields `[]`. The projector checks system visibility for the object, field and each generated attribute in addition to the caller’s authorization. An invisible field or a field with no visible attributes cannot be requested. Supplying a hidden role also fails. An empty compound collection or one with a single visible role keeps the same array-of-objects shape. Visibility for this read path is independent of navigation, filtering and calculation permissions. An authorized reference can still point to a non-navigable object permitted by the relation. The projector also checks wire value types and validates any supplied polymorphic target against the relation’s allowed objects. Requesting a credential-only field fails the whole operation, including when a caller supplied its value. No partial result is returned on an error. Field-specific readers remain responsible for validating the meaning of each value before projection.

### Relation labels and navigation

Both Go APIs use this shape on current record reads, including query pages, command responses and `GET /records/{object}/{id}/relations/{field}`. For a query, request the logical field in `fields`, for example `["customer","contacts"]`. Determine the shape from the [record schema](QUERY_API_GO.md#record-schema-for-editors). A query for both fields can return this row.

```json
{
  "id": "843c85fd-e4f7-49ca-a033-8da8ed9c65e7",
  "version": 4,
  "values": {
    "customerName": "Acme",
    "contacts": [
      {"id": "1ab9f7fe-b1a3-4f98-8577-595e578efe31", "name": "Alex", "canOpen": true},
      {
        "name": "Sam",
        "canOpen": false,
        "avatar": {"id": "8b50d743-79d9-4bf1-9498-4ba66ceddee3", "width": 128, "height": 96}
      }
    ]
  },
  "relationAccess": {"customer": {"canOpen": false}}
}
```

* For a single link, look up `relationAccess[field].canOpen` by logical field key. Keep reading flat attributes from `values`. An openable customer has `customerId` and, for a polymorphic link, `customerParentType`. Keeping access hints outside `values` avoids collisions with custom fields.
* For a collection, read `canOpen` on **each** item. In this example only Alex has a link. Show the other names as plain text, including in a table. Load additional columns only for openable items. The client can use a compact list for mixed collections.
* Look for `avatar` or `cover` beside `canOpen` in `relationAccess[field]` for a single link and in each `values[field]` item for a collection. Sam's `avatar.id` identifies the thumbnail. Keep the name and avatar unlinked when `canOpen` is false. Use the [source relation to fetch the thumbnail](GO_IMAGES.md#record-images-in-collections).
* To refresh just the contacts with their available covers, send `GET /records/Order/{id}/relations/contacts?includeCover=true`. The response includes only the selected relation's values and hints alongside the source ID and version. It omits the source row's images.
* A true flag requires read access to that target row and the complete reference identity on the source. When the target row is unreadable, a permitted name can still be displayed without an ID or type. A hidden name does not prevent navigation if the complete identity is available. The [label permission](ACL.md#field-and-attribute-access) grants no search, filter, candidate or edit rights on the target.
* Empty single links have null visible attributes and no navigation hint. Empty collections are `[]`. A withheld or unrequested field carries no hint. Only enable navigation for explicit `true`. When replaying a response saved before navigation hints existed, reload the current row. Refresh after permission or ownership changes. The server checks every operation again.
* Leave unedited relations out of writes. Send only IDs and required type attributes for an edit. Never copy labels, image descriptors, `relationAccess` or `canOpen` into a relation command. A collection with inaccessible members cannot be reconstructed from its visible IDs. Use [one member edit or a browser delta](#atomic-membership-edits) to preserve everyone outside the edit. A replacement that would remove an inaccessible member fails atomically.

## Atomic membership edits

Deleting one member returns 204 by default. To update the displayed relation without a follow-up GET, send `Prefer: return=representation` on that DELETE. Both APIs then return 200 with `Preference-Applied: return=representation` and the same [relation projection](#relation-labels-and-navigation) as PUT. Use the returned source version for the next edit, including when the member was already absent. Merge the returned relation into the local card and keep its other fields. Clearing the entire relation or deleting the record still returns 204.

The browser can edit a partially loaded multi-relation without replacing the collection. Under `/api/web/records/{object}/{id}/relations/{field}`, send the same JSON to `POST /validate` for a [check](FIELD_VALUES_GO.md#browser-editor) and `POST /delta` to commit.

```json
{
  "version": 7,
  "remove": [{"object":"Contact","id":"154679d5-a333-47bd-861b-695f10af89fe"}],
  "add": [{"object":"Contact","id":"6df9e7e9-9713-498c-84d0-45e6403e1452"}]
}
```

Send at least one change and at most 2,048 distinct targets across the two arrays. A UUID may occur only once. The server checks the original version, the selected endpoints and the final membership in one transaction. Other participants, including participants missing from the current page, remain linked. A rejection applies no part of the change.

An active human administrator can also use `/validate` and `/delta` on a saved User's inverse `roles` or `groups` field with the observed User version. Each request can change up to 200 direct links. The [membership planner](../../mp-backend/internal/postgres/user_membership.go) applies the changes in one graph to the selected records' `Role.users` or `Group.users` collections. The graph checks each owner and preserves all other memberships. Generic User updates remain prohibited. See [effective permissions](ACL.md#subjects-and-grants) for group inheritance.

The [task relationships](GO_TASKS.md#task-relationships) include a narrow exception for a saved task's read-only inverse `successors`. A browser session may use `POST /relations/successors/validate` and `POST /relations/successors/delta` under that task's record URL. Submit the displayed task's version and the affected task IDs. The [membership planner](../../mp-backend/internal/postgres/editor_validate.go) checks the source's readable relation and update and relate grants. It applies the corresponding changes to each selected task's writable `predecessors`, checking that task's access, including update and relate, in the same transaction. The final save also enforces scheduling rules and cycle checks. Replacing the inverse collection, editing it in a draft or writing it through a single-member or integration command remains prohibited.

`POST /delta` returns the authorized source row with its new version. A single-member PUT or DELETE with a representation returns a narrower relation projection. Keep the [live page](LIVE_UPDATES.md#switching-windows-and-applying-changes) as the baseline for WebSocket changes. An HTTP acknowledgement can cover a different set of fields or arrive after a more recent edit. Supply an `Idempotency-Key` on `/delta` to retry the same submission after a lost response. Validation accepts no replay key.
