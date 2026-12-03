# Layouts

A [layout document](../../app/server/src/mp_crm/presentation/layouts.py) belongs to an object and layout kind, such as a card or create form. It describes widgets, sections and display paths, with geometry and validation owned by the shared layout model. Default layouts are generated from the object definition. Published projections account for available fields and applicable card variants.

The [client layout runtime](../../app/client/src/core/layouts) distinguishes rendering from authoring and uses shared widget contracts, grid geometry and field placement scopes. Layout widgets can read record fields, related projections and embedded views. The configuration editor can preview a draft before publishing the resource.

When introducing a widget, wire its validated document, authorized projection and rendering together. [Record cards](RECORD_CARDS.md) and [record views](RECORD_VIEWS.md) consume layouts in different contexts.
