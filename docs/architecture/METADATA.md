# Metadata

A record operation uses one immutable [published catalog](GO_METADATA.md). The catalog identifies objects and fields by technical keys. A record UUID identifies a row. Labels can change without rewriting references. Use the key for an API path and the label for display.

| Task | Contract |
| --- | --- |
| Define an object, field type, relation, title or index | [Factory definitions and permitted installation overrides](GO_METADATA.md#definitions) |
| Change who can see or edit data | [Object and field grants](ACL.md) and [protected values](ACL.md#protected-field-values) |
| Edit definitions | [Manager snapshot, preview and publication](GO_METADATA.md#saving-an-object) and [background plans](GO_SCHEMA_PLANS.md) |
| Render an editor | [Authorized object schema](QUERY_API_GO.md#record-schema-for-editors) or a [shared layout](LAYOUTS.md) |
| Check an installation | [Schema verification](SCHEMA.md#installation-baseline-and-receipts) and [source recovery](GO_METADATA.md#file-versions-and-manual-recovery) |

The manager, the record schema and the SQL model answer different questions. The manager describes what its caller may configure. A record schema describes possible inputs and outputs for the signed-in actor. An individual row can expose a smaller subset. The [physical model](SCHEMA.md) maps accepted definitions to storage, including columns that have no public field.

The catalog digest identifies effective definitions. A source file's revision identifies edits to that document. A record version guards row mutations. Membership and ownership can change without a new catalog revision. Do not use any of these identifiers as a substitute for authorization.
