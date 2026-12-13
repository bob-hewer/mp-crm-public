# Options

## Published choices

A single `enum` stores a key. A `multi_enum` stores ordered keys. Send the technical key even if a translated caption is displayed. The [field codec](FIELD_VALUES_GO.md#factory-types) defines normalization, duplicate handling, inactive keys and the grammar of custom input. Options on ordinary text fields are suggestions.

* Author `settings.options` locally, or reference a shared UUID in `settings.optionSource`. The [catalog binder](../../mp-backend/internal/core/metadata/option_catalogs.go) resolves the UUID at publication. The same catalog can serve fields on several objects. See the [complete example and source constraints](FIELD_VALUES_GO.md#contacts-and-shared-choices).
* A list accepts up to 1,000 entries. The [setting shape](../../mp-backend/internal/core/metadata/structured_settings.go) accepts a string or a descriptor with `key`, `label` and optional `id`, `order`, `color`, `active`, `icon` and `description`. Keep keys stable when changing labels, order or presentation.
* Read the effective list from the authorized field schema. A picker has no reason to load the object that owns a shared catalog. A value accepted through `allowCustomOptions` belongs to that record. Adding a choice for everyone requires [publication](CONFIGURATION.md#publishing-metadata).

## Selecting a value

[Availability rules](FIELD_VALUES_GO.md#available-options) narrow the active list for a particular record. The field schema can expose safe `optionRules`. The current record or creation draft can supply `ruleStates[field].optionKeys`. An empty array forbids all listed choices. An omitted state carries no such decision. The write checks the resulting values independently.

For a picker, retain saved values and their labels when a condition changes. Distinguish an unavailable selection from an empty field. A change to a controlling field need not clear the selection. Omit unchanged values from a partial update. Explicit assignment of an inactive key can fail even when the previous value is readable.

A [pipeline](GO_PIPELINES.md) binds stages to active keys of a fixed enum. Discover allowed transitions through its record endpoint. An option shown in the schema alone cannot authorize a move.
