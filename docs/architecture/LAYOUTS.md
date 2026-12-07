# Layouts

A [layout document](../../app/server/src/mp_crm/presentation/layouts.py) belongs to an object and layout kind, such as a card or create form. It describes widgets, sections and display paths, with geometry and validation owned by the shared layout model. Default layouts are generated from the object definition. Published projections account for available fields and applicable card variants.

The [client layout runtime](../../app/client/src/core/layouts) distinguishes rendering from authoring and uses shared widget contracts, grid geometry and field placement scopes. Layout widgets can read record fields, related projections and embedded views. The configuration editor can preview a draft before publishing the resource.

Dashboard authoring resolves placements through the [GridStack geometry adapter](../../app/client/src/core/analytics/dashboard-placement.ts). The dashboard document owns positions and sizes in half units. GridStack receives a temporary copy in whole cells for each proposed placement. The first displaced widget can occupy the vacated position, and unaffected widgets retain their authored coordinates. The shared pointer drag lifecycle handles activation and cancellation for dashboard moves and resizes. The layout previews placement locally and updates the dashboard draft when the owning pointer releases over the destination.

The version 4 card renderer uses the same pointer lifecycle for section reordering. It scrolls vertically when the pointer reaches the edge of a scrollable surface. Releasing on a section header inserts the source before that section through the record layout authoring controls.

When introducing a widget, wire its validated document, authorized projection and rendering together. [Record cards](RECORD_CARDS.md) and [record views](RECORD_VIEWS.md) consume layouts in different contexts.
