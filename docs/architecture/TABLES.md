# Tables

## Reading a table

The Go API supplies authorized pages. A desktop list, an embedded table and a compact mobile view can use the same [record query](QUERY_API_GO.md#query-one-object). The browser sends `POST /api/web/records/{object}/query`. The client owns the displayed columns, local interactions and scroll position.

1. Resolve the [saved view](RECORD_VIEWS.md). Use its filter and sort explicitly. Request the logical `fields` needed by the visible cells and controls. Omission requests all readable fields. Request [related display values](QUERY_API_GO.md#related-display-fields) separately. Those paths can cross one or two singular relations and cannot be used as editable local columns.
2. Use a [narrow schema](LAYOUTS.md#loading-an-editor) for the columns. For sorting offer supported local attributes only. A compound field can expose several attributes with different permissions. A missing value is distinct from an explicit null. Render each [relation label](RECORDS.md#relation-labels-and-navigation) according to its own `canOpen` decision.
3. Follow `nextCursor` even when fewer rows than requested arrive. An encoded page can reach the byte budget before the row limit. Changing selection or ordering starts a fresh traversal. [Query execution](QUERIES.md) describes the server's projection, batching and snapshot boundaries.
4. Request counts separately when an exact total can wait. For sums, averages or grouped values use [analytics](GO_PRESENTATION.md#dashboard-datasets-and-table-totals) over the complete authorized selection. Summing mounted cells would cover only part of the list.
5. Request [row actions](QUERY_API_GO.md#object-catalog-and-row-actions) for the displayed IDs. For bulk operations choose [explicit versioned items or a selection token](RECORDS.md#selecting-and-changing-multiple-records). A checked page and all matching records have different scopes.

Keep cached pages private to the identity, request, schema and permissions. A [live change](LIVE_UPDATES.md#go-browser-protocol) outside the viewport can affect filtering, sort order and totals. A changed target can invalidate related columns even when the displayed source has the same version. Refresh affected data after missed updates or a permission change.

## Planned React behavior

The [client libraries](CLIENT_RUNTIME.md#libraries-available-to-features) include TanStack Table for column and row state, TanStack Virtual for viewport rendering and dnd-kit for reordering. The following interaction targets are separate from the implemented server contract.

* Fill the available width without side borders. Use responsive cards in narrow workspaces. Keep a single focusable viewport for both axes with wheel, touch and keyboard scrolling. Overlay scrollbars without reserving layout space. Reveal the moving axes on scroll, keep an active thumb visible during dragging and hide them around five seconds after scrolling stops. Keep the vertical track below the sticky header and release pointer capture on unmount.
* Use stable row identities, measured heights and overscan. Account for the sticky header when positioning virtual rows. Keep focused cells and unresolved edits mounted across viewport changes. Activate the common field editor on intentional pointer or keyboard entry, preserving text alignment.
* Keep measured column widths during a drag. Use current preview order and horizontal scroll offsets for hit testing. Preserve header focus, keyboard reordering with Alt+Left or Alt+Right, resizing, sorting and reduced-motion behavior. Store column order, visibility, pinning and widths through the [saved view definition](QUERY_API_GO.md#saved-views) when the user chooses to save them.
* Reuse the [card editing lifecycle](RECORD_CARDS.md#editing-and-leaving) for inline changes. A related display value stays read-only. Reconcile a stale row before submitting further edits.

## Global row coloring

Conditional row coloring remains a presentation design. The current record query and live protocol expose no request for evaluating row decorations. A future implementation should keep private conditions on the server, authorize each requested row and bind decorations to the returned record ID and version. Discard stale decorations and refresh on changes to the underlying rules or inputs. Keep visual preferences independent of record versions.
