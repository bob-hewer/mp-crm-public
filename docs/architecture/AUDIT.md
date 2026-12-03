# Audit

Mutations record execution context and changes using the [transaction journal](../../app/server/src/mp_crm/orm/execution/journal.py). Execution context carries actor and operation identity, allowing synchronous commands and worker actions to use common attribution. The journal captures record, relation and action changes and flushes through the same unit of work as the underlying effects.

Record authorship, record change history and operational execution history are distinct read projections. The [audit reader](../../app/server/src/mp_crm/core/execution/audit_reader.py) exposes execution history under access controls. Record history also applies the visibility of the affected object and fields. Detailed histories are bounded by retention and may become unavailable after expiry.

New commands should use the existing journal and author context. Durable worker attempts and operational diagnostics are documented in [jobs](JOBS.md).
