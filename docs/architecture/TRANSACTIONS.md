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

The selected image ships a [format 1 catalog](../../app/server/src/mp_crm/data/deployment/catalog.json)
with an explicit rollback floor and a linear list of adjacent release pairs.
The installer verifies the path from the live database revision. It copies the
complete forward and reverse payloads to `./deploy/packages` before changing
application data. PostgreSQL stores the checksums of accepted package bytes and
of the ordered plan for the active operation. An older image uses the stored
packages even when the intermediate application image has never run. Missing
or modified package bytes stop the operation. Release receipts describe actual
executed stages and do not determine which images can first be installed.

Each package identifies its source and target product versions, expected factory
digests and SHA-256 signatures of the complete set of service tables required
by each target. Compatible extra tables may remain outside that footprint. Each direction carries ordered SQL statements and read-only SQL
checks. The format accepts a single transactional PostgreSQL statement per
entry and supports the documented operation types in the
[executor](../../app/server/src/mp_crm/bootstrap/deployment_packages.py).
A release that cannot preserve current logical data omits its reverse direction
and may raise the rollback floor. A declared floor takes effect with the
committed database receipt of its release. Package authors write compatibility
checks for the live state and preserve current logical data during representation
changes. New operation types require an explicit executor compatibility boundary.
Application-driven factory DDL and publication keep their existing schema owners.
The package runner uses their locks and the product version parser without
introducing a second migration ledger or version grammar.

The installer checks the first step in a read-only transaction before closing
admission. After writers drain, all SQL for the route runs in one transaction.
Schema changes, each release receipt and the completed SQL phase commit
together. File publication resumes through its existing journal and rebases
the applied configuration. Editable drafts remain available for manual
publication. Dependent processes open only after validation and publication
complete. A prepared operation can resume its saved plan or reopen the still
active source if its SQL never committed. After the SQL receipt commits, the
selected image resumes publication. Historical backups belong to explicit
recovery and are never selected by a version route.

Trusted long-running import commands select an extended transaction
preparation budget before entering authentication and the outer unit of
work. The budget applies to the publication deadline and maintenance
fence acquisition. Ordinary requests retain the default five-second
budget. The extended budget does not change lock ordering, authorization,
atomicity or command replay requirements.
