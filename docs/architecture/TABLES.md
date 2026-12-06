# Tables

[Table queries](../../app/server/src/mp_crm/presentation/table_queries.py) combine a view's scope and displayed fields with the authorized record query. Columns can use record values or permitted related paths. Server-side pagination and sorting use validated descriptors. Mini-tables provide an embedded related view with their own layout and scope.

[RecordTable](../../app/client/src/core/records/views/RecordTable.vue) renders field-aware cells, selection and row actions. It uses responsive record cards on smaller screens and viewport management for large tables. Column visibility, ordering, widths and sort can be persisted through [preferences](PREFERENCES.md).

Desktop full, embedded, and expanded tables use one focusable Reka ScrollArea viewport for both axes. It owns native wheel, touch, and keyboard scrolling. Reka detects overflow and handles dragging the overlay thumbs. A sticky anchor keeps the tracks in the viewport's native scroll chain. The latest scroll movement reveals only the tracks for the axes that moved. Hovering over a track or dragging a thumb also keeps that track visible. Both tracks paint above the cell dividers. The vertical track starts below the sticky header so its resize handles remain reachable at the viewport edge. The table ends an interrupted thumb drag before removing its viewport so pointer capture and browser styles are released. It measures the viewport for column sizing and overlay placement and uses its offsets for visible content and edge resizing.

Inline edits use the common field draft and mutation lifecycle. Bulk commands bind the target set to the authorized selection contract.
