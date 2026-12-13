# Fields

A field is identified by its key on one object. Its declared type provides the component, multiplicity, settings and a set of attribute roles. [The compiler](../../mp-backend/internal/core/metadata) binds those roles to concrete attribute names. Use the [record schema](QUERY_API_GO.md#record-schema-for-editors) to discover them. A label, a rendered string and a PostgreSQL column name are unsuitable as wire keys.

## Reading and editing values

* Request fields by logical key. Read a singular compound value through its named attributes. For example, a currency field `amount` has `amountValue` and `amountCurrency`. Send the pair together on a write. The [field contract](FIELD_VALUES_GO.md#factory-types) describes the shapes, normalization and bounds for each type.
* Distinguish an omitted input, an explicit clear and an empty collection. Omission can preserve an existing value or allow a [creation default](FIELD_VALUES_GO.md#creation-defaults). A missing response member can also mean it was outside the requested or permitted projection.
* Use the declared [relation](RELATIONS.md) for links. Use [record images](GO_IMAGES.md) for an avatar or cover and [attachments](GO_ATTACHMENTS.md) for ordinary files. The file bytes are managed by the storage service.
* Check the schema's `create` or `update` capability and the applicable [field rules](FIELD_RULES.md). The server checks the actual command, including both ends of a changed link.

A control omitted by a layout can still provide an authorized rule input. A [hidden field](GO_METADATA.md#hidden-record-fields) is excluded from the runtime projection for everyone. A [protected field](ACL.md#protected-field-values) additionally requires the corresponding object grant. [Factory protection](GO_METADATA.md#factory-protection) governs changes to definitions.

## Generated values

The envelope's `id` identifies the record, including during creation in a browser draft. An ordinary `uuid` field has its own generated value. The server also assigns formatted `auto_number` values and can reserve a private number input for an expression. Read the [generation and reservation rules](GO_GENERATED_VALUES.md) before implementing creation, cancellation or retries.

Audit fields are also server-owned. [Expressions, lookups and rollups](CALCULATIONS.md#computed-fields-in-go) have inferred result types. Their read policy applies independently from their inputs. An editor displays these results without submitting them as ordinary field changes.
