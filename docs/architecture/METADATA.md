# Metadata

Metadata defines objects, fields, relation endpoints, derived values and presentation capabilities. The [registry](../../app/server/src/mp_crm/records/registry.py) associates immutable definitions with a publication stamp and pins the effective snapshot during an operation. Definitions use stable UUID identities and symbolic keys. A key appears in routes and references, so renaming it changes a contract even where its human-facing label can be edited. A record UUID is independent of the object UUID.

[Factory metadata](../../app/resources/server/metadata/system) includes service-managed identity, task and resource objects. Custom source documents can extend supported surfaces of protected objects. Publication validates those boundaries and derives generated fields such as relation inverses. [Examples](../../app/resources/server/metadata/examples) illustrate authoring formats.

Source documents, definition snapshots, physical columns and authorization-filtered API metadata represent different levels of the model. Changes enter through [configuration publication](CONFIGURATION.md), which coordinates the logical definitions and [physical schema](SCHEMA.md).
