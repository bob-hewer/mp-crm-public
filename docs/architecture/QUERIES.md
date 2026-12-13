# Queries

## Go record queries

The [HTTP contract](QUERY_API_GO.md) covers browser sessions and versioned API keys. The [shared request types](../../mp-backend/internal/core/records/query.go) describe selection, ordering and results. The [repository](../../mp-backend/internal/postgres/records_query.go) resolves each request inside one record transaction. It uses the published catalog and current membership that also govern detail reads and writes. The table client does not supply SQL identifiers, trusted permissions or precomputed row IDs.

### Selection and projection

1. Check the credential, read scope and object grant. Start with the same object identity, active lifecycle and row scope predicates as the existing list. The [shared reader](../../mp-backend/internal/postgres/records_read.go) also serves detail reads, graph previews and exports by explicit IDs. Those paths keep their ordering and warning contracts.
2. Resolve requested logical fields against that revision. Reject duplicate, unknown or unreadable keys. Select only the requested physical columns. Collect relation endpoints by field and load labels in batches for permitted rows. The projector applies row-specific attribute grants when materializing the response. A caller may use an authorized scalar for ordering or filtering without requesting its value for display.
3. Compile the [filter](QUERY_FILTERS_GO.md) and optional title match into bound PostgreSQL predicates. The storage adapter follows the existing pgx selection and scope helpers. Using the same helpers keeps scope checks consistent when switching between an ID list and a query. Literal substring matching uses PostgreSQL lowercasing and strpos. Wildcards have no special meaning. Broad substring searches and full counts can still scan many rows.
4. If requested, count the matching set before applying the page boundary. This separate statement uses the same snapshot as the page and works even when no rows remain after the cursor. A count-only request skips projection and relation loading. A later deferred count observes a new snapshot.

Global search validates the credential once, enumerates allowed objects in key order and stops when the shared limit is filled. Each eligible object uses its own title definition and scoped selection. The browser sends one request. The number of database reads can still grow with the number of eligible objects. A disabled search setting or an unavailable title excludes the object from global results.

### Related values and cache lifetime

The [link reader](../../mp-backend/internal/postgres/records_page_links.go) groups up to 32 endpoints in one membership query, using only each endpoint's permitted source rows. It deduplicates targets by object and ID for label and image reads within that chunk. Each source row still receives its own attribute permissions.

