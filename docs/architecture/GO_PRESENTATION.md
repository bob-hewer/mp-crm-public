# Boards, calendars and dashboard data in Go

## Shared selection and invalidation

Use [record queries](QUERY_API_GO.md) for a table, compact list or picker and the [export API](GO_JOBS_API.md) for files. A browser can request the additional projections below with a session, trusted Origin and CSRF header. Each is a POST under `/api/web/presentation`. The [browser contract](../ARCHITECTURE.md#browser-and-integration-api-contracts) includes request and response schemas.

[Presentation](../../mp-backend/internal/core/presentation) narrows the supplied `query` using the table's filter language. [PostgreSQL](../../mp-backend/internal/postgres/presentation.go) builds the same authorized selection as the table. Every column or source in one request uses one serializable snapshot. Invalid criteria fail the request. Never fall back to an unfiltered selection. A draft or candidate selection stays on the picker endpoint.

Request only the necessary logical fields. Board and calendar queries support the [record image options](GO_IMAGES.md#record-images-in-collections). To request identity and version alone, pass `{"fields":[],"includeAvatar":false}` in the query. Calendar mappings add their own fields. Fetch [row actions](QUERY_API_GO.md#object-catalog-and-row-actions) only for the visible IDs that need controls. Match each hint by ID, version and catalog revision. Writes always recheck permissions.

Every read here returns `scope` with catalog `revision`, `acl` revision, `objects` and a committed event `cursor`. Resume [object subscriptions](LIVE_UPDATES.md#go-browser-protocol) after that cursor. Invalidate related pages, counts and widgets when any listed object changes. A row outside the current page can enter the selection. Drop all cached results after an identity, catalog or ACL change, missed updates or reconnect. Refresh time-relative queries when their time context changes.

The scope includes readable sources of virtual calculations used by a projection, filter, sort, group or measure. For example, changing a company's limit can change a sum over purchases without advancing any purchase version. Subscribe to both objects and repeat the aggregate on a change to either. Follow virtual inputs transitively up to a stored value, whose own object reports changes. The server applies the [program visibility rules](CALCULATIONS.md#computed-fields-in-go) before exposing dependency names. A private calculation still returns its independently authorized result. Its undisclosed sources cannot be followed through this scope.

The [React presentation hook](../../mp-frontend/src/workspace/presentation.ts) follows up to four object journals per subscription group, leaving room for other views under the connection limit. Boards, calendars, dashboards and workspace totals also reread their visible HTTP selections every 15 seconds to cover wider dependency sets and time-dependent criteria. [Tables on saved cards](#totals-for-a-relation-table) use change notifications. A revision mismatch invalidates the response. A journal reset reloads the account and CRM queries.

An individual row can be reused across modes under that scope only for the same object, ID, version and field projection. Reusing an entire page also requires identical criteria, sort, position, page size and count request. Include the group predicate or calendar boundaries and mappings when comparing criteria. A column's page and a records widget have the ordinary query page shape. Separate endpoints let the client refresh one widget, source or column independently.

The [root limit](RECORDS.md#root-record-limit) applies across all streams in the request. The default per stream is the smaller of 50 and 200 divided by the number of streams, rounded down. Reduce explicit limits if their sum exceeds 200. Columns and calendar sources also share a 4 MiB page budget. For HTTP 413 narrow the request or load streams separately. An invalid cursor requires restarting that selection.

## Kanban

Send `POST /kanban` with columns in display order. Each entry in `columns` in the response is a table page with its own `total` and optional `nextCursor`. To load more for one column send just that column with `cursor` and the unchanged base query. A null value selects readable empty values. Use the record schema for configured options or a grouped count on the analytics endpoint for observed groups.

```json
{"object":"Deal","groupBy":"phase","columns":[{"value":"new"},{"value":"done"},{"value":null}],"query":{"fields":["name","rank"],"sort":[{"field":"rank"}],"limit":10}}
```

For an ordinary group use `POST /kanban/move`. A sortable field on the card can store manual order. Send the destination value and the new sorting value together, for example `{"object":"Deal","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","version":3,"groupBy":"phase","value":"done","orderField":"rank","order":5}`. Omit both order properties to retain the rank. Equal ranks use the normal ID tie-breaker. For a pipeline stage use the card's `transition-preview` and `transition` operations instead. Include the order change in the transition inputs. The record writer rejects ordinary changes to a pipeline stage.

The [React board](../../mp-frontend/src/workspace/Boards.tsx) groups the table's search and filter by a filterable checkbox or fixed single choice. It reserves one of the 32 columns for empty values. Each column displays its server total and loads more rows independently. Moving between columns keeps the original rank. A pipeline field has ordinary updates disabled. Before moving a card the client checks its current stage, allowed transitions and both revisions, then previews the proposed move. A rejected move leaves the original placement intact. The user can open the card to supply additional values.

A board can add one field reduction per column to the server's row counts. The client resolves the logical field against the reader's schema and requests one grouped analytics dataset for the same search and filter. This avoids separate requests per lane and keeps totals independent of pagination. The two requests share journal subscriptions but can observe different commits. A mismatched access revision or failed reduction suppresses the totals and offers a retry. An empty column has zero sum and count. A missing result for a populated column stays blank.

## Object and global calendars

Send `POST /calendar` with one to sixteen sources. Each source can have an independent filter, projection, limit, count request and continuation. The server orders by start then ID. It merges the requested pages chronologically and returns `items` with a zero-based `source` index, `allDay` and ordinary projected `row`. Map fields from `row.values` using that source's keys. Optional titles and colors remain subject to row-level visibility. The parallel `sources` array contains each total when requested and `nextCursor` when another page exists. To continue, pass that source's cursor in its `query`. Merge the returned page into the visible set by source and record ID.

```json
{"from":"2026-03-08","to":"2026-03-09","timeZone":"America/New_York","sources":[{"object":"Visit","startField":"starts","endField":"ends","titleField":"name","colorField":"color","query":{"includeTotal":true}},{"object":"Holiday","startField":"day","titleField":"name"}]}
```

The local dates define a half-open range. Both mapped endpoints must have the same kind. Calendar `date` values stay unchanged and imply all-day events. For `datetime` the server resolves each day boundary separately in the requested IANA zone. A repeated midnight uses its first occurrence and a skipped midnight starts at the transition. A spring weekend can therefore have a 23-hour Sunday. An interval overlaps if it has positive duration, starts before the upper bound and ends after the lower bound. A missing end represents a point selected by its start. Sort and filter permissions must cover the selected start field. End values used for overlap need filter access.

Use `POST /calendar/move` to drag or resize. Send the complete target interval in the [field value format](FIELD_VALUES_GO.md), preserving dates or explicit offset timestamps. End is exclusive and must follow start. For a point omit both end properties.

```json
{"object":"Visit","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","version":3,"startField":"starts","start":"2026-03-08T09:00:00-04:00","endField":"ends","end":"2026-03-08T10:30:00-04:00"}
```

Both move requests require `Idempotency-Key`. The adapter maps the command inside the pinned [record transaction](RECORDS.md) and returns the saved row. Retry a lost reply with the same body and key. Preserve pending edits on validation failure. On a version conflict reload the record before submitting a revised command with a new key.

## Dashboard datasets and table totals

The [dashboard](../../mp-frontend/src/workspace/Dashboard.tsx) opens from Home in the CRM menu. The active tab menu starts personal customization or, for administrators, editing of the shared default. The editor uses Shell tabs and React Grid Layout with twelve columns. Drag a widget by its title and resize it from its corner. Use the tab menu for new widgets and the widget menu to expand, edit or remove one. At widths up to 720 CSS pixels the page stacks widgets in reading order and preserves desktop coordinates. Saving writes one [workspace preference](PREFERENCES.md). Cancel returns to the saved document.

Each widget selects an accessible object, optional search and filter, and a measure, grouped chart, summary table, record fields or activity feed. Recharts renders line, vertical or horizontal bar and donut charts. Clicking a measure or legend item opens the exact server selection. The dashboard shares subscriptions across the active tab and periodically refreshes additional sources. Failure of an individual dataset leaves the other widgets available.

Send `POST /analytics` per widget. Use `query.filter` or `query.filterText` and `query.search` to restrict the entire dataset. Counts and reductions operate in SQL over all active matches before pagination.

The [summary table](../../mp-frontend/src/workspace/DashboardSummary.tsx) is available in widgets and in the Analytics tab settings. Its ordered grouping fields and measures use one dataset. The client renders each measure with its own unit or date format, so different scales can share a row. It validates the saved selection against the current schema before querying. A missing field or unexpected result width prevents display. Selecting a row opens the server's exact drilldown.

The React analytics view shows a count for the selection or a bar for each group. A numeric measure adds its sum and average. Currency measures require a fixed currency in this view. Selecting a result requests a records page with the server's drilldown predicate. The client never reconstructs that predicate from the displayed label.

```json
{"kind":"chart","object":"Deal","query":{"filterText":"rank > 0"},"groupBy":["phase"],"measures":[{"op":"count"},{"op":"sum","field":"price"},{"op":"avg","field":"price"}]}
```

* `metric` returns one group without keys. A table can request totals separately from its row page.
* `chart` groups by one to four direct scalar attributes. Each group contains `keys` and `values` in request order and a `drilldown` query. Set the desired `fields` and submit that query to the object's table endpoint. It retains the original search and predicate together with the group's exact values, including nulls. More than 200 groups returns 413 to avoid displaying partial totals.
* `records` returns a `records` page, using an explicit field list and the usual row cursor.
* `activity` returns `activity.items` with time and minimal change events for currently matching active rows. Both `read` and `read_feed` must cover each card. Send the returned `nextBefore` as top-level `before` to continue backwards. Use [card history](GO_HISTORY.md) for authorized values and actor details.

Up to sixteen measures can share a query. `count` counts matching rows, or present authorized values when given a field. Other measures follow the [expression reductions](QUERY_FILTERS_GO.md#functions-and-aggregation). `sum` and `avg` take numbers, `min` and `max` also take dates and timestamps. Numeric reductions return exact decimal strings, counts return integers. Unfixed currency amounts require grouping by the corresponding currency attribute. A group key outside a row's read scope excludes the row from the chart. An inaccessible measure input contributes nothing to that measure and leaves independent counts intact. A field unavailable in every scope fails the request. The server rechecks all grants on subsequent pages and drilldowns.

The [analytics compiler](../../mp-backend/internal/postgres/presentation_analytics.go) projects each group or measure attribute once per query. A measure can reuse a group key because its read scope already restricts row membership. Other measures share the same masked input for that attribute. Each Rollup still reduces its own collection independently.

PostgreSQL can inline a projected value at each use. When a virtual input feeds multiple reductions, serves as both key and measure, or supplies both the sum and count for [exact averaging](QUERY_FILTERS_GO.md#functions-and-aggregation), the compiler materializes the filtered projection in a common table expression. This trades temporary storage for a single evaluation per matching row. Queries over stored columns or single-use virtual inputs leave the projection available for inlining.

### Totals for a relation table

For a table inside a saved card, send `membersOf` with both the `records` page and its `metric`. Identify the source card by its object, ID and current version and supply its logical relation field. The dataset's `object` selects one declared target type. When a polymorphic table switches types, restart the selection with the new type's columns and measures.

Use the [ordinary table criteria](QUERY_API_GO.md) for the page. A client that already has the card's labels can request just the matching IDs and versions in server order.

```json
{"kind":"records","object":"Item","membersOf":{"object":"Order","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","version":3,"field":"items"},"query":{"fields":[],"includeAvatar":false,"includeTotal":true,"filterText":"amount > 0","sort":[{"field":"amount","desc":true}],"limit":200}}
```

The response contains `scope` and a `records` page. Each entry in `records.items` has `id`, `version` and `values`, which is empty for the projection above. `records.total` counts all matches when requested. While `records.nextCursor` is present, pass it as `query.cursor` with the same `membersOf`, criteria, projection and sort. A cursor from another relation, card, version or unrestricted query is invalid. The server checks authorization on every page.

Request `includeTotal` on the first page only. The count covers the entire selection before the cursor is applied. Sending `includeTotal: false` on continuations preserves cursor validity and avoids repeating the full count. The client keeps the first page's count, including zero, until it refreshes the selection. It discards pages with inconsistent access revisions.

Send the same filter and search for the metric. Omit the projection, ordering and pagination.

```json
{"kind":"metric","object":"Item","membersOf":{"object":"Order","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","version":3,"field":"items"},"query":{"filterText":"amount > 0"},"measures":[{"op":"count"},{"op":"sum","field":"amount"}]}
```

The server checks read access to the active card, the plural field and its identity attributes, including the target type for a polymorphic field. A changed card version returns 409. Reload the card and restart the selection. Only saved membership is available. Each request uses its own snapshot, so changes to a target can invalidate both rows and totals independently of the card version.

PostgreSQL restricts the normal authorized target selection to stored members using the [relation binding](../../mp-backend/internal/postgres/records_read.go). This covers direct and inverse relations without loading a list of IDs into the browser or limiting the aggregate to the current page. Target search and filters further narrow that selection. Deleted and unreadable targets contribute nothing, even when the card shows their labels. The ordinary measure limits, field visibility and exact result types apply.

The metric response contains one group, for example `{"keys":[],"values":[2,"12.34"]}`. It omits `drilldown` because the ordinary record query cannot replay the membership constraint. The `scope` includes both source and target objects so a change to either invalidates the selection.

The [card socket](LIVE_UPDATES.md#linked-tables-on-a-saved-card) handles source and member changes. The [subscription group](../../mp-frontend/src/workspace/DatasetSubscriptions.tsx) shares journals for additional objects listed by the selection and metric, such as a rate used in a calculation. This avoids periodically fetching every loaded page of every open table. A change can still require rebuilding the cursor chain from the first page. For changes outside the four additional journals, private inputs or criteria that change with time alone, refocus or reopen the card to request a fresh snapshot.
