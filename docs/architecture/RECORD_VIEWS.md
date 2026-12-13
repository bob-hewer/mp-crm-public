# Record Views

A [saved view](QUERY_API_GO.md#saved-views) is a reusable definition for one object. It can supply a typed filter, order and column settings. A view stores no rows, active draft, authorization decision or continuation position. A [layout](LAYOUTS.md) instead describes the controls a renderer needs for an editor.

The [React examples](CLIENT_RUNTIME.md#record-views-and-feedback) show a table, list, kanban and gallery with local data. Flat, grouped and hierarchical rows belong to the list component. Their grouping and drag operations do not change a saved view. The authenticated application has no view manager yet.

## Applying a view

1. Fetch `GET /records/{object}/views` under the browser or integration prefix. The response lists the views available to this actor, creation capabilities and independently versioned personal preferences.
2. Apply the chosen definition to a new [object query](QUERY_API_GO.md#query-one-object) or [live table query](TABLES.md#reading-a-table). Pass the filter and sort terms. Build `fields` from the logical keys needed by this surface. Column width, pinning and visibility belong to the renderer. A saved view ID is not a query or a record selection token.
3. Keep transient search text, related display paths and page position with the request. Start a new traversal after changing the selection or ordering. Use [record selections](RECORDS.md#selecting-and-changing-multiple-records) when acting on all matches.
4. To change only favorites or the default, update the preferences using their own version. To replace a definition, submit the complete definition and its version. A conflict requires a fresh read.

The [access checker](../../mp-backend/internal/postgres/views_access.go) validates the entire saved description, including columns marked hidden and literal references in filters. It can withhold a view after permissions, metadata or the referenced records change. Avoid silently dropping a failed condition and loading a wider result. The [repository tests](../../mp-backend/internal/postgres/views_test.go) cover scope, visibility and concurrent replacement.

## Other projections

Use [presentation queries](GO_PRESENTATION.md) for board columns, calendar sources and dashboard datasets. They share the record query language with tables and return a scope for invalidation. The endpoints have their own request shapes and limits. [Pipeline transitions](GO_PIPELINES.md#read-and-transition-a-card) control moves between pipeline stages. Read [row capabilities](QUERY_API_GO.md#object-catalog-and-row-actions) for controls and apply the appropriate versioned command for each edit.
