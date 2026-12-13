# Go jobs web API

These routes live under `/api/web` on the Go daemon. The browser sends its CRM session cookie. Mutating requests also require a trusted Origin or Referer and the session’s `X-CSRF-Token`. The web router rejects bearer credentials. The versioned integration API does not publish these routes. The examples below assume the installation has published an `Invoice` object with a writable `name` field.

For a batch update, archive, deletion, restoration or purge use the [record batch routes](RECORDS.md#selecting-and-changing-multiple-records) on either API. Keep the returned `jobId`. The owner list for imports and exports excludes these changes.

## Operating the queues

The published `admin/jobs` resource has `read` and `update` actions. GET requests require `read`. Creating, updating and deleting settings require `update`. The two grants are independent. The factory grants neither to the General role. A human with the administrative bypass or the corresponding delegated grant can use the settings endpoints. The server checks the current grant again inside the database transaction that performs the operation.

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

## Scheduling a consumer

A per-task schedule submits a new job at matching times. The group’s dispatch settings then govern when that job can run. Both settings persist in PostgreSQL.

| Method and path | Request | Success |
| --- | --- | --- |
| `GET /admin/jobs/schedules` | No body | `200` with an array of schedule summaries |
| `POST /admin/jobs/schedules` | Schedule definition | `201` with the created summary |
| `PUT /admin/jobs/schedules/{id}` | Complete replacement definition | `200` with the updated summary |
| `DELETE /admin/jobs/schedules/{id}` | No body | `204` |

The definition requires `group`, `kind`, `cron`, `enabled` and `payload`. `timezone` is optional and defaults to UTC. A schedule needs a nonempty cron expression. Unknown, duplicated and incorrectly cased properties are rejected. Use `enabled: false` to retain the schedule without new occurrences. The maximum request body is 1 MiB. A summary contains `id`, `group`, `kind`, `subjectId`, `cron`, `timezone`, `enabled` and nullable `nextRun`. It omits `payload`.

A user-created schedule requires an explicitly registered scheduling validator. The `bulk` group accepts `record_export`, with the same input and current record read permission as a manual export. The session determines the owner, and each scheduled job executes under that account. A settings administrator can view schedule summaries. An update to another account’s schedule returns `404`. An administrator with `admin/jobs:update` can delete any user-created schedule, including one whose owner can no longer sign in. System schedules cannot be edited or deleted through the web API. The manual import, internal storage repair and trash retention handlers cannot be scheduled through this endpoint.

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
| `GET /jobs` | Optional `scheduleId`, `limit` and `offset` | `200` with the signed-in user’s import and export summaries, newest first |
| `GET /jobs/{id}` | No body | `200` with the owner’s import or export summary |
| `GET /jobs/{id}/result` | Optional `after`, a nonnegative page number, default 0 | `200` with one result page, available after successful completion |

To find the output of a recurring export, keep the `id` returned when creating its schedule and call `GET /api/web/jobs?scheduleId={id}`. Use each run’s `id` for the status and result routes. The optional filter takes a canonical lowercase UUID. It returns an empty array when the owner has no matching runs, including for another user's schedule. Deleting a schedule stops future submissions and leaves its existing runs discoverable. Runs created before the daemon began recording schedule IDs remain in the owner's unfiltered history. Their originating schedule cannot be reconstructed. Owner lists have the same `limit` and `offset` bounds as the administrative run list. Clients cannot supply a different owner. A successful manual submission also exposes its polling `Location` to the trusted browser origin.

Both JSON requests accept `batchSize` (1–200, default 50) and are limited to 1 MiB. The server counts only root records in `rows` and root IDs in `ids`. Linked records do not consume additional slots. The normal relation and graph limits still apply. More than 200 roots in either array returns `400` before queuing, even with a smaller batch size.

A **JSON import** requires `object` and an array of 1–200 `rows`. Each row contains exactly one `values` object for ordinary record creation. For example, `{"object":"Invoice","rows":[{"values":{"name":"July invoice"}}]}` creates one record. Imports commit in batches. A failure in a later batch can leave earlier batches committed. Use the run’s `processed` count to see durable progress. A role import may report all rows processed while it is still publishing their ACL. An import does not generate downloadable record pages. If a run fails after committing some rows, correct the error and submit only the remaining rows after `processed` with a fresh key. Submitting the entire input as a new run can duplicate committed records.

When a failed import identifies a source row, the owner's list, status and repeated submission responses include `rowFailure` with its one-based `row` number across the entire JSON array or NDJSON stream. Where available, `issues` contains bounded record-validation details with the object, field, stable code and public constraint parameters. The diagnostic remains available after the input is discarded. Global run history and other users' responses omit it.

An **export** requires `object`. An optional `ids` array selects 1–200 distinct canonical UUIDs. Omitting it starts a background export of all readable records in ID order, even when the total exceeds 200. The server selects the handler, group and effective user. An import requires both record create and read permissions. An export requires read permission. The consumer rechecks current access on every batch and uses the ordinary row and field rules. A multi-batch export does not guarantee a transaction-wide snapshot. For example, `{"object":"Invoice","batchSize":25}` exports the records this user can read. A supplied `ids` array preserves selection order. An inaccessible or missing selected record fails the run.

For larger imports, use `POST /api/web/jobs/imports?object=Invoice&batchSize=50` with `Content-Type: application/x-ndjson`. Each line contains one JSON object with a `values` property. The stream contains no array or header line.

```jsonl
{"values":{"name":"July invoice"}}
{"values":{"name":"August invoice"}}
```

The `object` query parameter is required, and `batchSize` is optional (1–200, default 50). The consumer checks the initiating account’s record access before reading any rows. Both the stream and its normalized temporary representation are limited to 100 MiB. Each input line and each stored page must fit within 1 MiB. The batch size limits each page. The file may contain more than 200 rows. The daemon accepts up to two concurrent streams. Waiting for an upload slot, reading the body and staging the input share a two-minute submission deadline. The server stages the stream privately and publishes the job and its input pages in one transaction. Invalid or interrupted input publishes no runnable job. Once accepted, the worker commits records batch by batch, as with JSON imports. The ordinary `202` summary, owner checks and optional idempotency key apply to both import representations.

The two manual submission routes accept an optional `Idempotency-Key` header of 1–128 printable ASCII characters. The other jobs routes reject this header. A matching submission by the same user for the same operation returns `202` with the original `Location`, job ID and current owner summary. This also applies after success or failure, including when a previous response was lost. Check `state` and `processed` in the response. A retry requires the current record permissions. JSON whitespace and object member order do not affect the comparison. Number literals retain their spelling. Retry with the original representation and parameters. Switching between JSON and NDJSON does not reproduce the same input. A changed payload, operation parameters or representation with the same key returns `409`. Use a new key to request a new run. Omitting the header creates independent jobs. Keys remain associated with the run for its [history lifetime](GO_JOBS.md#bulk-records).

For an export, read `GET /jobs/{id}/result` and pass the returned `number` as `after` on the next request. Each populated response is `{"number":1,"rows":[...]}`. The worker fits at most the requested batch size and 1 MiB of serialized rows on a page. An individual record that cannot fit fails the run. Rows contain `id`, `version`, `values` and optional `warnings` about stored values. The worker and the download route use the same [export projection](../../mp-backend/internal/postgres/records_read.go) and exclude editor-only `ruleStates` and dynamic requiredness checks from both the page and its content digest. Use the record detail route for current editor hints. When no page remains, including after a successful import, the response is `{"number":null,"rows":[]}`. Each populated page is rebuilt under the current owner’s permissions. If a record’s version or visible contents have changed since processing, an affected page cannot be retrieved and the client should start a fresh export. Private execution manifests are never sent to the browser.

## Failure responses

The shared web response is a JSON object with an `error` code. A known route supports the standard browser preflight (`OPTIONS`, `204`). Query parameters may occur once and must be supported by that endpoint. Group updates accept at most 16 KiB of JSON. Success responses with `204` have no body.

| Status | Meaning |
| --- | --- |
| `400` | `invalid_job` for invalid input, query, unknown or nonschedulable consumer, bad cron/timezone, unsupported fields, or an `Idempotency-Key` on other routes |
| `401` | `unauthorized` when the browser session is missing, invalid or revoked, or an Authorization header is supplied |
| `403` | `jobs_forbidden` when the current jobs or record grant denies the action. The shared router may return `untrusted_origin`, `invalid_csrf` or `preflight_denied` |
| `404` | `job_not_found` for an unknown or inaccessible run, schedule or other addressed job resource, including an unavailable referenced record. Unknown paths or malformed UUID routes use `not_found` |
| `405` | `method_not_allowed`, with an `Allow` header |
| `408` | `request_timeout` when a streamed import exceeds its submission deadline |
| `409` | `job_conflict` for conflicting submission keys, results requested before success, or changed export data |
| `413` | `request_too_large` |
| `415` | `unsupported_media_type` when the representation is unsupported. JSON bodies require `application/json`, and only the import route accepts `application/x-ndjson` |
| `503` | `jobs_unavailable` or `iam_unavailable` when a required service cannot complete the operation |

## Cancel my run

Send `DELETE /api/web/jobs/{id}` with the normal session, Origin and CSRF header and no body. A manual or scheduled import or export, browser record batch or background metadata publication can be canceled by its owner. The 200 response is a run summary with `state:"canceled"`. Repeating the request returns the same state. Foreign and system runs return 404. A run that already succeeded or failed returns 409. Refresh its actual state.

The page currently committing can finish first. Previously committed rows remain visible. Show `processed` and refresh affected records. The server discards staged input, unfinished exports and temporary schema changes. The schedule remains in effect for future occurrences. Reusing an import or export idempotency key returns the canceled run. To start over, confirm the remaining work and submit it with a new key.
