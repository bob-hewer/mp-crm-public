# Jobs

This chapter describes the Python/Vue release stack. See the [Go and React architecture](../ARCHITECTURE.md#persistent-data-and-job-boundaries) for the implementation on the rewrite branch.

The application persists background work in a PostgreSQL-backed durable queue. [Job claims](../../app/server/src/mp_crm/orm/execution/queue.py) use row locking with skip-locked selection, worker leases, attempt tracking and support for specific handler versions. A claim is committed independently before execution. A fenced application transaction applies work and records completion or a checkpoint.

The [worker host](../../app/server/src/mp_crm/workers/host.py) applies bounded execution and error handling. Failed attempts roll back their effects before retry or terminal reporting. Expired leases allow recovery after a process exits. Diagnostics expose queue and attempt state, and administrative retry and cancellation commands validate versions.

Workers cover calculation rebuilding, retained-data cleanup, notifications and automation. Workflow graph checkpoints and human waits belong to [workflow execution](WORKFLOW_EXECUTION.md). External delivery can be retried, so consumers should tolerate duplicate delivery.

## Fill generated fields

The field editor shows **Apply to all** when creating or editing a UUID or
Numerator field. Clicking it with unsaved settings explains that the field must
be saved first. The action submits work only for saved, published settings.
`POST /api/operations/jobs/generated-field-fills`
accepts `objectKey`, `fieldKey` and `idempotencyKey`. Submission resolves the
published field and binds the job to its registry ID and generator fingerprint.

The `records.fill-generated-field` handler checks `settings/update` for the
effective user on each batch and rejects a field whose published generator has
changed or been removed. Each transaction fills up to 50 records with empty
values and commits a checkpoint together with the record changes. The worker
walks records by creation time and UUID. It updates record versions and affected
calculations with external automation suppressed. A repeat leaves populated
values intact.
