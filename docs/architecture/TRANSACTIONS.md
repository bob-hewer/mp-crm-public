# Transactions

## Record operations

Both record APIs enter the [PostgreSQL repository](../../mp-backend/internal/postgres/records.go). A standalone record operation opens a serializable transaction. A nested operation using the transaction-bound repository joins the caller's transaction. The outer caller owns commit, rollback and any retry.

1. Before taking a data snapshot, the repository [locks the publication receipt](../../mp-backend/internal/migrations/record_fence.go) in `SHARE` mode. This permits concurrent record operations and conflicts with a publisher changing the bindings. The committed digest must match the in-memory catalog. If the matching model is unavailable, the operation fails.
2. The transaction resolves the current actor's permissions and caches decisions for this operation. Record versions guard edits to individual rows. A catalog digest does not replace a row version or a live permission check.
3. The [graph writer](../../mp-backend/internal/postgres/records_graph.go) plans the requested nodes and both ends of changed links. The proposed graph supplies the inputs to [validation](FIELD_VALUES_GO.md#validation-on-partial-updates) and [dependent calculations](CALCULATIONS.md#transaction-and-invalidation). A rejected node or constraint rolls back the graph.
4. The repository flushes [record history](GO_HISTORY.md) before committing. A protected command stores its [replay receipt](../../mp-backend/internal/postgres/records_replay.go) in that transaction. In-process notifications run after a successful commit.

A new role can require a separate publication of the role's initial grants after the row commits. The [pending role store](../../mp-backend/internal/postgres/role_publication.go) prevents an uninitialized role from granting access. Failure of that follow-up step does not undo the committed record. The separate [role copy command](ACL.md#role-templates-creation-and-migration) runs the record graph and permission publication in a single database transaction.

## Conflicts and retries

Standalone mutations and replay-protected commands can retry PostgreSQL serialization failures and deadlocks. Each retry rebuilds the command against a fresh snapshot after releasing the previous connection. The [record retry policy](RECORDS.md#saving-a-draft-graph) covers the attempt bound and planner hints. A stale input version still requires reconciliation by the caller.

After a lost response, use the [same key and payload](RECORDS.md#retrying-a-mutation) when the operation supports replay. The database binds a receipt to the actor and request fingerprint. A matching receipt can still be withheld if authorization has changed. A transport failure during COMMIT can leave the outcome unknown. Submitting a new key in that situation can repeat an effect.

## Boundaries across requests and stores

| Operation | Consistency boundary |
| --- | --- |
| [Query](QUERIES.md#go-record-queries) | Projection and a requested count share a snapshot. Later cursor pages or a deferred count observe a new transaction. |
| [Validation](FIELD_VALUES_GO.md#browser-editor) | Checks apply to the supplied version or revision. The write repeats the required checks. A successful preview reserves no capacity or unique key. |
| [Browser draft](RECORDS.md#editing-a-server-side-draft) | Redis owns the editable input and freezes it during save. PostgreSQL commits the graph, [number reservations](GO_GENERATED_VALUES.md#assignment-and-ownership) consumed by it and the save receipt. A retry resolves an uncertain commit. |
| [Bulk changes](RECORDS.md#selecting-and-changing-multiple-records) | An atomic command has one transaction. A chunked job advances its progress with each committed page. Earlier committed pages survive a later failure. |
| [Exchange](RECORD_EXCHANGE.md) | Worksheet imports commit page by page. A supported configuration archive applies its selected schema and rows together. |
| [Attachment storage](GO_ATTACHMENTS.md) | File upload and binding have separate lifetimes. Staged bytes alone do not establish a record link. |

## Publication

The [migrator](../../mp-backend/internal/migrations/apply.go) serializes publishers with a transaction-scoped advisory lock. It obtains the baseline after taking the lock at read committed isolation. A publisher checks the expected digest under the conflicting receipt lock. The schema, reconciled database state and new receipt must commit together.

Installation files are outside PostgreSQL. The [source journal](GO_METADATA.md#file-versions-and-manual-recovery) coordinates file replacement with the accepted SQL receipt. A [background schema plan](GO_SCHEMA_PLANS.md#execution-and-recovery) commits preparation checkpoints without exposing a partial revision. Its final activation checks the current publication and job authority again.
