# Background schema publication

A [metadata save](GO_METADATA.md#saving-an-object) can prepare calculated values and lookup indexes through the [job dispatcher](GO_JOBS.md). A plan pins the accepted revision and one proposed revision. The publisher keeps the current definitions, permissions and record bindings active until the new revision commits.

## Browser contract

Send the normal `POST /api/web/admin/metadata` body with `"background": true`. The same session, trusted origin, CSRF header and permission to update metadata are required. Omitting `background` or setting it to false uses synchronous publication. A background request cannot include `retypes`.

A valid request returns **202 Accepted**, the owner's job summary with `kind: "schema_plan"`, and a `Location` header such as `/api/web/jobs/70fad42a-b587-4e88-9baa-690c79cc6407`. Save that URL. An identical submission by the same owner while the job remains active returns the existing job. Poll `GET` on that URL with the owner's session.

In the field manager, **Update all** saves an edited stored calculation and submits that change through this same background plan. The action is available when the edited formula or storage setting qualifies for a rebuild; ordinary field saves retain their existing publication behavior. The editor stays open while the job runs; it shows a non-blocking status, then refreshes automatically on success. It does not show a separate job or publication page or require an acknowledgement. A failed or canceled job is reported in the editor, and the draft is not silently republished synchronously.

| State | Client action |
| --- | --- |
| `queued`, `running` | Show a non-blocking pending status in the editor. The previous revision and values still apply. The job can return to the queue after each checkpoint. |
| `succeeded` | Reload `GET /api/web/admin/metadata` for the active revision and refresh record schemas and values automatically. |
| `failed`, `canceled` | Report the outcome in the editor without automatically falling back to synchronous publication. This job published nothing. Review the current revision before retrying; another save may have won the race. |

`processed` counts rows visited per affected calculation, including repeated passes. It is not a percentage. A job that builds only indexes can finish with zero rows counted. `lastError` contains the dispatcher's safe failure code. The owner endpoint exposes neither source documents nor a result page.

## Admission and limits

A plan supports new stored calculations and same-type rebuilds of synchronized expressions, lookups and rollups, including their affected stored dependents. Existing captured lookups keep their values. Added non-unique lookup and folded duplicate indexes can target existing columns that the plan leaves in place.

The publisher checks factory protection, effective overrides, compiled programs and normal [storage transitions](GO_METADATA.md#physical-storage-and-publication). A background plan must contain supported work. The server rejects combinations involving archive or restore operations, new tables, ordinary columns, retypes, reference or uniqueness changes, index removal, replacement of an indexed result, changed generators or computations depending on User or Role. IAM can write outside the record journal. Generated values have their own initialization protocol.

An unsupported plan returns HTTP 400 `invalid_metadata_change` with a `schema_plan_unsupported` issue when the transition is otherwise valid. The maximum is 32 affected stored fields, 16 new physical indexes and 1 MiB for the encoded job including its revision envelope. `schema_plan_limit` reports these bounds. The HTTP request limit applies separately. Rejected requests do not start a partial plan.

## Execution and recovery

1. The [publisher](../../mp-backend/internal/core/metadata/publication/schema_plans.go) reconstructs the candidate from installation and factory sources on each claim. It checks both digests. The PostgreSQL worker verifies the actor's current permission in each step and fences writes with the job lease.
2. The [migration executor](../../mp-backend/internal/migrations/stage.go) adds private columns. The physical receipt tracks the owning job, target digest, columns and completed indexes. Integrity checks include the prepared storage. The logical digest and accepted source files remain unchanged.
3. The [worker](../../mp-backend/internal/postgres/schema_plan_execution.go) visits up to 256 row IDs per field in UUID order. Calculations run in dependency order. A dependent expression reads prepared inputs through the same SQL compiler used for ordinary calculations. Trashed records preserve their last accepted results. A checkpoint, its writes and the release of the queue slot commit together.
4. Each index build is one PostgreSQL statement within its own preparation step. Preparation and backfill statements have a 30-second timeout and a five-second lock wait limit. Index construction uses the publication lock and can delay record access during that step. PostgreSQL maintains completed indexes through subsequent writes. Exceeding the statement budget fails the job. A temporary lock conflict uses the dispatcher's retry policy.
5. The worker checks the [record journal](GO_HISTORY.md) for changes to any input or output object since preparation. A change restarts the calculation pass with a fresh journal position. Completed indexes survive. A third invalidation fails the job. A quiet interval may be needed on highly active objects.
6. Final publication takes the exclusive publication lock and rechecks the base revision, prepared storage and journal position. It replaces the applicable columns, rechecks metadata update access, verifies administrator status for changes to [protected field settings](GO_METADATA.md#settings-declared-by-a-field-type), accepts the source snapshot and marks the job successful in one transaction. File journal recovery and the in-memory catalog swap follow the [normal publication protocol](GO_METADATA.md#saving-an-object).

An interrupted transaction rolls back its work. A later claimant resumes the last committed checkpoint. Startup, resume and `mpcrm migrate status` [verify the accepted revision and its prepared storage](SCHEMA.md#installation-baseline-and-receipts) without advancing the plan. A competing publication of another revision removes the preparation transactionally. A failed or canceled job removes only its own pending storage. Terminal jobs discard their source payload.
