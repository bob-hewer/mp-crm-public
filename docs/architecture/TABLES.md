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

When a byte-limited window ends before the visible range, the table requests a new window at the first visible row. If a page with a continuation fits inside the viewport, explicit previous and next actions take over. Each forward step uses the returned row count, and the table remembers prior offsets for backward navigation. This keeps one live subscription and avoids an endless loop of requests for a page too short to scroll. A new selection or sort resets the offset and page history.

## Planned React behavior

* Let narrow workspaces use the responsive gallery where appropriate. Preserve unresolved edits even when their rows leave the loaded page. Activate the common field editor on intentional pointer or keyboard entry, preserving text alignment.
* Keep measured column widths during a drag. Use current preview order and horizontal scroll offsets for hit testing. Preserve header focus, keyboard reordering with Alt+Left or Alt+Right, resizing, sorting and reduced-motion behavior. Store column order, visibility, pinning and widths through the [saved view definition](QUERY_API_GO.md#saved-views) when the user chooses to save them.
* Reuse the [card editing lifecycle](RECORD_CARDS.md#editing-and-leaving) for inline changes. A related display value stays read-only. Reconcile a stale row before submitting further edits.

## Global row coloring

Conditional row coloring remains a presentation design. The current record query and live protocol expose no request for evaluating row decorations. A future implementation should keep private conditions on the server, authorize each requested row and bind decorations to the returned record ID and version. Discard stale decorations and refresh on changes to the underlying rules or inputs. Keep visual preferences independent of record versions.
