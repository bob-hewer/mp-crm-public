# Reading CRM records over HTTP

A table needs a specific set of columns, a stable sort and the option to defer counting. Use a **query** for this, including when a filter only needs a count. Use **search** for a single list of matching records across objects. The original [GET collection](RECORDS.md#go-record-api) keeps its ID order and limit/offset format for existing clients. Queries and searches use POST so clients can send typed predicates and long continuation tokens in a JSON body.

## Endpoints and credentials

| Browser | Integration | Result |
| --- | --- | --- |
| `GET /api/web/records` | `GET /api/v1/records` | [Readable objects and potential actions](#object-catalog-and-row-actions) |
| `POST /api/web/records/{object}/capabilities` | `POST /api/v1/records/{object}/capabilities` | [Actions on the requested rows](#object-catalog-and-row-actions) |
| `GET /api/web/records/{object}/schema` | `GET /api/v1/records/{object}/schema` | [Record schema for editors](#record-schema-for-editors) |
| `GET /api/web/records/{object}/views` | `GET /api/v1/records/{object}/views` | [Saved views, favorites and the default selection](#saved-views) |
| `POST /api/web/records/{object}/views/{id}/share` | — | [Send a personal copy](#sending-a-personal-copy) |
| `POST /api/web/records/{object}/query` | `POST /api/v1/records/{object}/query` | A page or a count for one published object |
| `GET /api/web/expressions/functions` | `GET /api/v1/expressions/functions` | Built-in function signatures and argument hints |
| `POST /api/web/search` | `POST /api/v1/search` | [Global search](#global-search) and [tag lookup](#system-tag-lookup) |

* The browser sends the session cookie. Every browser POST, PUT or DELETE, including a POST used for reading, also requires a trusted Origin (or same-origin Referer) and `X-CSRF-Token` from the session. The browser API rejects Authorization headers.
* The integration sends `Authorization: Bearer <key>` with the `records:read` scope. Changes to saved views and preferences also require `records:write`. The credential identifies its own API user. Browser cookies grant no access here.
* For queries and searches both adapters pass the authenticated identity to the same repository. [Object, row and attribute grants](ACL.md#go-record-api) apply on every call, including calls with a valid cursor. Hiding a column in a table is independent of permission to read it.
* Omit Idempotency-Key for the operations in this guide. See [bulk commands](RECORDS.md#selecting-and-changing-multiple-records) for mutation retries. Use the documented query parameters for deletion of a saved view and for [editor schema projections](GO_METADATA.md#editor-layouts). Send GET and DELETE without a body. For POST and PUT send one UTF-8 JSON object with `Content-Type: application/json`, up to 1 MiB. Property names are case-sensitive. Duplicate names, null options, unknown properties and trailing documents are rejected.

The [v1 OpenAPI contract](../../mp-backend/internal/api/v1/openapi.json) defines the shared request and success schemas. The [browser generator](../ARCHITECTURE.md#browser-and-integration-api-contracts) uses these schemas and supplies the browser authentication and error contracts. Update both route tests and regenerate the browser description when adding a shared operation.

Field calculations travel with [published field metadata](GO_METADATA.md#field-expression-programs). A query sends its filter with the ordinary query request. The server compiles the filter to SQL. No separate compilation request is needed for either operation.

## Object catalog and row actions

Start navigation with `GET /api/web/records` or `GET /api/v1/records`. Omit the trailing slash. The response includes readable objects in ascending object-key order. An example with a shortened revision follows.

```json
{
  "revision": "41e5...",
  "items": [
    {"object": "Deal", "label": "Deals", "navigation": true, "actions": ["read", "create", "update", "archive"]},
    {"object": "Task", "serviceOnly": true, "navigation": false, "actions": ["read", "create"]},
    {"object": "User", "navigation": false, "actions": ["read"]}
  ]
}
```

Use `object` as the stable key and as the fallback when the optional `label` is missing. Filter on `navigation` for the main menu. Objects such as User can still appear in relation controls. Load the [schema](#record-schema-for-editors) for each editor. The catalog does not contain field definitions or record counts.

When `serviceOnly` is true, use the dedicated workspace for the object. For example, task lists and planning resources belong in the Tasks workspace. These objects always have `navigation` set to false. The flag is omitted for ordinary objects, including those hidden from the menu by an administrator. Record permissions still govern queries and edits in both APIs.

The optional `icon` and `color` use the same [Tabler glyphs](../../mp-frontend/src/ui/CatalogIcon.tsx) and [palette](../../mp-frontend/src/ui/catalog-colors.ts) as catalog options. A glyph key can start with a digit. Colors can be named hues, theme roles (`primary`, `secondary`, `neutral`) or six-digit `#RRGGBB` values. Resolve theme roles at display time so the same object follows the active palette. An unavailable glyph leaves the menu's default object icon in place.

When `TaskList` advertises `create` with `personalListsOnly: true`, the caller must supply `private: true`. The flag concerns creation only. Read existing lists and check their row actions separately.

`actions` lists potential operations across all scopes. Use `create` for the new-record command. To render actions for visible rows, send `POST /records/{object}/capabilities` under either API prefix with `{"ids":["09aa57a3-82d0-468c-9091-95706e6c6d15"]}`. Supply 1–200 distinct record IDs and set `trash` to true only for the trash. A successful response looks like this.

```json
{
  "revision": "41e5...",
  "items": [
    {"id": "09aa57a3-82d0-468c-9091-95706e6c6d15", "version": 5, "actions": ["read", "update"]}
  ]
}
```

Join by ID. The server orders by UUID and omits missing, unreadable and wrong-state rows. Hide actions for omitted rows. If the returned version differs from the displayed one, reload the row before editing it. Substituting a newer version into an old edit would overwrite concurrent work.

Active rows can advertise `read`, `update`, `assign`, `relate`, `archive` and `delete`. Trash rows can advertise `read`, `restore` and `purge`. Assignment and relation changes also need the appropriate field and target grants. See [trash and restoration](RECORDS.md#trash-and-restoration) for dependency checks. Key scopes, account status and the current owner and group can narrow these actions. Each command checks authorization again.

`revision` identifies the metadata publication shared with the object schema. Refresh after an identity, permissions, membership or publication change, after an ownership change and on an access error. Permissions can change at the same revision. Keep these responses private to the current identity.

## Record schema for editors

Browser clients can request [selected fields or a shared layout](GO_METADATA.md#editor-layouts) with conditional GET. Use the [versioned validation profile](FIELD_VALUES_GO.md#browser-editor) for type limits and pre-submission checks.

Use `GET /api/web/records/{object}/schema` or `GET /api/v1/records/{object}/schema` with the same identity as the subsequent record request. The [repository](../../mp-backend/internal/postgres/record_schema.go) returns the caller's readable subset of one object. No record ID, administrator access or separate formula compilation call is needed. A key with only `records:read` receives false for both write hints.

The browser schema identifies the readable responsible user relation with `assigneeField` for [workflow assignment events](GO_WORKFLOWS.md#triggers-and-human-work).

The full browser schema can include `views` with [object board and calendar defaults](RECORD_VIEWS.md#object-view-defaults). The [projection](../../mp-backend/internal/postgres/object_views.go) takes field references from this reader's schema. It omits secondary schedule roles when the start is unreadable, suppresses the aggregate operation with its field, and exposes creation choices only for the matching readable grouping field with visible options. Partial editor projections and API key clients do not receive these defaults.

For example, a response for Deal can include the following field. The example omits other fields and shortens the revision.

```json
{
  "object": "Deal",
  "revision": "…",
  "maxHops": 2,
  "fields": {
    "budget": {
      "type": "integer", "component": "integer", "multiple": false,
      "create": true, "update": true,
      "settings": {"label": "Budget", "min": 0},
      "attributes": [{
        "key": "budget", "role": "value", "kind": "integer", "sortable": true,
        "operators": ["eq","ne","lt","lte","gt","gte","oneOf","notOneOf","isNull"]
      }]
    }
  }
}
```

* Use logical keys from `fields` for projections. The optional `titleField` names the field used for display. A field's `type`, `component`, `multiple` and visible `settings` describe the [value format and constraints](FIELD_VALUES_GO.md). Some compound attributes can be absent even when their siblings are readable. Preserve the difference between withheld values and explicit nulls.
* Browser currency fields can expose `settings.defaultCurrency` for [manual entry](PREFERENCES.md#currency-choices). The integration schema omits this suggestion. Both schemas still expose an authorized fixed `settings.currency` constraint.
* The browser schema includes `descriptionField` only when the caller's projection contains the [record description](GO_METADATA.md#record-description), a `rich_text` field keyed `description`. Check presentation flags, row rules and write permissions before rendering the editor. The public API keeps the ordinary field descriptor and omits the marker.
* In the browser, `componentOnly: true` on a field reserves it for [compound display](GO_METADATA.md#components-of-a-displayed-field). Keep it out of standalone display choices. Its original key remains available for authorized queries, filters, expressions, substitutions and aggregates.
* The browser's optional top-level `schedule` maps `start`, `end`, `duration`, `allDay` and `deadline` to local keys in `fields`. Only readable components in the requested projection appear. For example, `"schedule":{"deadline":"due"}` can occur without a start date or any `views` settings. Use one schedule field in display choices and the dedicated schedule area on cards. Check each component's row rules and access independently. Read and write the mapped scalar fields. Neither the schedule descriptor nor the presentation flag appears in the integration API.
* For a [polymorphic type filter](QUERY_FILTERS_GO.md#filter-by-object-type), use the attribute with `role: "type"`. For example, `{"key":"ownerParentType","role":"type","kind":"text","sortable":false,"operators":["eq","ne","oneOf","notOneOf","isNull"],"filterTargets":["Order","Project","Payment"]}`. Use `filterTargets` for the right operand. The field's `targets` controls which objects can be linked and may be broader. Hide the type filter if the attribute has no operators. Refresh choices when permissions or the schema change.
* For a [relation](RECORDS.md#relation-labels-and-navigation), `targets` lists readable object types. The browser's optional [`inverseField`](GO_METADATA.md#default-titles-and-paired-relations) identifies the paired field on the target. A field with just a name attribute and no targets is for display only. Do not fetch a target schema or offer a picker for it. Even with targets present, use the returned `canOpen` decision for each link.
* On a browser relation with readable targets, `createTargets` lists types eligible for [linked creation](RECORD_CARDS.md). The list can be empty. It takes the field’s creation switch, the target object’s `allowCreateRelation` switch, target creation grants and the writable endpoint of an inverse link into account. For a field with `conditionalCreation: true`, this list includes candidates for both states. Also require `ruleStates[field].allowCreateRelation === true` on the current row or draft. The browser can update it with the [disclosed creation condition](FIELD_VALUES_GO.md#local-updates-from-the-record-schema) or the authorized server preview for a changed `previewRules` input. A missing result hides creation. API v1 omits the browser creation condition and preview flag. Keep `targets` for selecting existing records. Only authorized administrators see `allowCreateEditable: true` on editable fields. The integration API omits both browser hints.
* Use attribute keys for scalar comparisons, sorting and formula references. Only offer operators returned for the selected attribute. For example, use `feeValue` and `feeCurrency` independently. `sortable` applies to local attributes. With a relation, use the logical key for `has`. Open the schema of a permitted `targets` entry for nested choices, stopping at `maxHops`. Following a `parent` or `parent_many` endpoint requires an explicit qualifier, such as `owner:Company.name`. A to-many hop yields a collection. Offer membership and compatible reductions using the [function signatures](#discover-functions-for-an-expression-editor), retaining the original field as a choice.
* `create` and `update` are upper bounds. Ownership, groups, the opposite endpoint, lifecycle and [dynamic rules](FIELD_VALUES_GO.md#dynamic-rules) can narrow them. Use `rules` and `optionRules` for immediate local changes when supplied. Apply `ruleStates` from the detail or draft response and reconcile server validation on save.
* The optional [program](GO_METADATA.md#field-expression-programs) describes a checked calculation. The result has its [own read policy](CALCULATIONS.md#reading-from-either-api). The schema withholds the program for private sources, inaccessible inputs or row-specific grants. Render the server result in that case. Evaluate only supported programs with complete, authorized inputs. A page of related rows cannot stand in for the entire collection. For a copied Lookup respect `settings.mode` and the [capture policy](CALCULATIONS.md#computed-fields-in-go).
* Keep metadata separate per identity and object. Invalidate the local view after publication, role or credential changes, and discard stale pages and programs when the revision changes. A revision identifies metadata, never a permission grant. The submitted filter remains a server query.

Both record APIs return an optional top-level `indexes` object. When present it includes both arrays in declaration order. Either array may be empty. The following fragment shows the effective, readable [object indexes](GO_METADATA.md#object-indexes).

```json
{
  "indexes": {
    "fields": [
      {"field":"code","unique":true,"dedup":true},
      {"field":"status","unique":false,"dedup":false}
    ],
    "groups": [
      {"id":48231,"fields":["invoice","order","orderLine"],"unique":true,"dedup":false}
    ]
  }
}
```

* Use the server-assigned numeric `indexes.groups[].id` to keep group identity across reordering and to resolve `groupId` from duplicate matches. A single field is identified by its own key.
* Resolve `field` or each member of `fields` through the logical `fields` map. Send values using the ordinary write attributes, such as `invoiceId` for the invoice reference.
* Offer the [comparison action](RECORDS.md#finding-duplicates) independently for every `dedup` entry, including a title or a read-only field. The server has applied contact defaults. Both flags false describe an ordinary lookup.
* For `unique`, check the complete key when any member changes. A composite never implies individual uniqueness. Search for a collision only with readable, filterable inputs.
* An absent `indexes` means no indexes are advertised to this reader. The server omits incomplete or hidden keys. It can disclose readable uniqueness while suppressing `dedup` when filtering is unavailable. Row permissions can further narrow results. Missing metadata or an empty comparison result cannot guarantee a successful write. See [duplicate detection](RECORDS.md#finding-duplicates) for navigation after a collision.

## Discover functions for an expression editor

Fetch `GET /api/web/expressions/functions` with the browser session or `GET /api/v1/expressions/functions` with a Bearer key scoped to `records:read`. The catalog is shared across objects. It describes the [built-in functions](../../mp-backend/internal/core/expressions/formula/functions.go) available on this server. It contains no records, installation schema or user-defined values. The examples illustrate syntax. Check available paths against the current object and caller when offering field suggestions.

A successful response has a `functions` array. The following excerpt shows one entry.

```json
{
  "functions": [
    {
      "name": "ROUND",
      "arguments": [
        {"name":"value","hintKey":"expression.ROUND.value","kinds":["integer","decimal"],"required":true,"variadic":false},
        {"name":"places","hintKey":"expression.ROUND.places","kinds":["integer"],"required":false,"variadic":false,"minimum":0,"maximum":24}
      ],
      "result": "decimal",
      "example": "ROUND(price, 2)",
      "empty": "null",
      "executors": ["go","sql"]
    }
  ]
}
```

Use the function `name` for insertion and its ordered `arguments` for completion. Look up `hintKey` in the client's translations. Suggest compatible `kinds` at each position. The suffix `[]` denotes a collection. A variadic parameter can accept repeated compatible scalars. A collection, when allowed, occupies the entire argument list except for the separator of JOIN. For a bounded literal such as `ROUND`'s optional `places`, use the inclusive `minimum` and `maximum`. The server validates the final call.

For example, when editing `ROUND(SUM([deals.price]), 2)`, keep a stack of open calls. A comma advances the argument only within its own call. After the closing parenthesis of SUM, the next comma selects ROUND's `places` hint. Once a collection is selected for SUM, the call has no further argument slot. This can run locally from the catalog without sending unfinished text to the API. The [English](../../mp-frontend/resources/i18n/en/app.json) and [Russian](../../mp-frontend/resources/i18n/ru/app.json) catalogs provide the argument explanations. A client missing a translation can still show the parameter name and accepted kinds.

The `result` identifies the default result kind. An optional `resultHintKey` supplies the translation key for a short result annotation in the editor. DURATION and DATE_DIFF both return integer seconds with [different bounds](../REQUIREMENTS.md#computed-fields). When `resultByKind` is present, look up the kind of argument `resultArgument` before using that default. The index starts at one and defaults to the first argument. For `IF`, the second argument determines the result after validation of both alternatives. For example, `MAX` maps both `date` and `date[]` to `date` and both `datetime` and `datetime[]` to `datetime`. The `empty` policy describes the result when no values contribute. It is `zero`, `null`, `empty` (empty text), `true` or `false`. The special policy `clock` denotes a zero-argument time source, unavailable to stored calculations. The `wholeValue` flag accepts numeric expressions and checks integrality and bounds at runtime. For instance, a fractional POWER exponent returns null, while fractional ROUND places fail validation. The `executors` list names supported evaluation contexts. A query filter requires SQL support. The catalog itself never executes a formula.

The [formula examples](../../mp-backend/internal/postgres/formula_contract_test.go) exercise the catalog in draft previews, SQL reads, stored results and typed filters. Use field paths for text arguments in query operands. The calculation editor also accepts quoted text. The React client obtains values from server previews. For [Rollup](CALCULATIONS.md#filtering-a-rollup), use only the six dedicated operations. Lookup takes a scalar path.

Missing or invalid credentials return 401. A valid key without `records:read` returns 403. A body, query parameters or Idempotency-Key returns 400. An unsupported method returns 405. A temporary authentication outage returns 503.

## Query one object

To read a specific row with a narrow projection, pass its UUID as `id` alongside `fields` and `limit: 1`. The ID is an additional condition. Normal visibility, field access and filters still apply. Missing and unreadable rows both return an empty page. Editors compare the returned version with the selected row before applying a change.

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
| `fields` | Up to 1,000 distinct logical field keys. Omission requests all readable fields for ordinary queries and the readable title for relation candidates. An empty array returns ID, version and `"values":{}`. Image options apply independently. A compound field can produce several [wire attributes](FIELD_VALUES_GO.md). Access is checked for each row and attribute. |
| `relatedFields` | Optional array of [related display paths](#related-display-fields). Separate from `fields`. Omit for a count-only query. |
| `includeAvatar` | Boolean, default true. Include available avatars on rows and their projected links. |
| `includeCover` | Boolean, default false. Include available covers on rows and their projected links. |
| `source` | Identify the open record or a browser-only private draft for a source reference or candidate selection. Omit otherwise. |
| `candidateField` | A relation field on `source`. Select [eligible targets](#relation-candidates) for this field. |
| `filter`, `filterText` | Supply at most one. A [typed filter or its text form](QUERY_FILTERS_GO.md) restricts the selection before counting and paging. In the example, `"filterText":"rank >= 2"` expresses the same predicate. |
| `search` | Literal, case-insensitive title substring of 1–256 Unicode code points. Whitespace alone and U+0000 are invalid. Percent and underscore are ordinary characters. When combined with a filter, both must match. |
| `sort` | Up to five distinct local scalar attribute keys, including stored and virtual calculations. Each entry requires `field`, with optional `desc` defaulting to false. Missing and inaccessible values sort last in both directions. Ascending ID breaks ties and is the default order. |
| `limit` | Integer 1–200, default 50. The [root limit](RECORDS.md#root-record-limit) includes candidates and excludes related rows. The sum of encoded JSON row sizes is capped at 4 MiB. The page may end earlier than the requested limit. |
| `cursor` | Continuation token, up to 64 KiB. Omit for the first page. Keep the same caller, object, selection, filter, search and sort. The limit and total preference may change. |
| `includeTotal` | Boolean, default false. Requests an additional count of all matches before applying the cursor. |
| `countOnly` | Boolean, default false. Omit the cursor. Returns an empty array and the total without fetching the rows. |

For example, `{"fields":[],"includeCover":true}` can return a `cover` or `avatar` beside the empty `values` object. Use `{"fields":[],"includeAvatar":false}` to skip both. These flags control [record images in collections](GO_IMAGES.md#record-images-in-collections). They do not change the ordinary image fields selected in `values`.

For a deferred count send `{"filterText":"rank >= 2","countOnly":true}`. The example would return `{"items":[],"total":12}` if the selection has not changed. Omitting both count flags avoids a full count while scrolling.

Follow `nextCursor` until absent, even on a short page. Restart from the beginning after changing the query or catalog. A cursor represents a position in the current ordering. Concurrent edits can move rows across that boundary between requests. Refresh by ID and version when reconciling changes. Separate page requests do not provide a frozen export snapshot.

For a [live list](LIVE_UPDATES.md#live-pages), the browser can send `includeRuleStates: true` in `POST /api/web/records/{object}/query` with explicit `fields` and a continuation `cursor`. Repeat the selection, order and projection of the live page. The server uses the same rule evaluation for the projected fields and keeps auxiliary rule inputs out of the response. The option applies only to browser list continuations. Integration requests, searches through the search endpoint, source and candidate queries, counts and nested selections reject it.

## Related display fields

The browser can keep a [live window](LIVE_UPDATES.md#live-pages) of this projection over WebSocket. Both transports use the [same page reader](../../mp-backend/internal/postgres/records_query.go). Within a selection, rows with identical access masks reuse the same field and attribute decisions. Each linked target still has its own visibility checks. When a large page needs several SQL batches, the reader reuses authorized target outputs along identical paths in that snapshot. It checks navigation and cycles for each source and discards these results at the page boundary.

The reader can skip measuring each encoded row when an upper bound proves that the projection fits the byte limit. If the bound cannot establish that, it measures the accepted prefix and the remaining rows with the JSON encoder. Only actual row sizes can shorten a page. Continuation always starts after the last row returned.

For a table, send `POST /records/Order/query` under either API prefix. For example, request the buyer's phone and office city without adding the buyer link to the visible columns.

```json
{"fields":["name"],"relatedFields":["buyer.phone","buyer.office.city"]}
```

An item may then contain the following values.

```json
{
  "id":"00000000-0000-4000-8000-000000000001",
  "version":3,
  "values":{"name":"Order 42"},
  "relatedValues":{"buyer.phone":"+4915112345678","buyer.office.city":"Berlin"}
}
```

For a card or schema, append `?relatedFields=buyer.phone,buyer.office.city` to `GET /records/Order/{id}` or `GET /records/Order/schema`. The browser schema can also restrict local fields with `fields`. The same query parameter works on browser [draft open, read and edit](RECORDS.md#editing-a-server-side-draft). The HTTP object query takes the array in the JSON body. A [live table or card](LIVE_UPDATES.md#live-pages) takes it in `query.relatedFields` on the socket. Repeat the selection on each request or replacement query. Omit it for ordinary reads.

* Specify up to 1,000 distinct logical paths. Each has one or two singular links followed by one non-relation field. Narrow a polymorphic link explicitly, for example `parent:Client.phone`. Collection hops, unknown fields and longer paths are invalid. A path stops if it would revisit the same record, including a self-link. Different records of the same type are allowed. No automatic expansion occurs.
* Read the schema's `relatedFields` by logical path. Use its prefixed attribute keys to read `relatedValues`. For example `buyer.balance` may expose `buyer.balanceValue` and `buyer.balanceCurrency` separately. Collection values retain the ordinary array representation under the logical path. Calculations return their results. The schema provides display metadata without programs, rule predicates or write capabilities.
* A permitted empty scalar is null. A missing link, a label-only link, an inaccessible step or an unavailable result leaves out the affected key. Row-specific permissions can further narrow the schema. Omit empty related maps. A traversal-only root link adds no attributes or navigation metadata to the result.
* Treat the extra values as read-only. Exclude them from commands. The [filter language](QUERY_FILTERS_GO.md) keeps its own path rules. The display selection adds no sort, search or saved-view capabilities. It participates in cursor validation and the ordinary page byte limit.

## Saved views

[System objects](GO_METADATA.md#object-types) cannot host ordinary named views. The [validator](../../mp-backend/internal/postgres/views_access.go) keeps task board bindings, task tabs and smart filters for tasks and the dedicated administration directories. Directory table bindings remain available. Existing incompatible definitions stay stored and are omitted from the visible list. Query and relation permissions still apply independently.

A saved view holds the criteria for a repeatable selection and optional table settings for one object. Both APIs use the following paths under `/api/web` or `/api/v1`. Every operation requires read access to the object. A reader can manage personal views even when they cannot edit the records.

For `contains` and `notContains` on [tags](FIELD_VALUES_GO.md#system-tags), v1 accepts a known name or translation and returns the current base name. [Saved predicates](../../mp-backend/internal/postgres/views_access.go) store internal keys, so a rename preserves the selection. An unknown name on save returns HTTP 400 without creating a tag. If a referenced tag was deleted, v1 omits the view and its preference references to avoid disclosing a key or silently widening the filter. The browser continues to use the stored keys.

| Method and path | Request | Success |
| --- | --- | --- |
| `GET /records/{object}/views` | No body | 200 with the available items and personal preferences |
| `POST /records/{object}/views` | New definition | 201 with the saved item at version 1 |
| `PUT /records/{object}/views/{id}` | Complete definition including the current `version` | 200 with the replacement and its incremented version |
| `DELETE /records/{object}/views/{id}?version=2` | Current positive version in the URL | 204 with no body |
| `PUT /records/{object}/views/preferences` | Complete personal preferences including their current `version` | 200 with the new preferences and incremented version |

For example, the following request creates a personal view for Invoice.

```json
{
  "name": "High priority",
  "scope": "personal",
  "filter": {"field":"rank","op":"gte","value":2},
  "sort": [{"field":"rank","desc":true}],
  "columns": [
    {"field":"name","width":240,"pinned":"left"},
    {"field":"rank","hidden":true}
  ]
}
```

* `name` and `scope` are required. Use a nonblank name of up to 128 Unicode code points. Identify items by UUID. Personal views belong to the authenticated user, including the independent user attached to an integration key. Even administrators cannot inspect another user's personal views. Scope stays fixed for v1 and for smart filters. The browser supports the tab operation below.
* `filter` accepts the [JSON condition tree](QUERY_FILTERS_GO.md) for this object, including Fx. `sort` accepts up to five terms in [query format](#query-one-object). Both are optional. A filter-only preset can omit sort and columns. Keep one-off search, `filterText`, open-card references including `$source`, draft state, cursors and pagination outside the definition.
* Set `smartFilter` to `true` for a named filter that can be activated in any [record view](RECORD_VIEWS.md). Supply `filter` and omit both `sort` and `columns`. The [definition](../../mp-backend/internal/core/records/views.go) stores this flag explicitly because a view tab may also contain only a predicate. Existing definitions without the flag keep their tab behavior. A replacement must preserve the kind of definition.
* `replaceFilter` preserves an imported replacement preference. It requires `smartFilter: true`. Both flags default to false and travel with a personal copy. The CRM [favorite tags](RECORD_VIEWS.md#view-filters-and-smart-filters) always combine their predicates with AND.
* `columns` is optional. When supplied, list 1–1,000 distinct logical field keys in display order. Each entry requires `field`. Optional settings are `width` in CSS pixels from 40 to 4,096, `hidden` (default false), and `pinned` (`left` or `right`, omitted for an unpinned column). An omitted list leaves the current column layout to the client.
* The encoded definition is limited to 64 KiB. Each object supports up to 100 personal views per user and 100 shared views. The saved item adds `id`, `version` and `editable`. Only send the definition and the current version on replacement. Omitted options are cleared.

For a browser tab, `PUT` can change `scope` at the current version. The [repository](../../mp-backend/internal/postgres/views.go) locks the same ID and checks ownership, both scopes, the destination quota and all criteria in one transaction. Only a human administrator can move a tab. A personal destination belongs to the caller. Changing scope advances the shared live revision in either direction. Readers who lose visibility also lose references in the returned favorites and default. A stale version or a full destination returns 409 and leaves the original intact.

Only the browser accepts and returns `display`, an optional [presentation object](RECORD_VIEWS.md#crm-view-commands). The definition size limit includes it. A v1 replacement preserves this browser field from the locked version. Search, favorite tags and the legacy `filterId` link stay outside `display`. A personal color rule can reference a readable predicate owned by the user. A shared tab requires readable shared predicates. Sending a copy also requires shared predicates readable by the recipient. A browser Task presentation may also carry an immutable `taskBoard` key. Use a named board UUID, or `task:boards:` followed by a built-in task scope, list UUID or `crm-<Object>`. The reader must have access to that source. A second definition for the same board visible to the editor conflicts. Publishing cannot reveal another user’s personal binding. For its owner that binding takes precedence over a later shared one, even when its filter becomes unavailable. The server omits these bindings from v1 and bars sending them as personal copies.

The browser stores the [view filter](RECORD_VIEWS.md#view-filters-and-smart-filters) directly in `filter`. A generated tab can bind one personal definition using the immutable `builtin` key. Supported keys are `table`, `board`, `calendar`, `pipeline:<key>` and the scoped Task keys `task:list:<scope>`, `task:assignee:<scope>`, `task:week:<scope>` and `task:calendar:<scope>`. The binding uses a personal view slot and excludes display, sorting, columns, smart filters and task board bindings. It is unavailable to integration keys, favorites, defaults and sharing. Each read rechecks sources, fields and literal references. If the source remains readable but the definition fails those checks, the browser receives only the `builtin` or `taskBoard` key in `unavailable` so it can prevent an unfiltered load.

Administrators can create, edit and delete all shared views. A browser user with `admin/sharedFilters.update` can also manage shared filters on readable objects. A shared filter has `scope: "shared"`, a predicate in `filter` and no columns, sort terms or browser display. A view with just a name still requires an administrator. The [repository](../../mp-backend/internal/postgres/views.go) checks the stored definition under lock for replacement and deletion, including the delegate's access to its field and record references. It checks the incoming definition separately. A delegate therefore cannot replace a full view with a filter, add table settings to a shared filter or clear its predicate. Integration keys retain their personal view permissions.

The list flag `canCreateShared` covers full shared views. [The workspace](RECORD_VIEWS.md#connected-workspace) discovers delegated filter creation through `adminActions.sharedFilters`. The item flag `editable` accounts for the definition and the current reader's permissions.

A list response can look like the following. The two versions have independent owners. Setting a shared view as a favorite leaves its definition unchanged.

```json
{
  "items": [{
    "id":"a45d5ad5-2362-4c8f-a691-501c310dda7d",
    "version":3,
    "editable":false,
    "name":"Recent priorities",
    "scope":"shared",
    "filter":{"field":"rank","op":"gte","value":2}
  }],
  "preferences":{"version":0,"favorites":[]},
  "canCreatePersonal":true,
  "canCreateShared":false
}
```

To select this view on the next visit and mark it as a favorite, PUT the following body to `/records/Invoice/views/preferences`.

```json
{
  "version":0,
  "favorites":["a45d5ad5-2362-4c8f-a691-501c310dda7d"],
  "defaultId":"a45d5ad5-2362-4c8f-a691-501c310dda7d"
}
```

Use version 0 for the first write. Thereafter use the returned version. Supply the entire ordered array of up to 200 distinct favorite IDs. An empty array clears favorites. Omit `defaultId` to clear the default. Only a visible tab of the same object can be the default. Favorites can include both tabs and smart filters independently of the default. Deleting a view removes its ID from affected preferences and increments their versions in the same transaction. On HTTP 409, reload the list and reconcile edits before retrying. Check the per-scope limit when creation conflicts.

To apply a view, copy its `filter` and `sort` into the ordinary query request. Derive `fields` from visible columns and add other fields the renderer needs. For the creation example the resulting body is the one in [Query one object](#query-one-object). Start a new page sequence after a selection change. The server never applies a default implicitly to queries, exports or writes.

A shared view publishes its name and literal criteria to eligible readers. Avoid putting private text in these settings. The [repository](../../mp-backend/internal/postgres/views_access.go) validates the definition on save and again for each list reader against the current catalog and permissions. This includes hidden columns, every predicate branch, sort keys and row access to literal relation IDs. If a dependency is inaccessible or invalid, the entire item and its preference references are withheld. Refresh on schema or permission changes. If an active selection disappears, ask the user to select another before fetching more rows. Silently dropping a predicate could return a much broader selection. Record queries still enforce row and attribute grants independently.

### Sending a personal copy

The owner of a personal view or filter-only preset can send a copy to another active browser user. Use `POST /api/web/records/{object}/views/{id}/share` with the source view ID in the path. Send its current version and the recipient's User UUID.

```json
{"version":2,"recipientId":"c50ebb85-af8a-4032-95e3-7d50020fa9e0"}
```

The server checks the saved definition for each user in the same transaction. Both must be able to read the object and use the entire definition, including hidden columns and literal links. The recipient gets a personal item with a new UUID at version 1. Neither user's favorites or default selection changes. Subsequent edits and deletion affect only the owner's copy. The recipient can edit the copy even if they can only read the records. The name and literal filter values travel with the definition, so review them before sending.

Success returns 204 with no body. Each successful request creates a copy and counts toward the recipient's personal limit. Avoid automatic retries after a lost response. A stale version or exhausted limit returns 409. A shared source returns 403. An unavailable personal source, an ineligible recipient or an inaccessible dependency returns 404. The integration API has no sharing operation.

## Relation candidates

Use the ordinary target query for a relation picker. Supply the logical endpoint on the **source** object as `candidateField`. For example, a Deal has a field `offer` pointing to Offer. Its field settings can include the following condition.

```json
{
  "filters": {
    "Offer": [
      {"field":"price","op":"lte","value":{"expr":"$source.cap"}}
    ]
  }
}
```

Send this body to `POST /api/web/records/Offer/query`. For `POST /api/v1/records/Offer/query` use a saved source and omit `draftRevision`. Here `cap` is a computed limit on the Deal. Omitting `draftRevision` identifies a saved Deal. Including it selects the exact revision of the caller's private draft. The server supplies all draft values used by `$source`.

```json
{
  "candidateField": "offer",
  "source": {"object":"Deal","id":"439d64f1-2432-4453-a3ba-911d5c9ca0cc","draftRevision":3},
  "search": "Alpha",
  "fields": ["name","price"],
  "includeCover": true,
  "limit": 20,
  "includeTotal": true
}
```

The response is an ordinary query page. A one-to-one picker excludes records occupied by another active row. A browser form cannot release a saved association through a draft. Choosing a candidate does not reserve it. Save rechecks availability. For polymorphic links send one request for the chosen permitted target. Restart the cursor when changing the endpoint, source, draft revision or selection.

For picker suggestions, omit `fields` to request the readable title in `values`. The candidate's avatar is included by default when available. The example requests a price and a cover for the preview. Use `"fields":[]` to omit field values and `"includeAvatar":false` to suppress avatars.

[Candidate selection](../../mp-backend/internal/postgres/candidates.go) checks the source relation, its read and mutation grants, target read access and any necessary opposite write grants. An integration key needs both `records:read` and `records:write`. Occupied unique links are excluded. For an inverse one-to-many picker the target's foreign key must be empty or point to the source. This restriction applies before `includeTotal`, `countOnly` and cursor pagination. To move an occupied child explicitly, edit its owning link with the required permissions and versions. A concurrent change can still produce `relation_occupied` at save. Both endpoints' configured conditions, the optional user filter and the title search apply together before counting and paging. Each policy interprets `$source` relative to its own endpoint. On the inverse side this means the target row being offered. The caller cannot remove a configured condition with an OR group. A missing ad hoc filter is valid here.

Selection reserves nothing. On save the server checks the proposed graph again, including changes to inputs or permissions since selection. An existing relationship stays intact when it stops matching. A search without `candidateField` remains a general record query and does not establish eligibility to link.

### Choosing a board before saving a task

The browser can preview [board and assignee eligibility](GO_TASKS.md#visibility-and-assignments) after changing a task's list, parent or type. With a Task source, `source.taskPlacement` is accepted by `POST /api/web/records/TaskBoard/query` for `candidateField: "board"` and `POST /api/web/records/User/query` for `candidateField: "assignee"`. An integration can query candidates for a saved task using its stored placement. For example, a user moving a saved task to another list can clear the parent and keep the existing task type.

```json
{
  "candidateField": "board",
  "source": {
    "object": "Task",
    "id": "439d64f1-2432-4453-a3ba-911d5c9ca0cc",
    "taskPlacement": {
      "listId": "c1ff01ec-89c8-4798-bf1e-2b9bb3e6ee3f",
      "parentTaskId": null
    }
  }
}
```

Send changed links only. Each of `listId`, `parentTaskId` and `taskTypeId` accepts a UUID or `null` to clear the link. Omit the placement entirely if nothing changed. Include `source.draftRevision` for a draft. When creating a task from a CRM record, the draft may use `taskPlacement.taskContext` with the record's `object` and `id` instead of `listId` and `parentTaskId`. The server checks access to the record and resolves its existing root without creating one.

The server checks permission to change proposed links and read their targets. The proposal only scopes board or assignee candidates. The saved row, private draft and `$source` values remain unchanged. Restart pagination after a placement change. Saving the task rechecks its destination and assignment.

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

* For a **stored record**, send just `object` and `id`. For a **browser draft**, use its ID and include its positive `draftRevision`. Only the owner's server-side draft supplies pending values. The [draft read](../../mp-backend/internal/postgres/records_draft_read.go) also rechecks creation rights for new nodes and read access to existing nodes. The public API accepts saved sources only. It rejects `draftRevision`. A client cannot inject a draft graph or an arbitrary values map into the query. A query does not save the draft.
* The left side refers to each candidate warehouse. On the right, `{"source":"company.region.code"}` starts at the order, while `{"field":"company.region.code"}` would start at each warehouse. The text form of the example is `regionCode = $source.company.region.code`. Outside candidate selection, supply the top-level source only when the expression uses it.
* For a collection of eligible codes, use `{"field":"regionCode","op":"oneOf","value":{"source":"eligibleCodes"}}`. A literal array such as `["north","west"]` or a candidate field such as `{"field":"allowedCodes"}` can also supply the collection. Use `notOneOf` to exclude members. For a collection on the left, `contains` or `notContains` tests one member. See [filter semantics and limits](QUERY_FILTERS_GO.md).
* Changing the draft revision changes the query. Restart paging with the new source after a card edit. A stale revision returns HTTP 409. Reload the draft before retrying. Another user's draft returns HTTP 404.

## Compare numeric expressions and continue a page

A picker can list line items whose extended price exceeds the remaining budget on an open card. Use `POST /api/web/records/LineItem/query`. On `/api/v1` supply the ID of a saved source without `draftRevision`. Suppose the private draft has a limit of 8. The candidate Alpha has quantity 2, price 5.25 and used amount 1. Its extended price of 10.50 exceeds the remaining 7. Only the name is needed for display.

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

Inside a numeric filter, `{qty} * {price}`, `qty * price` and `[qty] * [price]` refer to the same fields. Use `{$source.limit}` to read the selected source. Send the expression text in the filter's `expr` member. The query service checks the expression when it runs the query.

To compare rounded prices with the absolute difference on the source card, replace the condition with `{"expr":"ROUND({qty} * {price}, 2)","op":"gt","value":{"expr":"ABS({$source.limit} - {used})"}}`. Use the same `source` and restart from the first page. For a count alone send `countOnly: true` without a cursor. For the two matching rows above the response is `{"items":[],"total":2}`. Unknown functions, invalid argument types and out-of-range literal arguments return HTTP 400.

For a scrolling client, keep pages and counts under the current identity, catalog revision, object, source (including draft revision), projection (including image options), condition, search and sort. Cancel superseded requests and discard late responses that belong to an earlier selection. When the draft or selection changes, reset the cursor and request the first page. Keep pending card edits independent of the list.

## Stream one page

The default representation is JSON. To receive newline-delimited frames, send the single header `Accept: application/x-ndjson` on an object query. The server first obtains the bounded page and releases the database connection. This allows a slow reader to consume rows incrementally without keeping a transaction open.

```jsonl
{"type":"item","item":{"id":"439d64f1-2432-4453-a3ba-911d5c9ca0cc","version":3,"values":{"name":"Invoice 42"}}}
{"type":"end","nextCursor":"<continuation>","total":12}
```

An empty page still has an end frame. Only advance after receiving that frame. Failures before writing a successful response use the ordinary HTTP error envelope. After streaming starts, the server can send `{"type":"error","code":"QUERY_STREAM_FAILED"}` if the connection still works. A disconnect or any missing end frame leaves the page incomplete. Discard that page and retry from its original cursor.

## Global search

Send `{"search":"invoice","limit":5}` to either search route. The literal substring in `search` follows the rules above. For a page, the optional `limit` (1–200, default 50) applies across all objects. Pages accept `includeAvatar` and `includeCover` with the [same defaults as a query](#query-one-object). For text-only suggestions, send `{"search":"invoice","limit":5,"includeAvatar":false}`.

Title matches on both routes require a searchable, permitted title. `POST /api/web/search` includes `Task` alongside ordinary objects and skips other [service-only objects](#object-catalog-and-row-actions). Each request checks module, object, row, field and attribute access, including [private list visibility](GO_TASKS.md#visibility-and-assignments), before matching and projecting rows. `POST /api/v1/search` searches only titles and excludes all service-only objects from title results. A [query for one object](#query-one-object) can still match a service object's title on either route.

Browser text search returns title matches across objects first, followed by [selected content matches](QUERIES.md#content-matching). Within each pass rows are ordered by object key and then ID. Each record appears once. Only a content match includes `items[].snippet`, for example `{"before":"Pay ","match":"Invoice","after":" by Friday"}`. Render these three strings as plain text, highlighting the middle one. Context on either side is limited to 48 characters plus an ellipsis where truncated. Markup and link destinations do not participate in matching.

In browser global search, phone values, including phone titles, match with or without spaces, dots, dashes and parentheses. For example, `202 555-0129` matches `+12025550129` with `before` set to `+1` and `match` set to `2025550129` for a content hit. A complete international number can start with `00` in place of `+`. Other fields retain literal substring matching. An automatic number includes its prefix, padding and suffix. A match in multiple contacts returns one excerpt from the first matching value.

Each `items[].row` contains the ID, version and the readable title in `values`. The title can be absent when only another field was readable. An available image appears alongside `values`, as in this response to the first request. Fetch the record separately to open it with current permissions.

```json
{
  "items": [
    {
      "object": "Invoice",
      "row": {
        "id": "439d64f1-2432-4453-a3ba-911d5c9ca0cc",
        "version": 3,
        "values": {"name": "Invoice 42"},
        "avatar": {"id": "541f8116-12b9-4ad0-962c-6e9a1f7af49d", "width": 128, "height": 96}
      }
    }
  ]
}
```

An ungrouped text search returns JSON without a total or continuation. Narrow the search or reduce the limit if the combined items exceed 4 MiB.

### Browser result pages

Only `POST /api/web/search` accepts `group`. Supply either `search` or [`tag`](#system-tag-lookup). The sidebar uses `all` for suggestions. Submitting a [full search](CLIENT_RUNTIME.md#search-favorites-and-notifications) requests a single snapshot.

```json
{"search":"invoice","group":"snapshot","includeAvatar":false,"includeCover":false}
```

**Snapshot.** Set `includeAvatar` to `false` and omit `includeCover` or set it to `false`. Omit `object`, `offset`, `limit` and `cursor`. The JSON response contains every authorized match in `items`, including tasks, with `updatedAt` when readable. The counts in `totals.records` and `totals.tasks` cover exactly those items. There is no continuation. The [server](QUERIES.md#selection-and-projection) reads the entire selection in one transaction. If the encoded response exceeds 100 MiB, the request fails with HTTP 413 before any rows are sent. Narrow the search and submit it again.

**Pages.** The `all`, `records` and `tasks` groups still support counted pages. For example, this request retrieves the fifth page of invoices.

```json
{"search":"invoice","group":"records","object":"Invoice","offset":200,"limit":50,"includeAvatar":false}
```

For national input, both snapshots and grouped text pages can include `phone` alongside the original `search`, for example `{"group":"all","search":"8 (495) 123-45-67","phone":"+74951234567"}`. The caller interprets the input with the [workspace phone region](PREFERENCES.md#phone-regions). The server requires a phone-like query and an [international number](FIELD_VALUES_GO.md#international-phone-numbers) and uses that form only for phone values. Tagged searches, object queries and the public API reject this option.

The optional `object` restricts only the `records` group and must be a valid object key other than `Task`. The other groups reject this option. A hidden or unknown object contributes no rows. Each response includes `totals`, for example `{"records":243,"tasks":2}`. These are exact counts before the page boundary. Filtering records leaves the task count unchanged. The table groups request `updatedAt` alongside the title in `row.values`. The usual field and attribute grants apply independently to the date.

The zero-based `offset` ranges from 0 to 2147483647 and defaults to 0. Each page follows the same ordering as the corresponding ungrouped search. If the 4 MiB budget cuts a page short, advance by the number of rows received until the corresponding total is reached. For `all`, use the sum of both totals. One oversized item yields HTTP 413. Grouped requests reject `cursor`. See [selection and projection](QUERIES.md#selection-and-projection) for snapshot boundaries.

### System tag lookup

For a [system tag](FIELD_VALUES_GO.md#system-tags), send `{"tag":"Urgent"}` to `POST /api/v1/search`. Matching uses the whole name or translation and ignores case. An unknown name returns an empty result without creating a tag. Use `{"filter":{"field":"tags","op":"contains","value":"Urgent"}}` with `POST /api/v1/records/{object}/query` to restrict the search to one object.

The browser uses `POST /api/web/search` with the exact internal key. Both endpoints reject a request combining `search` and `tag`. The [results page](CLIENT_RUNTIME.md#search-favorites-and-notifications) requests [one snapshot](#browser-result-pages) for tagged records and tasks.

```json
{"tag":"client","group":"snapshot","includeAvatar":false,"includeCover":false}
```

Ungrouped results use the same `items` structure, object and ID order, image options and limit as title search. Tag lookup includes records from dedicated workspaces such as Tasks under the same module, object and row permissions as a direct query. The user must also have permission to filter by the tags on that row. The row can appear with an empty `values` object when access to the title is restricted. If the response includes `nextCursor`, repeat the request with its value as `cursor`. Continue until `nextCursor` is absent. A page may end early at the 4 MiB result budget. A single oversized item yields HTTP 413.

## Errors before streaming

Read the HTTP status first. For example, `{"filter":{"expr":"qty % price","op":"gt","value":0}}` uses unsupported remainder syntax and returns HTTP 400. The browser envelope exposes `error` as a string.

```json
{"error":"invalid_record","message":"Invalid record or relation values."}
```

The integration envelope exposes `error.code`.

```json
{"error":{"code":"INVALID_RECORD","message":"Invalid record or relation values."}}
```

Use the error code for decisions and a localized explanation for the user. A 400 can also mean the continuation no longer fits the query. If the rejected request carried a cursor, retry once from the first page with the current selection. If that fails, preserve the editor input and surface the error. A rejected filter must never trigger an automatic unfiltered query. A stale browser draft returns 409 with `record_version_conflict`. Reload the draft, reconcile the user's pending input and request a new first page. Authentication and routing failures have their own transport-specific codes.

| HTTP status | Cause and recovery |
| --- | --- |
| 400 | Invalid selection, predicate, sort or cursor. Check names and types. Discard a cursor after a catalog change. |
| 401 | Invalid credential. Reauthenticate with the credential for the chosen API. |
| 403 | Insufficient access or browser origin/CSRF failure. Check the caller and the request context. |
| 404 / 405 | Unknown resource or unsupported method. Check the route and object key. |
| 409 | A browser source draft changed, a saved view or preferences version is stale, or creation would exceed the saved view limit. |
| 413 | Request, projected row, continuation or search results exceed a size limit. Reduce the body, projection, size of sort values or page limit as applicable. Narrow the search for a smaller snapshot. Fields are never silently truncated. |
| 415 | Expected application/json input, even when requesting NDJSON output. |
| 503 | Authentication or record storage unavailable. Retry once service is restored. |
