# Background jobs in the Go daemon

The [jobs core](../../mp-backend/internal/core/jobs) owns the handler registry, retry rules, schedule validation and in-process execution. The [PostgreSQL adapter](../../mp-backend/internal/postgres/jobs.go) stores queue objects, settings, runs, leases, checkpoints and result pages in the private `mpcrm_jobs` schema. The dispatcher runs inside the active application even when HTTP is disabled. Ordinary CRM reads and writes keep their synchronous APIs.

[`mpcrm migrate`](../../mp-backend/internal/app/installation.go) creates or upgrades the queue schema and installs five [protected schedules](../../mp-backend/internal/postgres/maintenance.go) for trash retention, replay cleanup, number reservation cleanup, upload cleanup and attachment placement. Reapplying the migration preserves their next run times. Application startup, resume and `mpcrm migrate status` check the schema, queues and schedules in a read-only transaction. A missing schedule requires migration. An invalid protected schedule or a group that has lost all its queues fails the check.

[Maintenance entry](../../mp-backend/internal/app/maintenance.go) waits for the dispatcher and file warning monitor to stop before the daemon confirms `maintenance`. The private control socket stays available. Resuming the application starts a new dispatcher against the durable queue.

## Groups and queues

A group selects which work can run and when it is eligible. A queue is a service object with a stable UUID, a group and at most one active job. The internal [web API](GO_JOBS_API.md) lists the queues, their current jobs and group statistics. Only the settings API manages these objects. Generic CRM record mutations cannot edit them.

