# Database Schema

PostgreSQL stores record identity, optimistic version and lifecycle information in `record_identity`. Metadata-defined scalar storage lives in typed columns of per-object `record_<key>` tables. Relation storage is managed separately. The [storage definitions](../../app/server/src/mp_crm/records/storage.py) also declare registry tables and active-record and trash-retention indexes.

Publication builds a [schema plan](../../app/server/src/mp_crm/records/schema_plan.py) from previous and candidate definitions. The plan checks stable identities, relation endpoints, field changes and removals. Incompatible or destructive changes require explicit handling. [DDL application](../../app/server/src/mp_crm/orm/record_schema_ddl.py), preflight and schema locks protect the published revision and in-flight record operations.

The [authored type guard](../../app/server/src/mp_crm/records/source_types.py) rejects arbitrary changes to installed field type tokens. Supported evolution uses explicit plans. Configuration-backed field retirement evaluates retained values and any requested disposition before removing storage.

Archiving a field through the lifecycle command removes declared indexes that
reference it, including multi-column indexes. The physical indexes are dropped
in the same publication, and field values remain available on restoration.
Generated UUID uniqueness follows the field's own `unique` setting.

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

For `record_identity`, the installer recognizes the known additive indexes for
trash expiry and ordered generated-field filling. It verifies the complete table
shape against the supported transition and retains the original service receipt.
