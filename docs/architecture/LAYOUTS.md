# Layouts

A shared layout is a versioned renderer document for one object. The Go service stores its JSON and the list of local fields it needs. The renderer owns the internal format. The backend makes no assumptions about widget types, coordinate systems, responsive breakpoints or an editing library. An application can introduce a renderer without changing the record schema.

Use the [layout HTTP contract](GO_METADATA.md#editor-layouts) to publish or read a layout. [Saved views](QUERY_API_GO.md#saved-views) are separate resources for reusable list criteria and column choices.

The [React field components](CLIENT_RUNTIME.md#crm-fields) support tiled fields and linear groups with a shared label width. The examples supply those settings directly. Loading a published layout and editing its structure still require a host screen.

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