The [display projection](../../mp-backend/internal/postgres/related_display.go) binds [requested paths](QUERY_API_GO.md#related-display-fields) once against the transaction's catalog and caller. For each of at most two steps, it batches target IDs and required fields by type. The ordinary reader checks target row scope and attribute visibility again. Stored formulas, lookups and rollups use their stored results. Virtual fields use the same read expressions as local fields.

Cache the selected schema privately under its [validator](GO_METADATA.md#editor-layouts). Discard projected labels, decisions about individual rows and joined values with the request. A changed target, membership or definition can change a display value while the root version and draft revision stay the same. Never key a shared value cache by that version or revision alone.

### Source values and drafts

The [query input resolver](../../mp-backend/internal/postgres/query_source.go) keeps the candidate and the open card distinct. It resolves a saved card through the ordinary authorized record reader. Only the Browser API accepts a creation draft as a query source. Its HTTP adapter fetches the private snapshot using the authenticated identity and checks the requested revision. The working graph can include new related nodes and references to existing records. Existing records supply their current stored values under the query transaction. The public API accepts a saved card as a source. The graph supplies the effective link and field values, including explicit clears. All source reads check permissions. The resolver binds a source value once per path as a typed parameter shared by all candidates.

For [relation candidates](QUERY_API_GO.md#relation-candidates), the same input resolver feeds pre-bound field conditions and any ad hoc filter. Each condition keeps the subject defined at its own endpoint. The SQL compiler reverses the binding of the two operands when the condition belongs to the opposite endpoint. Scalar inputs, collection membership and function arguments follow the same direction. A one-to-one picker excludes choices occupied by another active record. Changing a draft selection neither reserves the new choice nor releases someone else's link. When creating a replacement permit from the vehicle, submit the new permit together with the vehicle's inverse assignment in one [graph save](RECORDS.md#saving-a-draft-graph). An invalid replacement leaves the old permit attached. The database enforces uniqueness at commit.

Reading a source never saves it or changes related rows. Draft identities remain private and do not enter ordinary lists or counts. Changes to stored dependencies can affect a new request with the same draft revision. A value typed locally but never submitted to the server is absent from the server snapshot. An interactive client needs the same expression semantics over its local values and must reconcile with the server when a revision is accepted. Browser-side evaluation and delivery of changed dependencies are separate work.

### Continuation and concurrent changes

The [order builder](../../mp-backend/internal/postgres/query_order.go) uses a lexicographic seek predicate. With descending rank followed by ascending name, a later row has a smaller rank, or the same rank and a later name, or equal keys and a larger ID. Each nullable component places null last. A null boundary can only tie at that component. A value hidden on a particular row behaves like a null for ordering. The same guarded SQL expression supplies the sort key and the cursor value.

The cursor carries the last emitted ID and nullable sort values in PostgreSQL text form. Its checksum binds the position to the catalog digest, caller, object, selected fields, candidate endpoint, source identity and draft revision, filters, search and order. The server accepts a different page size or total preference. The checksum detects accidental changes. It provides neither confidentiality nor authorization. Treat cursors like returned data and keep them out of logs. Each page rechecks all current grants. Deleting the boundary row does not invalidate its position. Concurrent inserts and edits can change later pages. For a reproducible extraction, use a workflow with an explicit snapshot policy. Interactive cursors do not pin transactions across requests.

### Cost and resource ownership

Projection loads at most 100 rows plus one lookahead per query. When the selected components suggest large payloads such as long text, rich text, string arrays or attachments, the reader starts with a small sample. It uses the mean serialized size of each completed chunk and the remaining byte budget to choose the next chunk. The hint affects work only. Mixed row widths and large linked collections can still cause speculative reads. The byte limit applies to encoded rows and does not bound PostgreSQL work, temporary decoded values or process memory.

For a final chunk of simple scalar rows, a conservative upper bound that allows for JSON escaping can establish that all rows fit without encoding them twice. Complex values, warnings or an inconclusive bound fall back to counting bytes with the JSON encoder. Scalar text, decimal and integer columns bypass per-cell JSON decoding. Integer digits retain exact numeric representation through the shared safe-range check. Collections keep their structured decoder.

A byte-limited page can stop before the requested row count. Follow the [returned cursor](QUERY_API_GO.md#query-one-object) even for a short page. It points to the last row delivered. Do not skip records based on the number requested or assume a short response means the end of the list.

A detail batch shares one [rule input cache](../../mp-backend/internal/postgres/rule_inputs.go) within the transaction. Each relation step loads memberships for known anchors together and groups missing target values by object. A target that cannot be read suppresses the dependent hint for that root only. The reader checks actual active membership because the list of display labels may have been filtered. [Export pages](GO_JOBS_API.md#bulk-imports-and-exports) omit editor hints.

The request context reaches pgx for cancellation. The transaction ends before the HTTP adapter writes the bounded page, including NDJSON. This avoids holding a pooled connection while a slow client drains the response. The final stream frame establishes page completion. See the [wide-query workload](../TESTING.md#wide-record-query-measurements-in-go) for reproducible measurements and their limits.

## Python and Vue release

A [record query plan](../../app/server/src/mp_crm/records/query.py) binds an object and its authorized selection, typed filters, search fields and sort definition. Server-side query services compile predicates and permission scope into the selection before reading rows. The general record query validates limits between 1 and 100 and a nonnegative offset. Explicit sorting requires an active sortable scalar field.

The [query service](../../app/server/src/mp_crm/core/access/record_queries.py) owns record queries, counts, selections and labels. These operations need the same authorization scope to keep list contents, counts and bulk actions coherent. Filter and relation dependencies affect visibility even where a field is omitted from the response.

The [reader](../../app/server/src/mp_crm/records/reader.py) distinguishes stored projections from virtual outputs. Hydration is requested for specific fields and relations. Consumers use the query contract for tables, other views and record export to preserve field visibility and pagination semantics.

A condition operand stores its expression as `{"$expr": "source"}` for the
legacy language or `{"$expr": {"source": "source", "version": 2}}` for the
new arithmetic profile. The server validates version 2 before producing
SQL. The initial subset covers bounded integer arithmetic with addition,
subtraction and multiplication, text concatenation, equality, booleans,
conditionals, absolute value and coalescing for integer, short text and
boolean fields. Unsupported operations such as division are rejected during
validation. Both versions use the same permission scope and derive dependencies
from the parsed tree. A versioned filter remains editable in the condition
builder with its version retained.
