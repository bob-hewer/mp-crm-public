# Transactions

Application services use the [Unit of Work](../../app/server/src/mp_crm/core/contracts/i_unit_of_work.py) to delimit a database operation. The outer operation owns commit or rollback and the SQLAlchemy context. Nested operations inherit its mode. A nested failure makes the transaction rollback-only, and concurrent tasks cannot share an active unit of work. Read mode permits shared consistency fences and can still update operational state such as session activity.

The [execution unit of work](../../app/server/src/mp_crm/orm/execution/unit_of_work.py) pins publication-dependent views of metadata and coordinates locks with the database adapter. The transaction journal flushes alongside domain state. Where a command accepts an idempotency key, the replay repository binds it to command scope and input and returns the stored result for a matching retry.

Use [job handlers](JOBS.md) for recoverable work outside the request boundary. Background execution holds its own transaction and claim fence. See [audit](AUDIT.md) and [live updates](LIVE_UPDATES.md) for the corresponding projections.

Runtime admission maintains a dedicated PostgreSQL presence connection.
The owner probe interval and its execution timeout are independent.
A failed probe invalidates process readiness; reconnection cannot
silently restore the previous admission ticket. Transactional operations
continue to validate the owner and generation under the execution fence.

In managed Compose, [deployment admission](../../app/server/src/mp_crm/bootstrap/deployment_lifecycle.py)
also checks the selected release and its completed installation before the API
or worker prepares caches or starts processing. Each process holds a shared
lease on the configuration volume until shutdown, including work outside SQL
transactions. The installer serializes attempts with a PostgreSQL session
lock, closes admission with a durable operation record, and acquires the
exclusive volume lease before running the transition. A ready process checks
the operation in its existing presence probe and shuts down when admission
closes.

Schema changes, their release receipt, and the schema-stage operation stamp
commit together. File publication uses its recoverable publication journal.
Only the completed transition admits the selected release. A switch between
already registered releases requires matching factory digests and service
storage contracts; the installer checks live storage again after acquiring
the exclusive lease.

Trusted long-running import commands select an extended transaction
preparation budget before entering authentication and the outer unit of
work. The budget applies to the publication deadline and maintenance
fence acquisition. Ordinary requests retain the default five-second
budget. The extended budget does not change lock ordering, authorization,
atomicity or command replay requirements.