| Group | Initial queues | Initial release policy | Consumers in this backend |
| --- | ---: | --- | --- |
| `workflows` | 2 | Immediate | [Process steps, timers and scheduled occurrences](GO_WORKFLOWS.md) |
| `webhooks` | 2 | Immediate | [Browser push delivery and subscription expiry](GO_PUSH.md), [outgoing record webhooks](GO_WEBHOOKS.md) |
| `mail` | 1 | Every five minutes, UTC | Reserved for mailbox polling |
| `bulk` | 1 | Immediate | Record import, export, batch changes, trash retention, [file placement and cleanup](GO_STORAGE.md#placement-and-renames) |
| `storage` | 1 | Immediate | Recovery of missing or corrupt file copies |

Multiple jobs can wait for the same group. The dispatcher takes a free queue from that group and gives preference to groups that have waited longest since their last dispatch. Additional queues allow more jobs from one group to run concurrently, subject to a daemon-wide limit. Producers supply a group and handler kind. No producer or administrator assigns individual jobs to queue IDs. Pending work survives a restart even in immediate mode.

The dispatcher skips jobs with a `serial_key` already running in that group. It checks under the group lock, after recovering expired claims. [Standalone webhook deliveries](GO_WEBHOOKS.md#standalone-rules) use the rule ID and recipient slot as this key. A slow recipient occupies at most one queue. When a keyed job yields with a checkpoint, the dispatcher holds subsequent work for that key until the continuation finishes. A waiting [probe](GO_WEBHOOKS.md#delivery-recovery) leaves every queue available for other recipients. The migration adds the `jobs_serial_waiting` index for that lookup. Unkeyed work retains normal dispatch order. The jobs migration adds a second webhook queue when only one exists and leaves existing queue identities, additional capacity, group activation and release schedules intact.

While application services are active, the local operator can run `mpcrm jobs status` for all groups or `mpcrm jobs status bulk` for one. The command displays queued, running, successful, failed and canceled counts plus the age in seconds of the oldest queued run. `mpcrm --output ndjson jobs status` emits control-protocol frames over the private socket. Read `data.groups` from the successful terminal result frame. Text mode reports one line per group, for example `bulk  queued=2  running=1  succeeded=8  failed=0  canceled=0  oldest=12s`. A group name that does not exist returns a nonzero exit code. These read-only commands never include job input or exported records. Use the web settings API to change capacity or scheduling.

## Two uses of cron

A **group release** makes already submitted work eligible. For example, configuring `webhooks` with `* * * * *` releases the accumulated work once a minute. Every queue in the group shares the cutoff. Adding capacity cannot trigger a second release. Admitted work can finish its remaining batches or retry after the cutoff. Pausing a group stops new claims. A worker already executing a step may finish it.

A **job schedule** creates a run for a registered operation on behalf of its owner. A recurring record export uses the existing bulk queues. Each schedule has its own identity, time zone and next occurrence. The scheduler records a run and advances the cursor in one transaction. If the daemon was down for several occurrences, it creates one catch-up run, then resumes at the next future occurrence. A group can accumulate submitted runs while waiting for its own release. Administrators can inspect the next release and next scheduled runs separately. The owner can find past exports by schedule UUID in [their run list](GO_JOBS_API.md#bulk-imports-and-exports), even after the schedule has been deleted.

A producer can also submit a single job with a `NotBefore` time. An unfinished handler can return a checkpoint with its own `NotBefore` time and release the queue. [Workflow timers and triggers](GO_WORKFLOWS.md#triggers-and-human-work) use deferred jobs. Each workflow cron occurrence schedules its successor in the same transaction that starts the process. Deferred jobs use PostgreSQL time to establish when they may run. A wait requires no dedicated queue or sleeping worker.

Expressions use five cron fields with minute precision and a separate IANA time zone. Database timestamps are authoritative. The active dispatcher checks due events about once per second. Finishing a step wakes the dispatcher. When an application request queues immediate workflow steps, it also wakes the local dispatcher once after the transaction commits. Concurrent signals coalesce. The dispatcher still claims eligible jobs under the same queue and slot limits. Periodic polling covers deferred steps and missed signals.

## Execution and recovery

1. A producer persists its request, optionally within the transaction that creates the corresponding business state. PostgreSQL chooses a free queue and commits a time-limited claim before execution.
2. The daemon runs a bounded number of handlers in goroutines. The cap follows the application connection pool size and never exceeds eight. Other CRM requests continue to use their normal pool. A worker renews its claim while it runs and cancels its handler if it loses the lease.
3. A step either completes the job or commits a checkpoint and releases its queue. Each incomplete job returns to the end of the ready work. A result page, progress count and checkpoint commit together. The next step can run in another queue of the same group.
4. An abandoned run can be claimed after its lease expires. A previous token cannot acknowledge it or commit a fenced domain effect after another worker has taken over. While a database-only step commits its writes and checkpoint together, the execution lock prevents takeover even if the displayed lease expires. Handlers must still tolerate replay after an external side effect or an acknowledged database commit followed by a crash.
5. Transient errors back off from five seconds to five minutes. Ordinary jobs fail after eight unsuccessful attempts at the same step. If a worker repeatedly disappears before it can record a failure, the next valid claim closes the exhausted job. A permanent rejection ends the run immediately. Successful checkpoints reset the step attempt count. [Storage repair](GO_STORAGE.md#replication-and-recovery) keeps retrying, including after the separate hour-old incident warning. Queue inspection exposes safe failure codes and times. Provider errors and input data stay out of administrative summaries.

## Trash retention

The [retention handler](../../mp-backend/internal/postgres/trash_retention.go) runs once a day at 03:00 UTC in the `bulk` group. A missed occurrence follows the same catch-up rule as other schedules. Pausing the group delays the cleanup. An empty subject identifies system maintenance. No human account, API credential or client-supplied selection drives this job.

Each run uses its database creation time as a fixed cutoff. Only tombstones at least 2,400 hours old qualify. Scanning the partial index in deletion time and UUID order allows the worker to resume after a full page of 100 tombstones. Within a page it locks the lifecycle rows, applies [the same physical purge](RECORDS.md#trash-and-restoration) by object and commits progress with the lease. A restoration or a second deletion starts from the current lifecycle state. Locked rows are left for a later run.

The worker excludes User, Role and objects hidden from record operations. It keeps required links intact, including those from surviving tombstones. If removal would leave a required owner without members, one member is retained. The worker checks dependencies again for retained owners of the same type. This lets unrelated records expire without waiting for a blocked one. Dependencies spanning objects or pages can delay removal until the next run. A cycle that cannot be removed together stays protected. `processed` counts actual removals. A failed step rolls back and the normal queue retry policy applies.

## Bulk records

For [manual imports and exports](GO_JOBS_API.md#bulk-imports-and-exports), PostgreSQL keeps a user-supplied key and a SHA-256 digest of normalized input for the lifetime of the run history. The queue's unique index reserves that key by owner and operation through completion. The same index releases internal deduplication keys when their run ends. Scheduled jobs and unkeyed requests remain independent. Upgrade carries forward active manual keys. Older terminal runs cannot reserve a key retroactively because earlier versions allowed reuse and already discarded import digests.

The streamed digest includes the normalized rows in order and the request descriptor covers object, batch size, representation and page counts. A retry validates the supplied input before comparing it with the original digest. An existing run returns its current progress without restoring deleted pages or repeating any work.

The [record batch worker](../../mp-backend/internal/postgres/records_batch_job.go) handles `record_batch` submissions from the [record APIs](RECORDS.md#selecting-and-changing-multiple-records). Each step locks the current lease and checks the metadata digest, originating account, live credential scopes and record permissions. The record changes and the processed count commit together. A lost lease cannot advance the same page twice. The job owns its selection from submission through completion, including after the original token expires. Terminal cleanup drops the selection and submitted values while retaining the summary for polling. Unclaimed expired selections are reclaimed in bounded groups on later selection requests.

An import accepts a bounded JSON request, a streamed NDJSON source or a validated [CSV/XLSX worksheet](GO_JOBS_API.md#csv-and-xlsx-exchange). The server validates the stream in a private temporary file before atomically queuing the complete input. No database connection is held while a browser sends the stream. The worker reads one stored input page at a time. When the mapping explicitly requests new fields, the catalog publisher stages the job and its input pages in the SQL transaction that accepts the schema. Recovery of a matching catalog alone cannot acknowledge a specific import. A client with a lost response retries using its original file, options and key.

The import and export workers process up to 50 root records per page by default, configurable from 1 to 200. The [request limits](GO_JOBS_API.md#bulk-imports-and-exports) apply when submitting a job or saving an export schedule. Workers can still resume earlier jobs containing 201–10,000 JSON rows or explicit IDs. They keep the full input and resume at the stored checkpoint with the original batch size.

An import page is atomic. Invalid data in a later page leaves earlier committed pages intact. Record creation and its job checkpoint use the same fenced transaction. A crash or lost acknowledgment cannot create the same source row twice or leave the reported progress behind the committed records. Imports run under the originating human user's current permissions. Each row passes through the graph rules and a final read permission check. The worker skips loading display values because the import returns progress only.

The worker validates each input graph independently. For a page of independent scalar records it inserts the identities and lifecycle entries together, then writes the values in one statement and checks the resulting row scopes. If PostgreSQL rejects a value or constraint, the worker rolls back to a savepoint and processes the page in source order to identify the failing row. The same transaction holds the job lease throughout. Pages with relation assignments, required relations, [dynamic field rules](FIELD_VALUES_GO.md#dynamic-rules), a `BeforeSave` rule or role creation use the ordinary graph writer in source order. A failing rule on a later row rolls back the entire current page and identifies that row.

A page that creates roles also commits a checkpoint for ACL publication. The runner recognizes that checkpoint before applying the attempt limit, including after a worker loses its lease. It retries the idempotent publication with backoff until it succeeds, without replaying the rows. Acknowledging publication clears the marker and restores the ordinary retry budget for the next input page. Commit progress counts records as soon as the page is durable.

When the owner cancels an import with this checkpoint, the [cancellation transaction](../../mp-backend/internal/postgres/jobs_execution.go) queues a system job `publish_imported_roles` before it discards the input. The [recovery handler](../../mp-backend/internal/core/jobs/bulk/service.go) retries publication independently of the canceled run. It has no import rows to replay. If publication had already succeeded before the cancellation won the lock, the next publication can safely acknowledge that state.

A JSON export with no selection walks readable records in UUID order. An explicit selection respects the submitted order. Each step reads the authorized projections for a bounded page in one transaction and records references to them. Result retrieval repeats that page read under current grants and compares versions and projected contents. An edited record or a changed grant can make an old page unavailable. A long-running export is not a point-in-time database snapshot. See the [request limits, pagination and response codes](GO_JOBS_API.md).

A [worksheet export](GO_JOBS_API.md#export-a-selection) pins the same versioned selection as a record batch. Submission consumes the selection and enqueues the run atomically. Changes to the selection schema, ACL revision or root versions can invalidate a pending run. Terminal cleanup drops the selection and private filter while preserving the ordered column specification and result manifests. A download rebuilds all pages in a single transaction using the current owner and verifies the manifests before releasing the file. XLSX sheet data can spill to temporary storage. The database connection is released before the HTTP download starts.

## Adding a consumer

Implement one bounded, cancellable step as a `jobs.Handler`. Register its stable kind and group at [application assembly](../../mp-backend/internal/app/jobs.go). A kind becomes available for user-created schedules only when it has a validator for its payload and the owner's rights. Authorize the real operation during execution too. Handlers for internal maintenance remain inaccessible to user-created schedules.

A database producer can call `postgres.EnqueueJobTx` in its existing transaction. For business writes, lock the live lease and call `postgres.FinishJobTx` inside the effects transaction. Report `Step.Committed` only after that transaction has committed. For external calls, use a stable provider idempotency key if the provider supports one. The dispatcher alone cannot guarantee exactly-once delivery to an external system.

Back up the jobs schema with the rest of the CRM database, including records, storage metadata and the accepted metadata revision. Restore them to the same recovery point. The database contains job history, pending input, and export result references. Terminal record imports discard their input. History and export manifests currently have no automated retention policy. Restrict access to database backups accordingly.

## Record file placement

The `attachment_placement` maintenance schedule runs every minute in the `bulk` group. Each step claims at most one due file. A file can require several steps for [placement, retirement and a final title check](GO_STORAGE.md#placement-and-renames). The worker also retires a [folder marker](GO_STORAGE.md#duplicate-record-titles) once no upload references it. A failed transfer postpones the file by five minutes so another file can proceed. Placement and cleanup coordinate with the `storage` group's repair jobs through leases on the upload.

## Reservation cleanup

Every 15 minutes a system schedule runs `reservation_cleanup` in the bulk group. It examines up to 250 expired number reservations per step. The [Redis deadline](../../mp-backend/internal/redis/draft_store.go) controls whether the corresponding form still exists. Checking it never refreshes the form. Failure to establish expiry leaves the number reserved. Confirmed discard allows earlier release. A committed business number is outside this cleanup. The same job also removes up to 250 expired [HTTP address reservations](GO_WEBHOOKS.md#address-rate-limits) per step and skips locked rows.

## Receipt cleanup and cancellation

Every hour at minute 25 UTC `replay_cleanup` clears up to 250 response bodies per step whose saved ACL revision precedes the current installation revision. The monotonic revision makes those replies permanently unreadable. The job preserves fingerprints, keys, status, active replies and record history. A changed catalog digest alone cannot justify removal because the old definition might be republished. See [record commands](RECORDS.md#go-record-api).

A [request to cancel](GO_JOBS_API.md#cancel-my-run) locks the run using the same serialization point as a fenced page commit. The losing page cannot commit further work. The queue statistics distinguish canceled runs from failures.
