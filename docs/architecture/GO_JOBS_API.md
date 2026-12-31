# Go jobs web API

These routes live under `/api/web` on the Go daemon. The browser sends its CRM session cookie. Mutating requests also require a trusted Origin or Referer and the session’s `X-CSRF-Token`. The web router rejects bearer credentials. The versioned integration API does not publish these routes. The examples below assume the installation has published an `Invoice` object with a writable `name` field.

For a batch update, archive, deletion, restoration or purge use the [record batch routes](RECORDS.md#selecting-and-changing-multiple-records) on either API. Keep the returned `jobId`. The owner list for imports and exports excludes these changes.

The [jobs screen](../../mp-frontend/src/workspace/Jobs.tsx) at `/crm/jobs` separates global runs, personal imports and exports, queues and recurring schedules. With `jobs.create`, choose **Update one record** and search for a record or enter its ID. The [editor](../../mp-frontend/src/workspace/JobEditor.tsx) loads the record and its schema before queuing a versioned update. The optional time uses the operator's display zone and is sent as an instant. File uploads stay in the record editor. Editing a schedule keeps its export settings. Choose replacement to supply a new selection.

## Operating the queues

The [`admin/jobs` policy](ACL.md#file-and-administration-permissions) maps View and Edit to three commands. Under `/admin/jobs`, GET requests require `read` and changes to queues, groups and schedules require `update`. The `create` grant applies to [record updates with `runAt`](RECORDS.md#selecting-and-changing-multiple-records). Editing Background jobs supplies all three grants. The server checks the current permission in the transaction that performs each operation. Human administrators have all three permissions.

The browser shows **Background jobs** in Settings with the [delegated read grant](PREFERENCES.md#delegated-workspace-actions). Readers can review queues, runs and schedules. Changing queue settings or editing a listed schedule also requires `update`. Personal imports, exports and cancellation of an owned run use their own permissions.

In **Queues**, choose **Add queue**, select an existing group and confirm the increase in parallel jobs. Each additional queue can run one more job, subject to shared server capacity. The queue inherits the group's dispatch settings and cannot be removed through this API. If the response is lost, refresh the queue count before retrying. Each successful request adds another queue.

Use **Edit group** to control when waiting jobs may start across all queues in that group. Use **Schedules** to [create recurring jobs](#scheduling-a-consumer).

| Method and path relative to `/api/web` | Request | Success |
| --- | --- | --- |
| `GET /admin/jobs/groups` | No body | `200` with an array of groups |
| `PUT /admin/jobs/groups/{group}` | Full settings object with required `cron` and `enabled`, optional `timezone` | `204` |
| `GET /admin/jobs/queues` | No body | `200` with an array of queues |
| `POST /admin/jobs/groups/{group}/queues` | No body | `201` with the new queue |
| `GET /admin/jobs/statistics` | No body | `200` with one statistics object per group |
| `GET /admin/jobs/runs` | Optional `group`, `state`, `limit` and `offset` query parameters | `200` with an array of run summaries, newest first |

A **group** has `id`, `enabled`, `cron`, `timezone`, `nextRun` and `queues` (the number of queues). Group IDs in this installation include `workflows`, `webhooks`, `mail`, `bulk` and `storage`. A group’s existence does not imply a consumer has been registered. A **queue** has `id`, `group` and, while occupied, `jobId`. New queues supply additional capacity for the same group. The dispatcher selects an available queue automatically. The client cannot pin an import, export or scheduled run to a queue.

Group settings apply to all its queues. An empty `cron` enables immediate dispatch while the group is enabled. A nonempty expression gates dispatch by the group’s schedule. `enabled: false` suspends new dispatches. For example, `{"enabled":true,"cron":"0 2 * * *","timezone":"Europe/Moscow"}` configures the whole group to release work at 02:00 Moscow time. Cron expressions use five fields (minute, hour, day of month, month, day of week). `timezone` is an IANA zone, and omission defaults to UTC. The response represents an absent next release with `nextRun: null`.

Each **statistics** object reports `group`, `queued`, `running`, `succeeded`, `failed`, `canceled`, `oldestAgeSeconds` and, when there is pending work, `oldestQueuedAt`. Queued counts include retries and work awaiting recovery after a lease expires. Running counts include live leases. The age and timestamp describe the oldest pending job in the group.

A **run summary** contains `id`, `group`, `kind`, `state`, `attempts`, `processed`, `createdAt` and optional `queueId`. Jobs created by a recurring schedule also have `scheduleId`, which remains part of the run after the schedule is deleted. When a previous attempt failed, `lastError` and `lastFailureAt` report the failure class and timestamp. The supported classes are `handler_failed`, `permanent_failure`, `retry_exhausted`, `repair_pending` and `lease_expired`. Exception text and provider output stay private. `processed` counts completed items reported by the handler. `attempts` applies to the current step. `state` is one of `queued`, `running`, `succeeded`, `failed` or `canceled`. The list accepts any one of these states. Its default page size is 50, its supported range is 1–100, and `offset` defaults to 0 and supports values through 1,000,000. Run summaries exclude input data, intermediate progress data, lease tokens and result contents, even for an administrator.

Administrative run summaries can include `runAt`, the initial requested eligibility time. The actual start depends on dispatch settings and queue availability. A retry leaves this time unchanged. The optional `canCancel: true` identifies an active job that the current account can [cancel](#cancel-my-run) from the browser. The repository applies the same owner, credential and consumer restrictions to the list and the locking cancellation command. Refresh after a conflict because a worker may have finished the job. The summary contains the current attempt count and the last public failure class. There is no per-attempt log or command to retry arbitrary handlers.

## Scheduling a consumer

A per-task schedule submits a new job at matching times. The group’s dispatch settings then govern when that job can run. Both settings persist in PostgreSQL.

| Method and path | Request | Success |
| --- | --- | --- |
| `GET /admin/jobs/schedules` | No body | `200` with an array of schedule summaries |
| `POST /admin/jobs/schedules` | Schedule definition | `201` with the created summary |
| `PUT /admin/jobs/schedules/{id}` | Complete replacement definition | `200` with the updated summary |
| `PATCH /admin/jobs/schedules/{id}` | Owner's export timing with required `cron`, `enabled` and optional `timezone` | `200` with the updated summary |
| `DELETE /admin/jobs/schedules/{id}` | No body | `204` |

The definition requires `group`, `kind`, `cron`, `enabled` and `payload`. `timezone` is optional and defaults to UTC. A schedule needs a nonempty cron expression. Unknown, duplicated and incorrectly cased properties are rejected. Use `enabled: false` to retain the schedule without new occurrences. The maximum request body is 1 MiB. A summary contains `id`, `group`, `kind`, `subjectId`, `cron`, `timezone`, `enabled` and nullable `nextRun`. It omits `payload`.

A user-created schedule requires an explicitly registered scheduling validator. The `bulk` group accepts `record_export`, with the same input and current record read permission as a manual export. The session determines the owner, and each scheduled job executes under that account. A settings administrator can view schedule summaries. An update to another account’s schedule returns `404`. An administrator with `admin/jobs:update` can delete any user-created schedule, including one whose owner can no longer sign in. System schedules cannot be edited or deleted through the web API. The manual import, internal storage repair and trash retention handlers cannot be scheduled through this endpoint.

For timing changes send a PATCH of up to 16 KiB. Leaving the time zone out retains the saved zone. The server loads the owner's private export definition under the settings update grant. It releases that connection before invoking the record permission validator, then rechecks ownership, the grant and the definition under a row lock before saving. A conflicting replacement during validation returns `409`. The selection, object and batch size stay on the server. No existing occurrence is rescheduled.

The protected [trash retention schedule](GO_JOBS.md#trash-retention) appears as `kind: "trash_retention"` with an empty `subjectId`. Show it as read-only. Inspect its executions in `GET /api/web/admin/jobs/runs?group=bulk` by matching `scheduleId`. To [empty the trash manually](RECORDS.md#trash-and-restoration), use the record API with an explicit confirmation.

For example, the following definition requests a weekday export of the records the owner can read in `Invoice`.

```json
{"group":"bulk","kind":"record_export","cron":"15 3 * * 1-5","timezone":"UTC","enabled":true,"payload":{"object":"Invoice","batchSize":50}}
```

## Bulk imports and exports

A human session can list its own imports and exports and inspect their progress without an `admin/jobs` grant. Submission and execution require record permissions. Downloading a populated result page checks current access to the records and fields on that page. Access to queue settings or global history gives no access to another user’s result.

| Method and path | Request | Success |
| --- | --- | --- |
| `POST /jobs/imports` | Import JSON object, or streamed NDJSON with `object` and optional `batchSize` query parameters | `202` with the run summary and a `Location` pointing to `/api/web/jobs/{id}` |
| `POST /jobs/exports` | Export JSON object | `202` with the run summary and `Location` |
| `POST /jobs/imports/preview` | [CSV or XLSX with options](#inspect-and-validate) | `200` with the preview |
| `POST /jobs/imports/apply` | Same file, options with digest and required idempotency key | `202` with the run summary and `Location` |
| `POST /jobs/exports/file` | [Worksheet export request](#export-a-selection) | `202` with the run summary and `Location` |
| `GET /jobs/{id}/file` | No body | `200` with the completed worksheet |
| `GET /jobs` | Optional `scheduleId`, `limit` and `offset` | `200` with the signed-in user’s import and export summaries, newest first |
| `GET /jobs/{id}` | No body | `200` with the owner’s import or export summary |
| `GET /jobs/{id}/result` | Optional `after`, a nonnegative page number, default 0 | `200` with one result page, available after successful completion |

To find the output of a recurring export, keep the `id` returned when creating its schedule and call `GET /api/web/jobs?scheduleId={id}`. Use each run’s `id` for the status and result routes. The optional filter takes a canonical lowercase UUID. It returns an empty array when the owner has no matching runs, including for another user's schedule. Deleting a schedule stops future submissions and leaves its existing runs discoverable. Runs created before the daemon began recording schedule IDs remain in the owner's unfiltered history. Their originating schedule cannot be reconstructed. Owner lists have the same `limit` and `offset` bounds as the administrative run list. Clients cannot supply a different owner. A successful manual submission also exposes its polling `Location` to the trusted browser origin.

Both JSON requests accept `batchSize` (1–200, default 50) and are limited to 1 MiB. The server counts only root records in `rows` and root IDs in `ids`. Linked records do not consume additional slots. The normal relation and graph limits still apply. More than 200 roots in either array returns `400` before queuing, even with a smaller batch size.

A **JSON import** requires `object` and an array of 1–200 `rows`. Each row contains exactly one `values` object for ordinary record creation. For example, `{"object":"Invoice","rows":[{"values":{"name":"July invoice"}}]}` creates one record. Imports commit in batches. A failure in a later batch can leave earlier batches committed. Use the run’s `processed` count to see durable progress. A role import may report all rows processed while it is still publishing their ACL. An import does not generate downloadable record pages. If a run fails after committing some rows, correct the error and submit only the remaining rows after `processed` with a fresh key. Submitting the entire input as a new run can duplicate committed records.

When a failed import identifies a source row, the owner's list, status and repeated submission responses include `rowFailure` with its one-based `row` number across the entire JSON array or NDJSON stream. Where available, `issues` contains bounded record-validation details with the object, field, stable code and public constraint parameters. The owner retains the position after the input is discarded. Each read rechecks current read and create grants for the reported fields, including legacy reports. A rolled-back row cannot prove membership of an owner or group scope. Missing grants, metadata or authorization service leave only the position for affected fields. At most 16 issues and 8 KiB are retained. The optional `additional` count covers storage truncation. Global history excludes source positions and field issues.

Failed job summaries include a `diagnostic` with the job ID as `eventId`, a public failure code and authorized reasons. A truncated report sets `truncated` and includes the known `additional` count. The worker logs the ID and attempt after acknowledging failure. Browser workflow history and outgoing delivery attempts derive stable event IDs from the run and history sequence or the job and retry count. Server logs use the same derivation. Reading retained history never creates another event or sends another notification.

A **JSON export** requires `object`. An optional `ids` array selects 1–200 distinct canonical UUIDs. Omitting it starts a background export of all readable records in ID order, even when the total exceeds 200. The server selects the handler, group and effective user. An import requires both record create and read permissions. An export requires read permission. The consumer rechecks current access on every batch and uses the ordinary row and field rules. A multi-batch export does not guarantee a transaction-wide snapshot. For example, `{"object":"Invoice","batchSize":25}` exports the records this user can read. A supplied `ids` array preserves selection order. An inaccessible or missing selected record fails the run.

For larger imports, use `POST /api/web/jobs/imports?object=Invoice&batchSize=50` with `Content-Type: application/x-ndjson`. Each line contains one JSON object with a `values` property. The stream contains no array or header line.

```jsonl
{"values":{"name":"July invoice"}}
{"values":{"name":"August invoice"}}
```

The `object` query parameter is required, and `batchSize` is optional (1–200, default 50). The consumer checks the initiating account’s record access before reading any rows. Both the stream and its normalized temporary representation are limited to 100 MiB. Each input line and each stored page must fit within 1 MiB. The batch size limits each page. The file may contain more than 200 rows. The daemon accepts up to two concurrent streams. Waiting for an upload slot, reading the body and staging the input share a two-minute submission deadline. The server stages the stream privately and publishes the job and its input pages in one transaction. Invalid or interrupted input publishes no runnable job. Once accepted, the worker commits records batch by batch, as with JSON imports. The ordinary `202` summary, owner checks and optional idempotency key apply to both import representations.

The JSON and NDJSON submission routes and the file export route accept an optional `Idempotency-Key` header of 1–128 printable ASCII characters. Worksheet apply requires this header. The other jobs routes reject it. A matching submission by the same user for the same operation returns `202` with the original `Location`, job ID and current owner summary. This also applies after success or failure, including when a previous response was lost. Check `state` and `processed` in the response. A retry requires the current record permissions. JSON whitespace and object member order do not affect the comparison. Number literals retain their spelling. Retry with the original representation and parameters. Switching between JSON and NDJSON does not reproduce the same input. A changed payload, operation parameters or representation with the same key returns `409`. Use a new key to request a new run. Omitting the header creates independent jobs. Keys remain associated with the run for its [history lifetime](GO_JOBS.md#bulk-records).

For an export, read `GET /jobs/{id}/result` and pass the returned `number` as `after` on the next request. Each populated response is `{"number":1,"rows":[...]}`. The worker fits at most the requested batch size and 1 MiB of serialized rows on a page. An individual record that cannot fit fails the run. Rows contain `id`, `version`, `values` and optional `warnings` about stored values. The worker and the download route use the same [export projection](../../mp-backend/internal/postgres/records_read.go) and exclude editor-only `ruleStates` and dynamic requiredness checks from both the page and its content digest. Use the record detail route for current editor hints. When no page remains, including after a successful import, the response is `{"number":null,"rows":[]}`. Each populated page is rebuilt under the current owner’s permissions. If a record’s version or visible contents have changed since processing, an affected page cannot be retrieved and the client should start a fresh export. Private execution manifests are never sent to the browser.

## CSV and XLSX exchange

Use the worksheet routes for interactive file exchange. The browser sends the original file and a mapping. The server parses the data and runs record creation or export under the signed-in user. No route accepts a supplied account, role or queue. These routes are manual only.

### Inspect and validate

Send `POST /jobs/imports/preview` with `multipart/form-data`. The first part must be a text field named `options` containing a JSON object up to 1 MiB. The second and last part must be `file` containing the source bytes. The browser can use `FormData.append("options", JSON.stringify(options))` followed by `FormData.append("file", file)`. Allow the browser to supply the multipart boundary.

Start with `{"object":"Invoice","format":"csv"}`. The response includes `headers`, up to five `sample` rows, `rows` (excluding the header), and `columns` with zero-based `column` and `suggestedType`. Suggestions use this sample and never create fields automatically. Show the user the published record schema and offer fields with `create` permission. Repeat the preview with an explicit `mapping`. Each source position and each target field can appear at most once. Unmapped columns are ignored.

```json
{
  "object": "Invoice",
  "format": "csv",
  "timeZone": "Europe/Moscow",
  "batchSize": 50,
  "mapping": [
    {"column": 0, "field": "name"},
    {"column": 1, "field": "customer", "target": "Customer"},
    {"column": 2, "field": "paidAt", "newField": {"type": "datetime", "label": "Paid at"}}
  ]
}
```

An explicit `newField` requires `admin/metadata:update` and uses the ordinary publication checks. It adds a scalar or string-array field to an existing object. The supported types are listed in the web OpenAPI `SheetPreviewOptions` schema. The preview compiles the change without publishing it. `skipAutomations: true` requires administrative bypass and suppresses record workflows. Ordinary permissions, field validation and database constraints still apply. The default runs workflows as for ordinary record creation.

* Use `format: "xlsx"` for the first sheet or `"csv"` for delimited text. Use nonempty headers, up to 512 columns and up to 100,000 data rows. Short rows are padded with empty cells. CSV accepts UTF-8 with optional BOM. The default delimiter is a semicolon. Comma and tab are available through `delimiter`. Encoding and delimiter only apply to CSV.
* Set `legacy: true` for a worksheet in the legacy exchange format. The legacy CSV adapter tries UTF-8 first, then Windows-1251. Select `encoding: "windows-1251"` explicitly if necessary. The source might contain formula protection apostrophes. The server can remove them from negative numbers and leading phone plus signs. It preserves ambiguous text apostrophes. XLSX uses original cell values, including Excel serial dates. An Excel error cell or formula without a cached result rejects the input. The legacy adapter wraps old rich text documents in the current versioned format. The legacy formats are input only.
* Empty cells leave a field unspecified. Use exact decimal notation without grouping characters. Booleans accept `true`, `false`, `1`, `0`, `да` or `нет`. Lists accept JSON arrays. A single cell can hold a JSON object keyed by the roles of a compound field. A bare monetary amount requires a fixed currency on the destination field.
* Use ISO dates or `DD.MM.YYYY`. Timestamps can carry an explicit offset. Offset-free timestamps use the supplied IANA `timeZone` or UTC. Local times in daylight-saving gaps and overlaps need an explicit offset.
* Map a relation by exact readable title, canonical UUID or user login. Multi-relations accept a JSON array of those strings. Specify `target` for a relation with multiple possible object types. A missing or ambiguous match rejects that row. The importer never creates missing linked records.

The mapped preview adds each mapped column’s `targetType` and the requested `newFields`. It reports `invalidRows`, `matches` with `matched`, `missing` and `ambiguous` occurrence counts and up to 20 public `errors`. Each error contains a logical `row` (header is 1), a stable `code`, and optional `field` and `params`. An invalid mapped preview also returns a `diagnostic` with the same event ID as the `X-CRM-Event-ID` response header and server log. After 20 reasons, `truncated` and `additional` describe the omitted reasons across all pages, independently of the number of invalid rows. The browser keeps a safe summary in session history and clears the displayed report when the mapping changes. Only a valid, mapped preview includes `digest`. No records are reserved during preview. Live constraints, linked records, permissions and workflows can still affect execution.

### Apply and track progress

For `POST /jobs/imports/apply` repeat both parts and add the returned `digest` to `options`. Send a stable `Idempotency-Key` header. The server repeats validation and checks the source bytes, normalized mapping, target revision, initiating user and resolved values. A stale digest requires a new preview. Each original file and its normalized input must fit in 100 MiB, each row and stored page in 1 MiB. Upload, parsing and staging share a two-minute deadline.

After validation, a single transaction publishes any requested new fields and queues the complete job. A rejected submission leaves the schema unchanged. A later cancellation or failed page leaves the published fields in place. The import creates records only and commits each page independently. Use `processed` to find the committed prefix. Keep the same key and payload for retries after a lost response. After a partial failure, preview only the remaining rows with the current schema and use a new key.

For a failed worksheet import, `rowFailure.row` counts data rows from 1. The worker also saves `rowFailure.sourceRow` including the header before discarding the input. The owner sees this logical sheet position in `diagnostic.reasons[].row`, the job details, the import dialog and the copied report. For example, the first data row is worksheet row 2. JSON and NDJSON have no header and use `row` throughout. Older reports lack `sourceRow`. Only the worksheet dialog knows the format of those submissions and can add the header there. General job history keeps the original data position for such reports.

### Export a selection

Send `POST /jobs/exports/file` as JSON. For example, the following request selects published fields from matching readable invoices.

```json
{
  "object": "Invoice",
  "format": "xlsx",
  "columns": [
    {"field": "name", "header": "Invoice"},
    {"field": "customer", "header": "Customer"}
  ],
  "query": {"search": "July"}
}
```

Select one of `ids` (1–200 distinct UUIDs in the requested order), `token` (a one-use active [record selection](RECORDS.md#selecting-and-changing-multiple-records)), or `query` (`filter`, `filterText` and `search` as on record selections). Omission selects all readable active records. Selection limits apply, including the 100,000-row cap and exclusion of `User`. Server-side selections use UUID order. `columns` lists 1–512 logical fields or `id` in output order with a nonempty `header` for each. Hidden row-specific values stay blank. Relations use authorized display labels only. Lists and compound values use JSON. The format is `csv` or `xlsx`. The optional `batchSize` and `Idempotency-Key` work as for other export submissions.

The server freezes membership and record versions in the submission transaction. The worker verifies them and produces the bounded result manifests. After `succeeded`, request `GET /jobs/{id}/file`. The server builds a private file under one current read snapshot, checking every manifest before it sends a byte. A changed record, projection or grant can invalidate the file. Start a new export in that case. The download has a `Content-Length` and an attachment filename. UTF-8 CSV uses a BOM, semicolons and a protective apostrophe on formula-like cells. XLSX uses text cells, preserving decimal precision. A cell over the Excel limit of 32,767 characters fails the download with `413`. Neither format executes formulas.

## Failure responses

The shared web response is a JSON object with an `error` code. A known route supports the standard browser preflight (`OPTIONS`, `204`). Query parameters may occur once and must be supported by that endpoint. Group updates accept at most 16 KiB of JSON. Success responses with `204` have no body.

| Status | Meaning |
| --- | --- |
| `400` | `invalid_job` for invalid input, query, unknown or nonschedulable consumer, bad cron/timezone, unsupported fields, or an `Idempotency-Key` on other routes |
| `401` | `unauthorized` when the browser session is missing, invalid or revoked, or an Authorization header is supplied |
| `403` | `jobs_forbidden` when the current jobs or record grant denies the action. The shared router may return `untrusted_origin`, `invalid_csrf` or `preflight_denied` |
| `404` | `job_not_found` for an unknown or inaccessible run, schedule or other addressed job resource, including an unavailable referenced record. Unknown paths or malformed UUID routes use `not_found` |
| `405` | `method_not_allowed`, with an `Allow` header |
| `408` | `request_timeout` when a streamed import or worksheet operation exceeds its deadline |
| `409` | `job_conflict` for conflicting submission keys, results requested before success, or changed export data |
| `413` | `request_too_large` or `export_too_large` |
| `415` | `unsupported_media_type` when the representation is unsupported. JSON bodies require `application/json`, and only the import route accepts `application/x-ndjson` |
| `503` | `jobs_unavailable` or `iam_unavailable` when a required service cannot complete the operation |

## Cancel my run

Send `DELETE /api/web/jobs/{id}` with the normal session, Origin and CSRF header and no body. A manual or scheduled import or export, browser record batch or background metadata publication can be canceled by its owner. The 200 response is a run summary with `state:"canceled"`. Repeating the request returns the same state. Foreign and system runs return 404. A run that already succeeded or failed returns 409. Refresh its actual state.

The page currently committing can finish first. Previously committed rows remain visible. Show `processed` and refresh affected records. The server discards staged input, unfinished exports and temporary schema changes. The schedule remains in effect for future occurrences. Reusing an import or export idempotency key returns the canceled run. To start over, confirm the remaining work and submit it with a new key.
