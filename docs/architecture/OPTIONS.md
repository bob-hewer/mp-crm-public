# Options

An enum field has a local option list or a catalog reference by UUID. The [source resolver](../../app/server/src/mp_crm/options/sources.py) canonicalizes ordered items and computes a source digest. Stable option keys are stored in field values. Labels, colors, descriptions, icons and ordering describe their presentation. Catalogs may also carry ownership and active state.

[Availability](../../app/server/src/mp_crm/options/availability.py) evaluates option rules with field context. Pickers request contextual options, and the server validates selections on commands. Historical saved selections can remain displayable after new selection of an item is disabled.

[EnumSelection](../../app/client/src/core/fields/views/EnumSelection.vue) supplies the same contextual choices to the [single, row and tag controls](UI_COMPONENTS.md#arrays-and-options). It preserves unavailable selected keys and their labels. The custom-option command starts in the picker’s search and reports a rejected value alongside the field.

For a creation form with a [generated reservation](RECORDS.md), the resolver
uses the authenticated draft identity to add server-reserved values to the rule
context. The create command validates the selection with the same reserved
values. Pickers submit the draft identity and writable inputs.

Catalog changes go through [configuration publication](CONFIGURATION.md). Additions through the custom-option route and the use of pipeline stages as option sources are separate contracts covered by [option runtime](../../app/server/src/mp_crm/options/runtime.py) and [pipelines](PIPELINES.md).
