# Database Schema

PostgreSQL stores record identity, optimistic version and lifecycle information in `record_identity`. Metadata-defined scalar storage lives in typed columns of per-object `record_<key>` tables. Relation storage is managed separately. The [storage definitions](../../app/server/src/mp_crm/records/storage.py) also declare registry tables and active-record and trash-retention indexes.

Publication builds a [schema plan](../../app/server/src/mp_crm/records/schema_plan.py) from previous and candidate definitions. The plan checks stable identities, relation endpoints, field changes and removals. Incompatible or destructive changes require explicit handling. [DDL application](../../app/server/src/mp_crm/orm/record_schema_ddl.py), preflight and schema locks protect the published revision and in-flight record operations.

The [authored type guard](../../app/server/src/mp_crm/records/source_types.py) rejects arbitrary changes to installed field type tokens. Supported evolution uses explicit plans. Configuration-backed field retirement evaluates retained values and any requested disposition before removing storage.

Archiving a field through the lifecycle command removes declared indexes that
reference it, including multi-column indexes. The physical indexes are dropped
in the same publication, and field values remain available on restoration.
Generated UUID uniqueness follows the field's own `unique` setting.

### Unique field sets

In the object editor, the General tab can declare a unique combination of two
or more fields. For example, a payment allocation can use `payment` and
`serviceItem`. Two allocations may refer to the same order line in different
payments. A second allocation of that line in the same payment conflicts.
A set with a missing member follows PostgreSQL's NULL-distinct semantics.
Trashed records retain their values and take part in the same constraint.
When a proposed set conflicts with existing data, the server identifies whether
the duplicate groups contain active records, trashed records, or both. An
administrator can inspect the object's trash and permanently remove selected
records before retrying. [Trash lifecycle](RECORDS.md#emptying-the-trash).

Metadata uses the existing `indexes` array with `unique: true`. Scalar sets
use native storage indexes. A set containing a single-valued relation spans
tables. Publication creates a derived table keyed by record UUID, with one
typed column per member. Triggers on the scalar and relation storage maintain
the tuple through writes from either end. A deferred unique constraint checks
the final tuple when the transaction commits. Publication checks existing rows
for conflicts before enabling the set. Existing duplicate tuples block publication.
The administrator resolves the conflicting records or revises the proposed set
and retries. A rejected publication preserves all records and the active schema. The publication role must be allowed to
install triggers on the affected tables.

Archives carry the declared index and authoritative values and edges. The
restore preview reconstructs the tuple from those values and the selected
changes. Derived tables are rebuilt from the stored data.

The [deployment layer](../../app/server/src/mp_crm/orm/deployment.py) owns installation-wide schema readiness. User metadata publication remains the mechanism for evolving custom objects and fields after installation. Use [release migration policy](../RELEASING.md#migrations-and-version-compatibility) for the application-version boundary and [configuration](CONFIGURATION.md) for authorship.

When publication adds a Numerator, it reserves numbers for existing record
identities while holding the schema publication fence. New records allocate
numbers above the reservation under a transaction lock. The fill job consumes
reserved numbers in creation order, with UUIDs breaking ties. The counter
advance commits with the record writes. See [configuration transfer](CONFIGURATION_TRANSFER.md#selection-and-validation)
for the portable counter state.

## Installation baseline and receipts

The first public release creates the current service tables and factory definitions directly. Storage owners read their own revision markers and validate the shape of existing tables. The [deployment ledger](../../app/server/src/mp_crm/orm/deployment_state.py) records the active product version, factory digest, and service table contract. The first public release uses ledger format 2. A database carrying an earlier ledger format requires a separately prepared transition before it can be admitted to the public history.

The owner installer holds advisory locks across the schema transaction. Its plan runs the same schema reconciliation and rolls it back. API, worker, and publication startup validate the active receipt and factory digest before processing application work. Reverting to an installed release requires a compatible service contract and factory projection. For restore procedures that also recover durable data, see [operations](../OPERATIONS.md#backup-and-recovery).

For `record_identity`, the first public release already includes the trash-expiry index.
The installer recognizes the addition of the ordered generated-field fill index to that baseline. It verifies the complete table
shape against the supported transition and retains the original service receipt.
