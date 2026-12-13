# Database Schema

PostgreSQL holds the accepted record model and its physical bindings. The [projector](../../mp-backend/internal/core/schema/model.go) derives those bindings from a compiled catalog. The [migration executor](../../mp-backend/internal/migrations/apply.go) owns structural changes. Use [metadata publication](GO_METADATA.md#saving-an-object) to evolve a model. A matching table name alone is insufficient to adopt a table.

## Storage ownership

| Location | Responsibility |
| --- | --- |
| `mpcrm_data.publication_state` | Singleton receipt for the active definition, digest, physical model and catalog fingerprint. It also describes prepared and retained bindings when present. |
| `mpcrm_data.record_identity` | Global record UUID and object key. |
| `mpcrm_data.obj_…` | Typed object rows keyed by the record UUID. These include scalar attributes, single references, stored computations and audit columns. |
| `mpcrm_data.rel_…` | Physical collection edges. A reverse endpoint can instead read a foreign key or an existing edge in the opposite direction. |
| `mpcrm_records.lifecycle` | Optimistic version, deletion time and the recorded cascade relationship for records managed by the lifecycle service. |
| `mpcrm_metadata.accepted_sources` | Current installation source snapshot bound to the committed digest, used for [recovery](GO_METADATA.md#file-versions-and-manual-recovery). |

The [physical storage contract](GO_METADATA.md#physical-storage-and-publication) specifies the attribute types, polymorphic references, collection representation, audit constraints and supporting indexes. The mapping handles identifier length and collisions. A consumer must resolve a logical field through the catalog instead of deriving its column name from a label.

A versioned [physical model](../../mp-backend/internal/core/schema/physical.go) allows a projection upgrade at the same logical digest. A [semantic transition check](../../mp-backend/internal/core/schema/transition.go) can also reject a change that would need no SQL type change. For example, two field types can both store text while accepting different input. See [definition archives](GO_METADATA.md#archiving-and-restoring-definitions) and [confirmed result retypes](GO_METADATA.md#confirming-a-change-of-stored-result-type) for operations that preserve private storage.

### Unique field sets

A [published group](GO_METADATA.md#composite-uniqueness-in-go) expands into a single index on the object's stored attributes. The [comparison key](../../mp-backend/internal/core/schema/unique_sets.go) expands a compound field into its stored columns and uses the ID of an eligible owning single reference. The same binding supports record validation and identifies the submitted group if index creation fails.

For example, `payment` and `serviceItem` can prevent allocating one item twice in the same payment. A tuple containing a SQL null does not collide. An empty string is a stored value. A business record in the [trash](RECORDS.md#trash-and-restoration) releases the combination. Restoring it must reacquire the key and can conflict. The active-row marker changes in the same transaction as the lifecycle. User and Role keep unconditional identity keys.

A duplicate suggestion and a uniqueness constraint have different effects. Only the constraint prevents an incompatible commit. [Publication tests](../../mp-backend/internal/migrations/constraint_test.go) cover conflicting existing rows and rollback.

## Installation baseline and receipts

`mpcrm migrate status` checks whether the installation needs work. `mpcrm migrate` explicitly creates a fresh schema or applies supported changes. Startup and resume verify the accepted state and activate its catalog. See the [operator guide](../../mp-backend/README.md) for running these commands.

1. The [publication service](../../mp-backend/internal/core/metadata/publication/service.go) compares the installation marker, pending source journal, observed definitions, accepted sources and role initialization state. An existing marker with a missing database blocks a new installation.
2. The [read-only verifier](../../mp-backend/internal/migrations/verify.go) takes the publication lock and verifies the stored definition against its digest. It checks the accepted model against PostgreSQL, including columns prepared by a running [schema plan](GO_SCHEMA_PLANS.md). A healthy preparation can remain in progress while the accepted revision serves requests.
3. [Private store checks](../../mp-backend/internal/postgres/catalog_verify.go) verify the System user, registration seal, installed repository identities, lifecycle and trash consistency, General role, policy references and generated-value storage. The installation also checks the independent service stores required by the daemon.
4. Supported pending changes can require a migration. Missing or replaced accepted storage, an incompatible definition or an unavailable database can prevent verification. Inspection never creates tables or finishes a source journal. Diagnose the reported failure before retrying.

[Catalog tests](../../mp-backend/internal/postgres/catalog_test.go) exercise a first installation, loading through a read-only connection, explicit publication and failure after loss of accepted storage. [Plan tests](../../mp-backend/internal/postgres/schema_plan_test.go) exercise restart during preparation.
