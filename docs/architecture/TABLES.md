# Tables

[Table queries](../../app/server/src/mp_crm/presentation/table_queries.py) combine a view's scope and displayed fields with the authorized record query. Columns can use record values or permitted related paths. Server-side pagination and sorting use validated descriptors. Mini-tables provide an embedded related view with their own layout and scope.

[RecordTable](../../app/client/src/core/records/views/RecordTable.vue) renders field-aware cells, selection and row actions. It uses responsive record cards on smaller screens and viewport management for large tables. Column visibility, ordering, widths and sort can be persisted through [preferences](PREFERENCES.md).

Desktop full, embedded, and expanded tables use one focusable Reka ScrollArea viewport for both axes. It owns native wheel, touch, and keyboard scrolling. Reka detects overflow and handles dragging the overlay thumbs. A sticky anchor keeps the tracks in the viewport's native scroll chain. The latest scroll movement reveals only the tracks for the axes that moved. Hovering reveals a track while scrolling is idle. A held drag keeps its thumb visible. The ScrollArea thumb stops tracking offsets once the viewport settles and resumes when scrolling starts again. Both tracks paint above the cell dividers. The vertical track starts below the sticky header so its resize handles remain reachable at the viewport edge. The table ends an interrupted thumb drag before removing its viewport so pointer capture and browser styles are released. It measures the viewport for column sizing and overlay placement and uses its offsets for edge resizing.

[The shared content virtualizer](../../app/client/src/core/ui/use-virtual-content.ts) uses TanStack Virtual to measure rendered items and select the viewport range with overscan. Rows and kanban cards keep their order and use measured or estimated height placeholders when their contents are outside that range. The existing viewport owns scrolling and native scroll anchoring. The adapter retains the focused item and supports retaining visited items until their keys leave the list. Tables also retain rows with unresolved field drafts, and pass the sticky header height as the start of the row list.

Column reordering uses the [shared pointer adapter](UI_COMPONENTS.md#pointer-drag) with a horizontal threshold. The table keeps the measured column widths during the drag. It determines each threshold from the current preview order and accounts for horizontal scrolling. It owns reordering with Alt+Left or Alt+Right, header focus, resize and sort controls, reduced-motion handling, and preference updates.

For the default view, the server selects relation previews from the published list layout. Caching that layout leaves the page request key stable so reopening the same filtered view can reuse its result. Personal column selections can request specific relation previews. Publishing a list layout refreshes the affected object’s table pages and record widgets, which also include the layout in their responses.

Desktop table cells display field values until the user enters editing with pointer or keyboard. The inline editor is then mounted with the common field draft and mutation lifecycle. A focused editor or unresolved draft stays mounted across viewport changes. Dungeon Master warms registered editor modules for the visible editable columns after the first result paints. Bulk commands bind the target set to the authorized selection contract.

## Global row coloring

The authored list layout under `objects/<key>/layouts/list.json` can carry `tableColoring`. When the property is absent, older definitions supply rules from `ui.recordViews.table.coloring`. An explicit `null` clears those rules. A list document that contains only the appearance setting uses the object's current default columns. Public layout projections omit the authored rules.

The settings endpoint compares the committed configuration revision and publishes the owning list resource through the [configuration archive](CONFIGURATION.md). It updates the UI revision. The record model revision and record versions keep their existing meaning. Both HTTP table pages and live color requests read the committed setting, which lets them use the new color while a prepared UI cache catches up.

The existing [live connection](LIVE_UPDATES.md) signals the affected object. The client can request decorations for up to 100 loaded record IDs. The server applies the current row permissions and field visibility, then returns record IDs, versions, colors and the existing authorized time-dependent decorations. The client updates a decoration only while its record version matches.

A previous binary with a strict list layout parser requires compatible data and configuration from the pre-change backup. Follow the [release rollback policy](../RELEASING.md#migrations-and-version-compatibility) and [backup and recovery procedures](../OPERATIONS.md#backup-and-recovery).
