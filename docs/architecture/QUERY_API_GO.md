# Reading CRM records over HTTP

A table needs a specific set of columns, a stable sort and the option to defer counting. Use a **query** for this, including when a filter only needs a count. Use **search** for a single list of title matches across objects. The original [GET collection](RECORDS.md#go-record-api) keeps its ID order and limit/offset format for existing clients. The new read operations use POST so clients can send typed predicates and long continuation tokens in a JSON body.

## Endpoints and credentials

| Browser | Integration | Result |
| --- | --- | --- |
| `POST /api/web/records/{object}/query` | `POST /api/v1/records/{object}/query` | A page or a count for one published object |
| `POST /api/web/search` | `POST /api/v1/search` | A bounded list of title matches across visible objects |

* The browser sends the session cookie, a trusted Origin (or same-origin Referer) and `X-CSRF-Token` from the session. All browser POSTs require this check, including reads. The browser API rejects Authorization headers.
* The integration sends `Authorization: Bearer <key>` with the `records:read` scope. The credential identifies its own API user. Browser cookies grant no access here.
* Both adapters pass the authenticated identity to the same repository. [Object, row and attribute grants](ACL.md#go-record-api) apply on every call, including calls with a valid cursor. Hiding a column in a table is independent of permission to read it.
* Send one UTF-8 JSON object with `Content-Type: application/json`, up to 1 MiB. Omit query parameters and Idempotency-Key. Property names are case-sensitive. Duplicate names, null options, unknown properties and trailing documents are rejected.

The [v1 OpenAPI contract](../../mp-backend/internal/api/v1/openapi.json) defines the shared request and success schemas. The [browser generator](../ARCHITECTURE.md#browser-and-integration-api-contracts) uses these schemas and supplies the browser authentication and error contracts. Update both route tests and regenerate the browser description when adding a shared operation.

## Query one object

For an object named Invoice with a text title and an integer rank, send this body to either query route with `Invoice` as the object key.

```json
{
  "fields": ["name"],
  "filter": {"field":"rank","op":"gte","value":2},
  "sort": [{"field":"rank","desc":true}],
  "limit": 1,
  "includeTotal": true
}
```

A JSON response can look like this. The example uses a placeholder cursor. Copy the actual value returned by the server into the next request's `cursor` property.

```json
{
  "items": [
    {"id":"439d64f1-2432-4453-a3ba-911d5c9ca0cc","version":3,"values":{"name":"Invoice 42"}}
  ],
  "nextCursor":"<continuation>",
  "total":12
}
```

| Request member | Meaning |
| --- | --- |
| `fields` | Up to 1,000 distinct logical field keys. Omission requests all readable fields. An empty array keeps ID and version with empty values. A compound field can produce several [wire attributes](FIELD_VALUES_GO.md). Access is checked for each row and attribute. |
| `source` | Identify the open record or private draft when the filter references values on that card. Omit for a filter using only candidate values and literals. |
| `filter`, `filterText` | Supply at most one. A [typed filter or its text form](QUERY_FILTERS_GO.md) restricts the selection before counting and paging. In the example, `"filterText":"rank >= 2"` expresses the same predicate. |
| `search` | Literal, case-insensitive title substring of 1–256 Unicode code points. Whitespace alone and U+0000 are invalid. Percent and underscore are ordinary characters. When combined with a filter, both must match. |
| `sort` | Up to five distinct stored scalar attribute keys. Each entry requires `field`, with optional `desc` defaulting to false. Missing and inaccessible values sort last in both directions. Ascending ID breaks ties and is the default order. |
| `limit` | Integer 1–1,000, default 50. The sum of encoded JSON row sizes is capped at 4 MiB. The page may end earlier than the requested limit. |
| `cursor` | Continuation token, up to 64 KiB. Omit for the first page. Keep the same caller, object, selection, filter, search and sort. The limit and total preference may change. |
| `includeTotal` | Boolean, default false. Requests an additional count of all matches before applying the cursor. |
| `countOnly` | Boolean, default false. Omit the cursor. Returns an empty array and the total without fetching the rows. |

For a deferred count send `{"filterText":"rank >= 2","countOnly":true}`. The example would return `{"items":[],"total":12}` if the selection has not changed. Omitting both count flags avoids a full count while scrolling.

Follow `nextCursor` until absent, even on a short page. Restart from the beginning after changing the query or catalog. A cursor represents a position in the current ordering. Concurrent edits can move rows across that boundary between requests. Refresh by ID and version when reconciling changes. Separate page requests do not provide a frozen export snapshot.

## Filter candidates using the open card

A relation picker on an order can offer warehouses in the customer's region. The browser sends the order identity and the path to compare. The server reads the value under the caller's permissions. The same operation works for an integration.

For example, send the following to `POST /api/web/records/Warehouse/query` or `POST /api/v1/records/Warehouse/query`. This example assumes that the Order object links to a company, the company links to a region, and both region codes have the same scalar type.

```json
{
  "source": {
    "object": "Order",
    "id": "439d64f1-2432-4453-a3ba-911d5c9ca0cc",
    "draftRevision": 3
  },
  "fields": ["name"],
  "filter": {
    "field": "regionCode",
    "op": "eq",
    "value": {"source":"company.region.code"}
  }
}
```

* For a **stored record**, send just `object` and `id`. For a **draft**, use its ID and include its positive `draftRevision`. Only the owner's server-side draft supplies pending values. The [draft read](../../mp-backend/internal/postgres/records_draft_read.go) also rechecks creation rights for new nodes and read access to existing nodes. An integration using a draft needs both `records:read` and `records:write`. A client cannot inject a draft graph or an arbitrary values map into the query. A query does not save the draft.
* The left side refers to each candidate warehouse. On the right, `{"source":"company.region.code"}` starts at the order, while `{"field":"company.region.code"}` would start at each warehouse. The text form of the example is `regionCode = $source.company.region.code`. Supply the top-level source only when the expression uses it.
* For a collection of eligible codes, use `{"field":"regionCode","op":"oneOf","value":{"source":"eligibleCodes"}}`. A literal array such as `["north","west"]` or a candidate field such as `{"field":"allowedCodes"}` can also supply the collection. Use `notOneOf` to exclude members. For a collection on the left, `contains` or `notContains` tests one member. See [filter semantics and limits](QUERY_FILTERS_GO.md).
* Changing the draft revision changes the query. Restart paging with the new source after a card edit. A stale revision or a conflict with an existing related record returns HTTP 409. Reload the draft and reconcile conflicts before retrying. Another user's draft returns HTTP 404.

## Compare numeric expressions and continue a page

A picker can list line items whose extended price exceeds the remaining budget on an open card. Use `POST /api/web/records/LineItem/query` or `POST /api/v1/records/LineItem/query` with the same JSON body. Suppose the private draft has a limit of 8. The candidate Alpha has quantity 2, price 5.25 and used amount 1. Its extended price of 10.50 exceeds the remaining 7. Only the name is needed for display.

```json
{
  "source": {"object":"LineItem","id":"439d64f1-2432-4453-a3ba-911d5c9ca0cc","draftRevision":3},
  "fields": ["name"],
  "filter": {"expr":"qty * price","op":"gt","value":{"expr":"$source.limit - used"}},
  "sort": [{"field":"name"}],
  "limit": 1,
  "includeTotal": true
}
```

Here `used` is read from the candidate and `$source.limit` from the draft. The server evaluates the condition without adding the inputs or result to the returned columns. The response is an ordinary query page.

```json
{
  "items": [{"id":"2d2b9611-8939-42f3-8717-92ca44cf6610","version":1,"values":{"name":"Alpha"}}],
  "nextCursor":"<continuation>",
  "total":2
}
```

For the next page, send the original selection with `cursor` set to the exact `nextCursor` string. The placeholders below stand for that same string. Treat it as opaque. The second request omits `includeTotal` to avoid counting the same selection again.

```json
{
  "source": {"object":"LineItem","id":"439d64f1-2432-4453-a3ba-911d5c9ca0cc","draftRevision":3},
  "fields": ["name"],
  "filter": {"expr":"qty * price","op":"gt","value":{"expr":"$source.limit - used"}},
  "sort": [{"field":"name"}],
  "limit": 1,
  "cursor":"<continuation>"
}
```

The absence of `nextCursor` ends pagination. An omitted `total` means the server did not return a count for this page.

```json
{
  "items": [{"id":"d93bc9e2-7f2c-46c8-ae0c-15118f52961a","version":1,"values":{"name":"Beta"}}]
}
```

A filter editor can also use an expression on just one side. Use `{"expr":"qty * price","op":"gte","value":"10.50"}` for a fixed threshold. Use `{"field":"used","op":"gt","value":{"expr":"$source.limit - qty * price"}}` for a plain field on the left. The latter is a different query even if it happens to select the same rows. Drop the previous cursor on any expression edit. The [filter language](QUERY_FILTERS_GO.md) defines allowed arithmetic, type checks and evaluation limits.

For a scrolling client, keep pages and counts under the current identity, catalog revision, object, source (including draft revision), projection, condition, search and sort. Cancel superseded requests and discard late responses that belong to an earlier selection. When the draft or selection changes, reset the cursor and request the first page. Keep pending card edits independent of the list.

## Stream one page

The default representation is JSON. To receive newline-delimited frames, send the single header `Accept: application/x-ndjson` on an object query. The server first obtains the bounded page and releases the database connection. This allows a slow reader to consume rows incrementally without keeping a transaction open.

```jsonl
{"type":"item","item":{"id":"439d64f1-2432-4453-a3ba-911d5c9ca0cc","version":3,"values":{"name":"Invoice 42"}}}
{"type":"end","nextCursor":"<continuation>","total":12}
```

An empty page still has an end frame. Only advance after receiving that frame. Failures before writing a successful response use the ordinary HTTP error envelope. After streaming starts, the server can send `{"type":"error","code":"QUERY_STREAM_FAILED"}` if the connection still works. A disconnect or any missing end frame leaves the page incomplete. Discard that page and retry from its original cursor.

## Global search

Send `{"search":"invoice","limit":5}` to either search route. Only `search` (required, same rules as above) and `limit` (1–100, default 20) are accepted. The limit applies across all objects. Results are ordered by object key and then ID. Objects without a searchable, permitted title are skipped. The response includes only the title projection, ID and version. Fetch the record separately to open it.

```json
{"items":[{"object":"Invoice","row":{"id":"439d64f1-2432-4453-a3ba-911d5c9ca0cc","version":3,"values":{"name":"Invoice 42"}}}]}
```

Search returns JSON without total or continuation. Narrow the search or reduce the limit if the combined items exceed 4 MiB.

## Errors before streaming

Read the HTTP status first. For example, `{"filter":{"expr":"qty / price","op":"gt","value":0}}` uses unsupported division and returns HTTP 400. The browser envelope exposes `error` as a string.

```json
{"error":"invalid_record","message":"Invalid record or relation values."}
```

The integration envelope exposes `error.code`.

```json
{"error":{"code":"INVALID_RECORD","message":"Invalid record or relation values."}}
```

Use the error code for decisions and a localized explanation for the user. A 400 can also mean the continuation no longer fits the query. If the rejected request carried a cursor, retry once from the first page with the current selection. If that fails, preserve the editor input and surface the error. A rejected filter must never trigger an automatic unfiltered query. A stale draft instead returns 409 with `record_version_conflict` on web or `RECORD_VERSION_CONFLICT` on v1. Reload the draft, reconcile the user's pending input and request a new first page. Authentication and routing failures have their own transport-specific codes.

| HTTP status | Cause and recovery |
| --- | --- |
| 400 | Invalid selection, predicate, sort or cursor. Check names and types. Discard a cursor after a catalog change. |
| 401 | Invalid credential. Reauthenticate with the credential for the chosen API. |
| 403 | Insufficient access or browser origin/CSRF failure. Check the caller and the request context. |
| 404 / 405 | Unknown resource or unsupported method. Check the route and object key. |
| 409 | The source draft revision changed or an existing member of the draft graph has a version conflict. |
| 413 | Request, projected row, continuation or search results exceed a size limit. Reduce the body, projection, size of sort values or global result limit as applicable. Fields are never silently truncated. |
| 415 | Expected application/json input, even when requesting NDJSON output. |
| 503 | Authentication or record storage unavailable. Retry once service is restored. |
