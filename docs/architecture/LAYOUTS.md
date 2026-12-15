# Layouts

A shared layout is a versioned renderer document for one object. The Go service stores its JSON and the list of local fields it needs. The renderer owns the internal format. The backend makes no assumptions about widget types, coordinate systems, responsive breakpoints or an editing library. An application can introduce a renderer without changing the record schema.

Use the [layout HTTP contract](GO_METADATA.md#editor-layouts) to publish or read a layout. [Saved views](QUERY_API_GO.md#saved-views) are separate resources for reusable list criteria and column choices.

The [card renderer](../../mp-frontend/src/workspace/CardLayout.tsx) uses `compact` for the side panel, `detail` for the full work area and `create` for a new record in either size. Each document has its own version and is shared by the object’s readers who can access every declared field. The layout API provides no personal or role-specific overrides.

If the creation layout returns 404, the draft uses the permitted card layout for the current size. The version for publishing a new creation layout remains zero. Field visibility uses the creation rules throughout the draft. Opening the saved record loads the appropriate card and applies the current row permissions. The starting panel width can come from the workspace or personal `cardWidth` preference within the [card limits](../../mp-frontend/src/ui/card/card-layout.ts). Expansion always uses the full work area.

## Card document

The document is an ordered array of tabs. An optional `start` flag identifies the tab to open first. Otherwise the first tab opens. A link to a comment selects the first tab containing comments when available. Each tab has a title and one or more groups. Optional `sections` specify ordered headings, initial collapse state and one to four columns. Each group belongs to the section at its zero-based `section` index. Existing documents without sections use one unnamed two-column section. Groups within each section follow document order. The grid reduces the column count as the available width falls.

Tabs, sections and groups with an empty title can carry a localized `titleKey`. The renderer recognizes `main`, `details`, `taskOverview` and `taskRecordInfo`. This lets imported headings follow the reader’s language. Editing the heading replaces the key with the text entered by the author.

Each group carries a widget type, title, heading visibility, initial collapse state, width, field style, linear label width in pixels and ordered rows. A widget can span the section, one column or half the available columns rounded up. Field rows contain logical keys. An optional group `settings` map gives individual placements a local caption, style, label width, relative width of one to eight units or display of multiple relations as tags, rows or a table. A related-records widget accepts only relation fields and uses the same [record inputs](../../mp-frontend/src/workspace/RecordInput.tsx) and access hints as ordinary fields. Comments, tasks, files, history and published record-action buttons have no field rows. Action buttons come from the caller’s [current actions](../../mp-frontend/src/workspace/Actions.tsx). Layout data cannot grant permission to execute one.

The [card frame](RECORD_CARDS.md#panel-and-navigation) pins a visible, single short-text title above the scrolling body when it occupies the first row alone in the first full-width field widget of the first tab. The section and widget must be unnamed and expanded. The title still belongs to that row. The title grows from one to two lines and shrinks again as text changes. A longer read-only title wraps even unbroken words and keeps its complete accessible name. The editable control uses the same visibility, edit and validation rules as the other fields. A placement override, a shared row or moving the field elsewhere restores regular rendering at the configured location. Other sections can show the same title as a regular field. Editing any placement uses the same record or draft.

The [decoder](../../mp-frontend/src/workspace/schema.ts) checks that the field list matches the document, each field occurs at most once in a section across all its widgets, each override belongs to that widget and the projection contains every key. It rejects missing sections, invalid widget inputs and multiple initial tabs. An unrecognized document falls back to the permitted fields with a warning and cannot be overwritten by this renderer.

The published field list includes each local dependency once, in first occurrence order. Repeating a field across tabs or sections adds no second value to a record write. Section indices are local to a tab. The editor identifies a placement by tab, group and field while the field key alone identifies the value. This keeps existing documents readable without synthesizing persistent IDs.

## Related tables

The layout dialog adds a to-many field as a related-records widget or changes a placement to `relationView: "table"`. The optional `tables` map holds independent settings for each target object. A polymorphic table shows member labels across types until the reader selects a target.

* `columns` and `widths` give the ordered logical keys and optional pixel widths. Without a saved selection the renderer proposes up to three list fields, starting with the title when available. `expandedColumns` and `expandedWidths` override the corresponding settings in the expanded view. An empty width map restores automatic sizing.
* The [column resolver](../../mp-frontend/src/workspace/useRelationColumns.ts) uses the current target schema. A column can also follow one readable single-target relation to a non-relation field. The editor loads that additional schema on demand. The renderer requests the [prefixed attributes](QUERY_API_GO.md#related-display-fields) for these read-only paths. An unavailable path stays in the layout when other columns are edited. Target keys never enter the source layout's local field list.
* Both views share a base `filter`, `sort` and `totals` keyed by local field. The expanded view offers temporary search and extra conditions. Those conditions narrow the saved filter. Clicking a sortable heading changes the current order without publishing the layout.

The [relation renderer](../../mp-frontend/src/workspace/RecordRelation.tsx) takes membership and labels from the card. The same virtual table serves the embedded and expanded views. By default it shows the projected links in card order, including any restricted labels. A restricted label alone cannot open a record or identify a link to remove.

For filtered or ordered views the [selection](../../mp-frontend/src/workspace/useRelationSelection.tsx) pages through authorized IDs with the same [versioned membership](GO_PRESENTATION.md#totals-for-a-relation-table) and criteria as the totals. The display count then covers all matching readable rows. The picker continues to work with the source membership so changing a filter cannot remove links. A draft displays its proposed members directly until the source is saved.

Additional columns and editable cells require separate authorized reads for navigable rows in the visible window. This bounds requests on long collections, at the cost of extra reads and potentially different observation times. These cells are snapshots. A failed read offers a retry and leaves the link intact.

Open a row for its full card. A pencil opens the common field editor in an eligible scalar, contact or collection cell. The [edit session](../../mp-frontend/src/workspace/useRelationCell.tsx) requires a matching capability and detail version, complete attributes, field permission and applicable record rules. It holds unsaved values outside the virtual cells. The save button submits only that field to the linked record with its own version. Single-value inputs also accept Enter. Escape or cancel discards the edit. A rejected write leaves the correction available. A stale version requires a fresh read before another write.

The shared [table footer](TABLES.md#column-totals) uses [membership metrics](GO_PRESENTATION.md#totals-for-a-relation-table) for saved cards. One request covers all configured operations for the selected target and the confirmed source version. Supplying the visible row IDs or summing the mounted values would produce incomplete totals. The footer follows the same [change notifications](LIVE_UPDATES.md#linked-tables-on-a-saved-card) as the table. The two responses can arrive at different times. Drafts have no committed membership to aggregate.

The placement setting `allowAdd: false` disables membership changes in that presentation. It grants no permissions elsewhere. The [card write path](RECORD_CARDS.md#editing-and-leaving) handles links and creation.

## Editing a card

Administrators turn on a layer of drag targets, resize handles and ellipsis buttons over the displayed card. The layer leaves the original field and widget boxes in place. Dragging swaps compatible placements within a tab. The [placement layer](../../mp-frontend/src/workspace/LayoutLayer.tsx) registers a handle with [dnd-kit](UI_COMPONENTS.md#pointer-drag) on top of each eligible field. The whole rendered field follows the pointer. The destination highlights only if both fields fit the other slot, including relation-only restrictions and uniqueness in both destination sections. Space or Enter picks up and drops a field. The shared keyboard sensor steps through compatible visible slots in display order so different row heights and stage strips do not introduce dead zones. Escape cancels the gesture without changing the local layout.

The handle between fields uses React Resizable for pointer movement. The renderer maps the new width back to the row's relative weights and keeps the remaining weights unchanged. Left and Right adjust by one weight unit. An ellipsis opens [layout options](../../mp-frontend/src/workspace/LayoutDialog.tsx) for ordering, naming, sizing and adding tabs, sections, widgets, rows and fields. Selecting a field already in the current section moves that placement and its settings together. Selecting it in another section creates an independent placement. Moving the only widget out of a section leaves an empty field group for adding new content.

Apply previews changes on the current card. Reset discards this local copy. The administrator can replace the preview with the default layout or a compatible published layout of the other size. Copying keeps the destination version. Publish sends the version captured on entry, the schema revision and the full document. Unpublishing explicitly deletes the observed version and restores the default layout. A conflict preserves the editor contents. Discarding after a failed write fetches the latest saved version before another attempt.

## Loading an editor

1. For a known shared key, request `GET /api/web/records/Invoice/layouts/detail`. The [repository](../../mp-backend/internal/postgres/layout.go) reads the layout and its authorized schema in one record transaction. The response carries no row data.
2. When the client already knows the controls, it can instead request `GET /api/web/records/Invoice/schema?fields=name,amount`. Supply a single comma-separated list of up to 1,000 distinct logical keys. For a [related display path](QUERY_API_GO.md#related-display-fields) use the separate `relatedFields` parameter on the schema and data requests.
3. Build the controls from the [returned descriptors](QUERY_API_GO.md#record-schema-for-editors). The [schema projector](../../mp-backend/internal/postgres/record_schema.go) also follows the readable local inputs of visible programs and rules. For example, an amount required when `paid` is true can bring in the descriptor for `paid` even when its control stays off the form. A private rule remains on the server.
4. Load the [saved card or creation draft](RECORD_CARDS.md#data-for-a-card) separately. Apply its current field values, [rule states](FIELD_VALUES_GO.md#browser-editor) and [link hints](RECORDS.md#relation-labels-and-navigation). A visible control does not guarantee that the current row supplies a value or accepts an edit.

The standalone schema can omit unavailable fields. A shared document cannot be safely pruned when an input becomes inaccessible. In that case the server withholds the layout. After a 404, rebuild from the permitted schema or offer another layout. Never reuse a previous user's copy.

## Publication and caching

The [HTTP adapter](../../mp-backend/internal/api/recordhttp/layout.go) accepts a layout key starting with a lowercase ASCII letter followed by up to 127 ASCII letters or digits. Up to 100 layouts can be stored per object. Creation and replacement require the current catalog revision and an explicit layout version. Deletion requires the saved layout version. These endpoints reject `Idempotency-Key`. After a lost write response, fetch the layout again before deciding whether to repeat the operation.

Revalidate the cache for the current identity and exact request using the [schema or layout ETag](GO_METADATA.md#editor-layouts). A metadata cache hit says nothing about changes to records, linked titles, files or computed values.

The [HTTP tests](../../mp-backend/internal/postgres/editor_http_test.go) exercise a narrow projection, conditional reads and revoked access. The [editor cost test](../../mp-backend/internal/postgres/editor_contract_test.go) covers schema projection independently of the values loaded for a card or table.
