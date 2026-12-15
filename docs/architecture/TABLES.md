# Tables

## Reading a table

The [React table](CLIENT_RUNTIME.md#record-views-and-feedback) displays rows supplied by its host. The [live table](CLIENT_RUNTIME.md#live-records-in-react) requests an authorized window and its total over WebSocket. The first [live page](LIVE_UPDATES.md#live-pages) populates the window. A separate [HTTP query](QUERY_API_GO.md#query-one-object) is useful for a standalone page or count. The client owns column presentation, local interactions and scroll position.

1. When applying a [saved view](RECORD_VIEWS.md), supply its filter and sort explicitly. A live query requires a `fields` array of logical keys for the visible cells and controls. Use `[]` when no direct values are needed. Request [related display values](QUERY_API_GO.md#related-display-fields) separately. Those paths can cross one or two singular relations and cannot be used as editable local columns.
2. Use a [narrow schema](LAYOUTS.md#loading-an-editor) for the columns. For sorting offer supported local attributes only. A compound field can expose several attributes with different permissions. A missing value is distinct from an explicit null. Render each [relation label](RECORDS.md#relation-labels-and-navigation) according to its own `canOpen` decision.
3. Use `nextCursor` for sequential reads. The live table uses the [absolute offset](LIVE_UPDATES.md#switching-windows-and-applying-changes) for scrolling and jumps. A short page with a continuation can mean the byte budget was reached. Base the next window on actual coverage. Changing the filter, search or order starts a fresh traversal. [Query execution](QUERIES.md) describes the server's projection, batching and snapshot boundaries.
4. Use the live total for the scroll extent. An HTTP client can request a count separately when an exact total can wait. For sums, averages or grouped values use [analytics](GO_PRESENTATION.md#dashboard-datasets-and-table-totals) over the complete authorized selection. Summing mounted cells would cover only part of the list.
5. Request [row actions](QUERY_API_GO.md#object-catalog-and-row-actions) for the displayed IDs. For bulk operations choose [explicit versioned items or a selection token](RECORDS.md#selecting-and-changing-multiple-records). A checked page and all matching records have different scopes.

Keep cached pages private to the identity, request, schema and permissions. A change outside the viewport can affect filtering, sort order and totals. Apply [live deltas](LIVE_UPDATES.md#switching-windows-and-applying-changes) even when the source version repeats. A target rename can change a related column. Treat a [notification-only subscription](LIVE_UPDATES.md#change-notifications) as an invalidation and refresh the affected data.

## Rendering the viewport

[RecordTable](../../mp-frontend/src/ui/records/RecordTable.tsx) fills the available width with horizontal separators. It sorts local data by one column or delegates ordering to its host. A server-backed table must order the complete selection before paging. The [virtual viewport](../../mp-frontend/src/ui/records/table-window.ts) uses measured row heights and a sticky header. Both axes share one focusable scroll container and the [common overlay scrollbars](CLIENT_RUNTIME.md#scrolling-and-text-selection). A focused cell can stay mounted outside the visible range while its row remains in the loaded page.

The [live table](../../mp-frontend/src/ui/records/LiveRecordTable.tsx) initializes ordering from `initialSort` and reports subsequent server orders, subscription status and totals to its host. The optional `onRowOpen` handler lets users open a loaded record by clicking its row or pressing Enter on the focused row.

Flat columns use a default width with optional per-field widths. The workspace groups left-pinned columns first and right-pinned columns last, retaining the relative order within each group. The viewport includes both pinned edges in the live projection and computes their sticky offsets from the actual column widths. When the edges would leave less than 40 pixels for scrolling, both edges temporarily scroll with the other columns.

The Columns dialog edits order, visibility, width and pinning. Drag a header or use Alt + Left or Right Arrow to reorder within a pin group. Drag a divider or focus it and use Left or Right Arrow for ten-pixel steps. The personal width lock disables resizing. These column definitions remain temporary until the user saves or updates a [view definition](QUERY_API_GO.md#saved-views).

The [pointer sensor](UI_COMPONENTS.md#pointer-drag) starts sorting columns by position only after drag activation. A click on a sortable title still orders the records. The resize separator handles its own pointer events. The table keeps the source header mounted across horizontal scrolling and translates its visible cells, including the total, by one shared offset. When the source crosses a neighbour's midpoint the neighbour shifts to preview the new order. Keeping the original table structure during the drag prevents the header from separating from its cells and avoids changing the live projection at every pointer move. A drop in the viewport commits one move. Escape or release outside the viewport keeps the old order.

When a byte-limited window ends before the visible range, the table requests a new window at the first visible row. If a page with a continuation fits inside the viewport, explicit previous and next actions take over. Each forward step uses the returned row count, and the table remembers prior offsets for backward navigation. This keeps one live subscription and avoids an endless loop of requests for a page too short to scroll. A new selection or sort resets the offset and page history.

## Row actions

The [workspace table](../../mp-frontend/src/workspace/RecordListRows.tsx) reserves a narrow right-hand column when the object offers deletion or a published process button for individual records. This column stays outside the field projection, sort order and saved column layout. Opening a menu requests [capabilities](QUERY_API_GO.md#object-catalog-and-row-actions) for the loaded window in one batch. Scrolling alone issues no permission queries. Only matching IDs, row versions and catalog revisions enable commands. The server verifies each operation again.

A process command opens the [usual workflow dialog](../../mp-frontend/src/workspace/Actions.tsx) with just the row ID. It uses the same preview and run steps as a card. Moving the row to the trash requires a delete grant, a [dependency preview](RECORDS.md#trash-and-restoration) and explicit confirmation. The command carries the previewed version. The live subscription supplies the new table contents. Only a successful deletion removes that ID from the checked selection.

## Column totals

The Columns dialog also sets a function for each eligible column. [View preferences](../../mp-frontend/src/workspace/record-view-settings.ts) store only the logical field and function per tab. The same choices can be published as workspace defaults. A hidden column retains its choice but contributes no measure. The table rechecks the current schema before requesting totals or publishing settings.

Count reports non-null values of the authorized scalar attribute. The record counter still counts all matching rows. Numeric columns support sum, average, minimum and maximum. A currency amount needs a fixed currency for those four functions. Dates and timestamps support minimum and maximum. The workspace maps the logical column to the value attribute, uses the declared result type of calculated fields and preserves decimal strings when formatting values.

The workspace and [related tables](LAYOUTS.md#related-tables) share the [metric reader and footer formatting](../../mp-frontend/src/workspace/useTableTotals.tsx). Related tables scope their request to a versioned membership. The workspace requests one [metric](GO_PRESENTATION.md#dashboard-datasets-and-table-totals) with the table's search and filter. The limit of 16 configured totals keeps all values in one database snapshot. Paging, ordering and checked rows do not restrict that snapshot. The table and totals are separate reads and can briefly differ during an update. The metric follows the presentation scope for invalidation, including changes outside the mounted rows. A failed refresh removes the values and offers a retry. The footer follows the same horizontal window and pinned offsets as the body without changing the live page offsets.

## Planned workspace table behavior

* Let narrow workspaces use the responsive gallery where appropriate. Preserve unresolved edits even when their rows leave the loaded page. Activate the common field editor on intentional pointer or keyboard entry, preserving text alignment.
* Reuse the [card editing lifecycle](RECORD_CARDS.md#editing-and-leaving) for inline changes. A related display value stays read-only. Reconcile a stale row before submitting further edits.

## Conditional colors

The [color editor](../../mp-frontend/src/workspace/RecordColors.tsx) offers an enum’s option color or up to 16 ordered rules. Each rule references an available saved view by UUID and a shared palette tone. The first matching rule sets the tint. A view’s filter stays in the views API. Applying a color does not apply the view’s filter, sorting or columns to the selection.

The [color plan](../../mp-frontend/src/workspace/record-colors.ts) accepts literal comparisons, membership, null checks and boolean groups on directly readable scalar attributes. Paths, relations, collections, formulas and dynamic operands are unsupported. An unavailable filter or incompatible field disables the plan. The table and Kanban add the required logical fields to their authorized projection when it fits within the 1,000-field limit. Each row or card uses its own values and visibility state. Missing or hidden input leaves the color undecided, including under negation. Case-insensitive substring and prefix comparisons use only ASCII and Russian letters where browser and database case mapping agree. A color never authorizes or filters a record. The current record and live APIs do not evaluate decorations on the server.
