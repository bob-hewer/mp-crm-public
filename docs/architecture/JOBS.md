# Jobs

The application persists background work in a PostgreSQL-backed durable queue. [Job claims](../../app/server/src/mp_crm/orm/execution/queue.py) use row locking with skip-locked selection, worker leases, attempt tracking and support for specific handler versions. A claim is committed independently before execution. A fenced application transaction applies work and records completion or a checkpoint.

The [worker host](../../app/server/src/mp_crm/workers/host.py) applies bounded execution and error handling. Failed attempts roll back their effects before retry or terminal reporting. Expired leases allow recovery after a process exits. Diagnostics expose queue and attempt state, and administrative retry and cancellation commands validate versions.

Workers cover calculation rebuilding, retained-data cleanup, notifications and automation. Workflow graph checkpoints and human waits belong to [workflow execution](WORKFLOW_EXECUTION.md). External delivery can be retried, so consumers should tolerate duplicate delivery.
