# Layouts

A [layout document](../../app/server/src/mp_crm/presentation/layouts.py) belongs to an object and layout kind, such as a card or create form. It describes widgets, sections and display paths, with geometry and validation owned by the shared layout model. Default layouts are generated from the object definition. Published projections account for available fields and applicable card variants.

The [client layout runtime](../../app/client/src/core/layouts) distinguishes rendering from authoring and uses shared widget contracts, grid geometry and field placement scopes. Layout widgets can read record fields, related projections and embedded views. The configuration editor can preview a draft before publishing the resource.

## Placement engines

Dashboard authoring uses the [GridStack geometry adapter](../../app/client/src/core/analytics/dashboard-placement.ts) for flat grids. Cards keep their existing [placement solver](../../app/client/src/core/layouts/widget-authoring.ts) and [row projection](../../app/client/src/core/layouts/card-layout.ts). The shared `WidgetPlacement` contract lets a grid canvas accept another solver through [`WidgetAuthoringControls.placeWidget`](../../app/client/src/core/layouts/widget-drag-context.ts).

The mobile interface and dashboard areas at most 720 CSS pixels wide show one full-width widget per row in ascending `y`, then `x` order. This projection keeps the saved grid coordinates and widget heights. Widget settings remain available in the projection. The wide grid provides position and size controls. Switching to one column cancels a placement gesture in progress.

| Layout contract | Dashboard authoring | Card authoring |
| --- | --- | --- |
| Collisions, swaps and displacement | GridStack finds space below occupied cells. The adapter locks unaffected widgets and disables packing. It uses GridStack's swap for equal slots and preserves the CRM rule that the first displaced widget can take the vacated position. | The existing solver applies the same vacated-position and downward-displacement rules within the grid canvas. Card rows and sections retain their own placement operations. |
| Snapping and size restrictions | The CRM snaps to 12 columns and controls the allowed heights. The adapter converts document half units to whole GridStack cells, including fractional analytics heights. | The same grid geometry applies where cards use the canvas. Card rows also store their own width units and let field controls grow with their content. |
| Nested widgets and flow-to-grid movement | The adapter receives one flat widget list per operation. | The card document moves nested groups and fields between main, side and tab regions, reconciles rows and preserves placement IDs. These operations remain with card authoring. |
| Document identity and saving | The adapter returns geometry in document order with the original IDs. Each preview uses a disposable GridStack instance. Existing dashboard layouts require no migration. | The existing document owns section, row and widget identity across layout projections. Changes follow the existing draft and publication lifecycle. |

Only explicit authoring invokes a placement solver. Mounting a view or receiving new record or metric data keeps the authored coordinates. The shared pointer lifecycle handles mouse and touch activation and cancellation. The dashboard applies an accepted pointer release or a keyboard move or resize to its draft and persists it through Save. Escape or an outside release discards the gesture preview. Cancel restores the saved dashboard.

The dashboard decision uses a seeded comparison of 6,500 flat move and resize proposals against the existing solver. The [dashboard placement tests](../../app/client/tests/unit/dashboard-placement.test.ts) cover equal and unequal swaps, half-unit heights, retained gaps and coordinate limits. The [dashboard browser scenarios](../../app/client/tests/e2e/kanban-viewport.spec.ts) cover metric refresh, cancellation, keyboard resize and save. [Card authoring tests](../../app/client/tests/unit/widget-authoring.test.ts) cover moving groups between flow and grid regions and preserving nested field IDs.

The approximately 60-line dashboard adapter imports the GridStack 14.0.0 engine. Its isolated minified build with the engine is about 28 KiB, or 8.4 KiB gzip. The application keeps its existing renderer, styles and drag handling.

The version 4 card renderer uses the same pointer lifecycle for section reordering. It scrolls vertically when the pointer reaches the edge of a scrollable surface. Releasing on a section header inserts the source before that section through the record layout authoring controls.

When introducing a widget, wire its validated document, authorized projection and rendering together. [Record cards](RECORD_CARDS.md) and [record views](RECORD_VIEWS.md) consume layouts in different contexts.
