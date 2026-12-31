# Filtering records in Go

Both `POST /api/web/records/{object}/query` and `POST /api/v1/records/{object}/query` accept one optional filter in the JSON body. The browser uses its session, trusted origin and CSRF header. An integration supplies a Bearer key with `records:read` and the API user's object and field grants. See the [API boundaries](../ARCHITECTURE.md#browser-and-integration-api-contracts) and [record permissions](ACL.md#go-record-api).

A filter selects rows independently of the fields requested for display. A table can show invoice titles while filtering on amounts. The filter still requires permission to use those amounts. Page reads and counts use the same predicate before the cursor is applied.

## JSON and text for ordinary conditions

A filter editor can submit the following tree for an object with a text field `name` and an integer field `age`.

```json
{
  "fields": ["name"],
  "filter": {
    "op": "and",
    "args": [
      {"field": "name", "op": "contains", "value": "Lee"},
      {"field": "age", "op": "gte", "value": 21}
    ]
  },
  "includeTotal": true
}
```

A text input can send the equivalent request.

```json
{
  "fields": ["name"],
  "filterText": "name contains \"Lee\" and age >= 21",
  "includeTotal": true
}
```

Omit both properties to leave the selection unfiltered. Supplying both, an empty expression, unknown properties or unsupported operations produces a validation error. The filter limit is 16 KiB, measured on the decoded text or the re-encoded JSON tree. Trees have at most 64 nodes and ten levels including the root. Parentheses and unary negation in text also have a nesting limit of ten levels including the initial expression. These bounds limit the SQL the service must construct and PostgreSQL must plan.

## Operators and operands

| JSON op | Text | Operand and behavior |
| --- | --- | --- |
| `and`, `or` | `and`, `or` | Nonempty `args` array of child expressions. |
| `not` | `not` | Exactly one child in `args`. |
| `eq`, `ne` | `=` or `==`, `!=` | Compare text, integer, decimal, date, datetime, boolean, UUID or object type values. |
| `lt`, `lte`, `gt`, `gte` | `<`, `<=`, `>`, `>=` | Ordered comparisons for text, numbers, dates and datetimes. |
| `contains`, `startsWith`, `endsWith` | `contains`, `startsWith`, `endsWith` | Case-insensitive literal text using PostgreSQL lowercasing. Percent and underscore are ordinary characters. |
| `isNull` | `isNull` | Omit `value`. Tests for a missing scalar, an empty link or a collection with no visible members. Empty text is present. |
| `oneOf`, `notOneOf` | `oneOf`, `notOneOf` | Compare one scalar to a list or collection of its own type. |
| `contains`, `notContains` on a collection | `contains`, `notContains` | Compare whole members against one scalar. For [system tags](QUERY_API_GO.md#system-tag-lookup), v1 accepts name literals and the browser uses keys. |
| `has` | `has` | Match an explicitly targeted relation by one canonical UUID string. |

For a scalar, `field` names the published attribute, for example `amountValue` on a currency field. For link membership and absence checks (`has` and `isNull`), use the logical relation field, for example `{"field":"team","op":"has","value":"16cfba19-13f1-4524-9264-0b79d2694e55"}`. Forward and inverse relations use their published storage binding. A deleted or inaccessible target row cannot establish membership. A single link to a hidden row yields unknown for both operators, including under negation. Collection emptiness considers only visible members. An accessible null member still counts as a member. The caller must be able to read the target object. An arbitrary JSON document is opaque to this filter language.

Text uses case-sensitive field keys and case-insensitive operator words. Negation binds tightest, followed by conjunction, then disjunction. Parentheses override precedence. Use JSON literals, including double quotes for text, dates, datetimes and UUIDs. Use an exact decimal string to preserve precision. Numeric decimal tokens retain their original digits at the server. An integer operand must be a safe integer token. The [value codec](FIELD_VALUES_GO.md) validates representations without applying current write limits to historical data. Write `not (age isNull)` for a present value. Two accessible null values are equal. A null differs from a non-null value. Ordered and substring comparisons with a null return false. A hidden value remains unknown under negation.

## Dynamic operands

For a deal with an integer quantity and a company whose region defines an integer limit, the following condition selects deals above their regional limit.

```json
{"filter":{"op":"gt","field":"quantity","value":{"field":"company.region.limit"}}}
```

The same condition in text is `quantity > company.region.limit`. An unquoted path reads a value from the candidate row. A quoted string is a literal. The two sides can each use a path. A scalar path can follow single-valued relations within the [installation limit](CALCULATIONS.md#relationship-depth) before a queryable scalar attribute. An inverse one-to-one link counts as one hop and uses its owner's unique key. A self-reference uses the same fixed hop budget. No recursive traversal occurs. A collection cannot implicitly pick a first row. Both attributes must have the same scalar kind. An amount comparison does not convert currencies.

The [path resolver](../../mp-backend/internal/core/metadata/field_path.go) checks the published relation bindings and operation settings. The SQL compiler shares repeated path prefixes and permits up to eight distinct joins in a filter to bound planning cost. Each step checks the source link ID, target object and active target rows. The last attribute receives its own grant check. An empty readable link yields null. A link to an inaccessible row cannot match either a positive or negated test of its value. Left joins retain the original record and a single-valued path cannot duplicate its ID in the count.

## Editor behavior

The [React editor](../../mp-frontend/src/workspace/Filter.tsx) shares one [condition model](../../mp-frontend/src/workspace/filter-model.ts) across record views, candidate pickers, field rules, transitions, workflows, widgets and Rollup conditions. The editor has one permanent root group. A new filter starts with one condition and AND. Each group can switch between AND and OR and add conditions or nested groups. The parent connective joins all its children. Removing a subgroup removes its entire subtree. An empty manual group contributes no predicate when applying active presets. A standalone predicate can round-trip without a redundant AND wrapper. Only the outer conjunction can be split into removable tags. A comparison without a right operand sends no `value`.

Negative comparisons are explicit choices. The model uses `ne`, `notOneOf` and collection `notContains` directly. It encodes the negative text, presence and link operators with the protocol's `not` node around a positive comparison. A set of alternative records on a singular link uses an OR of `has` leaves. Excluding the set negates that whole OR. Older negated groups reopen with the opposite connective and individually inverted comparisons. An inverted ordering or calendar range retains its exact negation because missing values can distinguish it from the opposite ordering. Unknown clauses stay intact when editing a sibling.

The [field catalog](../../mp-frontend/src/workspace/filter-fields.ts) starts with the authorized schema and excludes checklist entries and their storage roles from substitutions. The right-hand substitution menu opens a submenu for each available link and loads its schema on demand, up to `maxHops`. The displayed field path joins localized labels with dots. Only fields matching the left kind and the operator's required cardinality can be selected. The left selector groups paths under **Related fields**. Reopening a saved path loads the required schemas in path order. This avoids requesting every reachable object whenever a list opens. A path through one collection projects a collection of the selected scalar kind. The editor excludes a second collection step, observes the hop limit and qualifies polymorphic targets. A single record is selected by its visible title and submitted by ID. Membership, object type and ordinary text have different operand contracts.

For [candidate filters and related validation](FIELD_VALUES_GO.md#validation-and-related-records), the right-hand **Current card** entries come from a separate owner schema. A selected path uses `{"source":"limit"}` or `{$source.limit}` in Fx. A candidate reference uses `{"field":"limit"}`. The [picker](RECORD_CARDS.md) supplies the source identity and any private draft revision separately. A [saved view](RECORD_VIEWS.md#view-filters-and-smart-filters) has no owner card. [Rollup conditions](CALCULATIONS.md#filtering-a-rollup) have a narrower set of deterministic inputs.

## Computed, compound and polymorphic inputs

A filter can name a stored or virtual [computed field](CALCULATIONS.md#computed-fields-in-go) by key. The inferred result kind determines the operators. A query on a stored Lookup compares the captured value. A query on a virtual calculation evaluates the current inputs within the SQL statement. Reading the calculated result uses its [independent field policy](CALCULATIONS.md#reading-from-either-api). Naming an input explicitly in a query still requires access to that input. The query also checks whether the result itself is filterable. A sort can use the computed field's local key, subject to the sort setting. Hidden terms sort as null and contribute no private value to a cursor.

Use `$source` to test an authorized calculation on a card. For a draft, the [private evaluator](../../mp-backend/internal/postgres/rule_draft.go) reads submitted assignments and the current linked records. A one-time capture preserves the first copy. The relation-change mode compares the complete identity path, including any intermediate record. Previewing a change never commits a new copy. A missing input, denied dependency or oversized graph must be resolved before relying on the result.

For a compound field, choose an attribute using its generated key. For example, `amountCurrency = "EUR" and amountValue > "100"` checks both parts of a single amount. For a collection of items with unit and count components, `linesUnit contains "box"` compares the unit of each item. `SUM({linesCount})` instead reduces its counts. Each projection requires permission on the corresponding attribute. Two membership conditions can refer to different items.

To follow a polymorphic relation or use `has` or `isNull` on its logical link, choose a target from its allowlist. For a single link, another active target type yields unknown. Use `isNull` on the type attribute to test for no target of any type. Add `:` and the target's technical object key to the link name. A fixed-target link rejects this qualifier. The query requires access to the ID, type and selected target. This syntax belongs to query paths. A published calculation continues to require fixed-target paths.

| Filter | Meaning |
| --- | --- |
| `owner:Company.name = "West"` | Follow the owner only when it is a Company. A different target type cannot match the comparison or its negation. |
| `members:Deal.stage contains "won"` | Check visible Deal members. Other target types do not contribute. |
| `members:Deal has "16cfba19-13f1-4524-9264-0b79d2694e55"` | Match one visible Deal by ID. |
| `{"expr":"MAX({members:Deal.due})","op":"gte","value":"2026-03-01"}` | Compare the latest visible due date with a date literal. |

## Filter by object type

Use the [record schema](QUERY_API_GO.md#record-schema-for-editors) to build the right-hand selector. Find the attribute with `role: "type"` on the chosen relation. Submit its `key` as `field`. Show the intersection already supplied in `filterTargets`, using translated labels for display and exact, case-sensitive object keys for comparison. The server checks each literal against the published relation, the object's filter policy and the caller's read access. An unknown, disallowed or unreadable key invalidates the whole condition. The selector needs no record search or new endpoint.

For a single field named `parent`, the generated attribute is `parentParentType`. The reserved shorthand `parentType` works in filters, including `parentType == Order` and `parentType oneOf [Order,Project,Payment]`. Double-quoted object keys work too. For a field named `owner` use `ownerParentType`. A type test needs no `:Order` suffix. The following request selects records linked to any of three object types.

```json
{"filter":{"field":"parentParentType","op":"oneOf","value":["Order","Project","Payment"]}}
```

| Left operand | Operators | Right operand |
| --- | --- | --- |
| Single type (`objectType`) | `eq`, `ne` | One key, e.g. `"Order"`, or a scalar type reference |
| Single type | `oneOf`, `notOneOf` | Array of keys or a collection of types |
| Single type | `isNull` | Omit `value` to check for an empty link |
| Multiple types (`objectType[]`) | `contains`, `notContains` | One key or a scalar type reference |
| Multiple types | `isNull` | Omit `value` to test for no visible members |

For `parent_many` named `links`, use `linksParentTypes contains Order`. The shorthand for a multiple field named `parent` is `parentTypes`. A projection like `items.ownerParentType contains Order` uses two hops. Reading the type consumes one hop because it checks the target identity. Each visible link contributes its own type. A negative membership test checks absence among visible members. Use `{"field":"ownerParentType","op":"eq","value":{"source":"parentType"}}` to match the type on an open record or private draft. A candidate reference uses `{"field":"parentType"}` as the value. Ordinary text attributes, display labels, UUIDs, substring tests and ordering are incompatible with type comparisons.

The wire kind of a type attribute remains `text` or `json`. Only the comparison uses the semantic type above. Read a single value at its attribute key and multiple values from each item's `parentType`. SQL resolves the object key through the target identity and reuses a single join for repeated scalar conditions. Access to both the link ID and type is required. An unreadable single target is unknown even for `not`, `isNull` and source substitutions.

For a qualified path such as `owner:Company.name`, an owner of a different type is unknown. A readable empty link yields null. After a collection hop, a mismatched member is excluded, while a genuine null counts toward `COUNTBLANK` and never matches membership. The same rules apply to candidate queries, draft checks and saves. A group can combine `has` with `COUNT` on the same to-many link in either order. The rule engine binds both to the same collection of UUIDs.

Archiving a target removes it from the active graph. A single link to that target behaves like an empty link in path and type conditions until the target is restored. The [SQL predicate](../../mp-backend/internal/postgres/query_filter.go) checks the deletion marker because the stored reference survives in the trash. An active target hidden by permissions remains unknown.

## Membership and grouping

Scalar membership and collection membership are opposite directions of the same comparison. For example, `region oneOf ["north", "west"]` compares a scalar with two literal values. The equivalent reference forms `region oneOf $source.allowedRegions` and `allowedRegions contains $source.region` place the collection on different sides of the comparison. The [source contract](QUERY_API_GO.md) identifies a saved card or a specific revision of a private draft.

Use `notOneOf` and `notContains` for the negative forms. Exact text membership is case-sensitive. Scalar text `contains` remains a case-insensitive substring test. A missing collection is empty and a null scalar matches no item. Negation reverses these results for accessible operands. A literal list may contain up to 2,048 compatible non-null members within the overall filter budget. A to-many link contributes visible UUIDs for its selected target. Checking its targets consumes one of the two allowed hops.

Groups can contain other groups. For example, `(region = "north" or region = "west") and rank > $source.minimum` applies the threshold to both regions. A visual editor sends one `and` node containing an `or` node and the threshold comparison. Group boundaries determine the result. The API accepts a nested tree, with no external node references or cycles.

## Numeric expressions in the filter editor

A comparison has two independently editable operands. Keep the operator and parent group when switching a scalar operand to Fx. An expression can refer to an attribute path, prefixing an open-card reference with `$source.`. Keep the prior selection locally so switching back does not discard the user's formula. Send only the active representation. Mode flags, editor IDs and incomplete rows have no place in the request.

| Editor state | JSON comparison |
| --- | --- |
| Two ordinary operands | `{"field":"qty","op":"gt","value":2}` |
| Fx on the left | `{"expr":"qty * price","op":"gt","value":"10.50"}` |
| Fx on the right | `{"field":"price","op":"gt","value":{"expr":"$source.limit - used"}}` |
| Fx on both sides | `{"expr":"qty * price","op":"gt","value":{"expr":"$source.limit - used"}}` |

For the last example, a quantity of 3 at 4.25 gives 12.75. With 2 already used against an open card limit of 14, the row matches because 12.75 exceeds 12. A limit change to 15 removes the match. The [complete request and pagination example](QUERY_API_GO.md) includes the source identity and draft revision. Formula inputs can be omitted from the requested display columns. The response carries no intermediate values.

### Selecting compatible operations

1. Start with readable, filterable attributes from the current catalog. Use keys, including the component key of a compound field. Display labels can change independently. Offer membership on projected values separately from numeric aggregates.
2. With either Fx enabled, offer `eq`, `ne` and `isNull` on scalars. Omit the right side for `isNull`. Allow ordered comparisons for text, numbers, dates and datetimes. Text also supports `contains`, `startsWith` and `endsWith`. Arithmetic accepts only numeric inputs. An Fx comparison promotes integers to exact decimal. All other comparisons require matching kinds. Use an aggregate to convert a collection to a scalar. Amount attributes supply numbers without currency conversion.
3. For an ordinary right operand in an Fx comparison, send a compatible scalar literal, `{"field":"price"}` or `{"source":"limit"}`. Preserve decimal input as text through editing and serialization. A JavaScript binary float can lose digits before the request reaches Go.
4. Use the JSON `filter` tree for Fx, including inside nested groups. The standalone `filterText` language only handles ordinary conditions. Do not flatten groups or rewrite a formula into text comparisons.

### Grammar and evaluation

The [formula parser](../../mp-backend/internal/core/expressions/formula/formula.go) accepts numeric literals, scalar paths, `$source.` paths, parentheses, unary minus, arithmetic and numeric comparisons. Unary minus binds first, then multiplication and division, then addition and subtraction from left to right. A numeric comparison (`=`, `!=`, `<`, `<=`, `>`, `>=`) follows arithmetic and returns a boolean. Do not chain comparisons. Whitespace between tokens is insignificant. Write `0.5`, with a leading digit and a period. Exponents, thousands separators, leading zeroes on multi-digit integers and unary plus are unsupported. Function arguments are separated by commas. See [functions and aggregation](#functions-and-aggregation). A numeric token uses the record decimal codec with at most 1,000 characters.

A formula has up to 31 nodes, 16 leaves and depth 10. Its nodes count toward the 64-node budget for the entire filter. Each literal, path, call or binary operation counts once. Literals and paths are leaves. Unary minus expands to subtraction from zero. Parentheses also consume parser nesting depth. These limits bound both planning and the scale of a product of up to 16 decimal inputs.

The [Go evaluator](../../mp-backend/internal/core/expressions/formula_evaluate.go) and [SQL compiler](../../mp-backend/internal/postgres/query_formula.go) share parsed operands. SQL casts before multiplication so even large integer products remain exact. Neither side rounds intermediate results to display precision. Multiplication and POWER enforce the same [intermediate product budget](CALCULATIONS.md#exact-products) before a condition selects its branch. Each division rounds once to 24 decimal places, with ties away from zero. For example, `1 / 3 * 3` yields `0.999999999999999999999999`. A null numerator becomes zero. A null or zero denominator fails the calculation. The SQL helper uses one extra truncated digit and defers constant division until execution so an unselected `IF` branch cannot fail during planning.

For example, send `{"expr":"IF(qty > 0, ROUND(cost / qty, 2), 0)","op":"gt","value":"1.00"}`. An accessible null quantity fails the ordered comparison and selects the last argument. Null equals null and differs from zero. A hidden condition gives unknown without evaluating either branch. Both branches must pass path authorization and type checking before execution.

A fixed `currency` setting gives the amount a known denomination during binding, including through a projected or computed field. Mixing different fixed currencies in an arithmetic operation, comparison, numeric aggregate or conditional result raises a validation error. Dividing two amounts in the same fixed currency gives a ratio. Counts and separate template insertions carry no currency. Variable-currency amounts remain decimals. Guard them with `IF(SAME_CURRENCY({cashCurrency}, {costCurrency}), {cashValue} - {costValue}, 0)` when a mismatch should yield zero. No conversion or exchange rate is implicit.

| Input state | Expected behavior |
| --- | --- |
| Accessible null price | `price` is null, so equality with zero is false. `price + 0` is zero because arithmetic consumes null as zero. |
| Hidden price on this row | Even `price * 0` gives an unknown comparison. Negation preserves unknown. A separate true branch in an OR can admit the row. |
| Missing client dependency | Keep evaluation pending until the client has the input. Omission from a page projection says nothing about the stored value. |
| Invalid path, unsupported syntax or incompatible type | The server rejects the request. The current error envelope cannot identify a node or character range. Preserve the editor state and show a query-level error unless local validation can locate the problem. |

## Functions and aggregation

[Discover the signatures](QUERY_API_GO.md#discover-functions-for-an-expression-editor) before suggesting a call. The [registry](../../mp-backend/internal/core/expressions/formula/functions.go) supplies the same ordered arguments and constraints to validation and to both HTTP APIs. Function names are case-insensitive. Paths are case-sensitive. Numeric results, including counts, use exact decimals. Date and datetime extrema retain their input kind.

### Input representation

The [editor compiler](../../mp-backend/internal/core/expressions/formula/program.go) takes one UTF-8 string from a code editor. A complete field path goes inside single braces. Examples include `{qty}`, `{company.region.limit}` and `SUM({deals.price})`. The open-card reference `{$source.limit}` requires a source context, for example [a query with a saved card or browser draft](QUERY_API_GO.md#compare-numeric-expressions-and-continue-a-page). Use the published attribute and relation keys. A translated label may be rendered over the reference in Monaco without changing the underlying string. The API does not require Monaco or a particular editor document model.

The `expr` operands of a record query also accept these braces. They continue to accept the earlier `qty * price` and `[qty] * [price]` spellings. For a formula in a metadata file always insert braces around paths. A word without braces in a label is literal text. A text template cannot be used as a numeric query operand.

### Editor expressions and text templates

| Editor source | Program result |
| --- | --- |
| `{qty}` | The declared scalar kind of qty, independent of the current row. |
| `{qty} * {price}` | Decimal multiplication. |
| `{{ {qty} * {price} }}` | Same decimal. A lone block keeps its type. |
| `Total {{ ROUND({qty} * {price}, 2) }}` | Text with a computed decimal insertion. |
| `Total {qty} * {price}` | Text with two direct insertions and a literal multiplication sign. |
| `{name} - {qty}` | Text with a literal separator when name is text. |
| `{{ {name} - {qty} }}` | Error when name is text. A block requires a valid expression. |
| `{{ {family} + IF(COUNT({given}) > 0, " " + {given}, "") }}` | Append a space and a given name only when the given name is present. A missing family name yields null. |
| `{{ SUM({deals.price}) }} / {{ COUNT({deals}) }}` | Two computed insertions separated by a literal slash. |

The compiler first tries an entire scalar expression. Numeric operators require compatible numeric operands. A direct text field can instead form a label with literal separators. Ordinary text around insertions, multiple blocks or text outside a block produce a text template. Spaces outside a block count as text. Put all arithmetic in double braces when writing a label. For example, `{{{qty} * {price}}}` is valid but spaces inside the outer braces improve readability. Inside a block, single braces still denote fields. Nested blocks, unmatched braces and unaggregated collections as outputs are errors. There is no literal brace escape in this version. Incomplete arithmetic and unknown calls such as `{qty} +` and `UNKNOWN({price})` are rejected. The compiler reserves function-like text in a plain label without blocks.

Double-quoted JSON strings are text literals in formulas, including formulas outside explicit editor blocks. For example, `JOIN({artists.name}, ", ")` joins with a comma and a space. Quotes, backslashes and control characters use JSON escaping. Braces inside a quoted string are data. A zero code point is invalid. Quotes in ordinary text between template insertions remain literal. The compiler binds `+` on two text operands to a `concat` instruction inside an explicit block. Both Go and PostgreSQL return null if either operand is null. A direct insertion into a larger template still renders a null value as empty text. This syntax does not extend the numeric query-filter grammar.

The entire string is limited to 16 KiB, with up to 64 nodes including a template root and literal segments. Each calculation has the individual formula limits above. The [published field description](GO_METADATA.md#field-expression-programs) can include the program generated by the metadata compiler when the [program visibility checks](CALCULATIONS.md#reading-from-either-api) allow disclosure. The [binding step](../../mp-backend/internal/core/metadata/expression.go) checks the calculation policy independently of filter settings. It reads no record values.

### Local execution model for client implementers

For a field, keep the original string for editing. Consume the program from the same authorized metadata revision as the field definitions. The tree loses spelling, redundant parentheses and spacing inside calculations. Invalidate programs on schema or permission changes. A record query sends its filter as a condition tree or filter text for server-side SQL execution. Do not fetch a program for a query or try to reconstruct a filtered page from locally loaded rows.

For example, index `{qty} * {price}` under both dependencies. When qty changes from 2 to 3 with price 12.50, the client can evaluate the same two input nodes and product against its current draft to obtain 37.5. No parser or HTTP round trip is needed on that change. For a template, preserve the order of its parts and treat returned text as plain text. Calculation and presentation are separate. A missing dependency or a partially loaded collection is pending, even when a loaded page happens to be empty. Local sums over one page cannot stand in for the whole collection. The browser executor, localized output formatting and sequence allocation remain separate work.

### Function behavior

| Call | Inputs and result |
| --- | --- |
| `IF({enabled}, {price}, 0)` | Boolean condition and two scalar alternatives of the same kind. Numeric alternatives may mix integers and decimals and return decimal. Only true selects the second argument. False and null select the third. Only the chosen value is evaluated. |
| `SAME_CURRENCY({priceCurrency}, {costCurrency})` | Two text values. Returns true for identical three-letter uppercase codes, null if either is null and false otherwise. |
| `ABS([balance])` | One number. Returns its magnitude or null for a null input. |
| `ROUND([price], 2)` | One number and an optional literal integer from 0 to 24. Default 0. Ties round away from zero. A null value stays null. |
| `SUM([price], [delivery])` | Adds present numbers. Returns zero if none are present. |
| `AVG([deals.price])` | Divides the sum by the number of present values. Rounds once to 24 decimal places, ties away from zero. No present values gives null. |
| `MIN([deals.price])`, `MAX([deals.price])` | Smallest or largest present number, date or timestamp. Returns null if absent. Compare dates by calendar order and timestamps by instant. An input may contain only one time kind. |
| `COUNT([deals])` | Number of visible related records. An empty relation gives zero. |
| `COUNT([deals.price])` | Number of present prices, including zero and repetitions. |
| `COUNT_DISTINCT([deals.price])` | Number of different present values. Decimal 1.20 and 1.2 count once. Text comparison is case-sensitive. |
| `COUNTBLANK([deals.price])` | Number of accessible null values. Zero, false and empty text are present. An empty relation gives zero. |

Each aggregate accepts one collection or one or more compatible scalar arguments. Do not mix a collection with another argument. Use `SUM([deals.price]) + [delivery]` to add delivery once. Integer and decimal scalars can mix. The three counting functions also accept a single other supported scalar kind across their arguments. A projected value contributes once per visible member, even if multiple members point to the same target. Hidden members and inaccessible projected values contribute nothing, including to the blank count. A hidden collection on a candidate makes the comparison unknown.

For three visible deals with prices 15, null and 15, the record count is 3, the price count is 2, the distinct count and blank count are both 1, the sum is 30 and the average is 15. A null passed directly to an aggregate is skipped by SUM. Passing it through arithmetic first, as in `AVG([a] + 0, [b])`, turns it into a present zero.

### Query execution

A company query can test a maximum together with an ordinary membership check.

```json
{
  "fields": ["name"],
  "filter": {"op":"and","args":[
    {"expr":"MAX([deals.price])","op":"gt","value":"100000"},
    {"field":"deals.stage","op":"contains","value":"open"}
  ]}
}
```

The most expensive deal and the open deal may be different records. An aggregate uses the whole accessible collection. Inline aggregate functions have no inner filter argument. A [filtered Rollup](CALCULATIONS.md#filtering-a-rollup) selects individual members in the field definition before computing the aggregate. The [SQL adapter](../../mp-backend/internal/postgres/query_calls.go) reduces each collection in its own correlated subquery, sharing [relation visibility](../../mp-backend/internal/postgres/query_collection.go) with membership checks. This avoids multiplying the root rows or changing pagination. For AVG it retains one extra truncated decimal digit before rounding so PostgreSQL's automatic division scale cannot change a tie. The [Go evaluator](../../mp-backend/internal/core/expressions/formula_calls.go) consumes preloaded data, retaining a set only for distinct counts. See [stored and draft cases](../../mp-backend/internal/postgres/query_aggregate_input_test.go).

### Browser parity examples

The portable [JSON examples](../../mp-backend/internal/core/expressions/testdata/filter-cases.json) include typed inputs, comparison trees and expected truth values. They are test data for a preloaded resolver. Only the `filter` property of each case belongs in the query body. Bind paths against the candidate and the latest local card snapshot, including unsaved edits. When a linked value changes, invalidate dependent results. An input marked `inaccessible` never contributes a value. Only `true` selects a row. The [Go contract test](../../mp-backend/internal/core/expressions/contract_test.go) reads this same file. A future browser evaluator can run these examples without a database. The server independently checks permissions and the referenced revision.

## Authorization and execution

The [text parser](../../mp-backend/internal/core/expressions/text.go) produces the same tree consumed by the [SQL compiler](../../mp-backend/internal/postgres/query_filter.go) for JSON. Only catalog-derived column names and known SQL operators enter the statement. Operands are bound separately. Unsupported expressions fail before row retrieval. No fallback scans records in application memory.

When a condition traverses a relation, candidate selection and save both require the link ID, the type for a polymorphic link, access to the target row and the referenced value. Visibility of the link's display name is independent. For example, a user can filter on `customer.limit` with `customerName` hidden. A condition on `customer.name` still requires read access to that target field.

The compiler requires visible, filterable metadata, record readability and a read grant for the attribute. An explicit `settings.query.filter: false` disables the operation. API keys also respect field API restrictions. A field unavailable to the caller is rejected. For a grant that varies by row, SQL evaluates the comparison only under the matching grant. A hidden comparison has unknown truth even for `isNull`, so negation cannot turn hidden data into a match. An independent true branch of an OR can still admit the row. The [PostgreSQL tests](../../mp-backend/internal/postgres/query_filter_test.go) cover both forms, relation membership and hidden null and non-null values.


## Shared evaluation contract

[Core expressions](../../mp-backend/internal/core/expressions/expression.go) owns condition syntax, valid type pairs and literal conversion. Field references are typed inputs, never string substitutions into SQL. The [in-memory evaluator](../../mp-backend/internal/core/expressions/evaluate.go) consumes a resolver over preloaded values. It cannot issue database queries. An authorized caller supplies the value kind and distinguishes an empty value from an inaccessible input. SQL uses a guarded comparison and three-valued logic for the same distinction. Equality handles null explicitly. Text ordering in predicates uses byte order and case-insensitive operations use PostgreSQL's built-in `pg_c_utf8` simple case mapping. The [parity test](../../mp-backend/internal/postgres/query_filter_test.go) checks the same expressions against stored and in-memory inputs.

The shared condition tree is the basis for field rules, relation selection and aggregate predicates. Consumers must bind and authorize all dependencies before evaluation, including branches skipped by short-circuit evaluation. A collection requires explicit semantics for which rows contribute to a comparison or aggregate. Keep collection reduction in a separate scoped query so multiple child sets cannot multiply the root rows. A query can compare a published template's text result. Inline Fx accepts scalar formulas. Browser execution is a separate integration.

## Comparing values from multiple related records

A company can have several deals. In the filter editor `deals` is a collection of record IDs and `deals.price` is a collection of scalar prices. Selecting `price` changes the type of the member the user can compare. It does not add a column to the result. For a company with three deals priced at 100, 150 and 150, the following filter returns that company once. Here `price` is a decimal attribute.

```json
{
  "fields": ["name"],
  "filter": {"field":"deals.price","op":"contains","value":"150"},
  "includeTotal": true
}
```

The text form is `deals.price contains 150`. Use `notContains` to select companies with no matching visible price. To compare a company's own decimal budget with the same collection, send `{"filter":{"field":"budget","op":"oneOf","value":{"field":"deals.price"}}}`. Its inverse is `budget notOneOf deals.price`. Use the same scalar type on both sides. A collection cannot be used directly with `=`, compared to another collection or implicitly reduced to one member.

For a picker on an open company card, use the [source contract](QUERY_API_GO.md) to compare a candidate's price to the company's deal prices. This example uses a private draft.

```json
{
  "source": {"object":"Company","id":"439d64f1-2432-4453-a3ba-911d5c9ca0cc","draftRevision":3},
  "fields": ["name","price"],
  "filter": {"field":"price","op":"oneOf","value":{"source":"deals.price"}}
}
```

The text equivalent is `price oneOf $source.deals.price`. The [source reader](../../mp-backend/internal/postgres/query_source.go) takes current values from tracked draft members and loads the other authorized members in batches. Restart the picker with the new draft revision when a pending value changes.

- A projected path allows one to-many link and single-valued links before or after it within `maxHops`. Examples include `company.deals.price` and `deals.product.code`. A second collection, an unqualified polymorphic hop or exceeding the hop limit is invalid.
- Visible members with missing or inaccessible prices supply no match. A readable empty collection satisfies the negative test. If the collection itself is hidden for a candidate, neither polarity selects that row. The editor must never treat an unavailable input as proof that the collection is empty.
- The [SQL compiler](../../mp-backend/internal/postgres/query_collection.go) uses an existence check for each candidate collection predicate. The count and page retain one row per candidate even if several members match. Each separate membership check consumes a join from the query budget, plus one if it traverses a further link inside that check. The single-valued prefix can be shared.
- An `or` group of `has` comparisons on the same relation and target uses a single authorized membership check. For example, nine eligible owners consume one join. The compiler validates all nine operands and passes an array of IDs to the same visible-target query. Negating the group preserves the link's access check. The original operands remain available to the [saved-view validator](../../mp-backend/internal/postgres/views_access.go), which checks the visibility of each literal ID. Every alternative still counts toward the predicate size limits.
- Two predicates such as `deals.price contains 150 and deals.stage contains "won"` may match **different deals**. This syntax does not express a requirement that both conditions hold on the same child.

## Actor, instant and calendar date

A right operand can request the authenticated subject UUID (`{"context":"actor"}`), the evaluation instant (`{"context":"now"}`), a calendar date (`{"context":"today"}`) or a calendar period (`{"context":"currentYear"}`). In a text filter use `createdBy has $context.actor`, `deadline < $context.today` or `createdAt = $context.previousMonth`. A quoted string stays literal.

Use `eq` or `ne` on a date or datetime field with `currentWeek`, `currentMonth`, `currentQuarter`, `currentYear`, `previousWeek`, `previousMonth`, `previousQuarter` or `previousYear`. Each interval starts at midnight and excludes the next interval's start. Weeks begin on Monday and calendar quarters begin in January, April, July and October. A date compares directly with the calendar dates. A datetime compares with the corresponding instants. The compiler expands equality into two inclusive-lower and exclusive-upper comparisons joined by `and`. Inequality uses the two outside comparisons joined by `or`. A missing value matches neither operator. Each period consumes three predicate nodes and one additional level.

The [filter editor](../../mp-frontend/src/workspace/Filter.tsx) offers the current user for `has` targeting `User`, today's date for date fields, the current time for datetime fields and compatible periods for both. New calendar conditions use UTC regardless of the viewer's location. In JSON, `today` and periods accept an explicit IANA `timeZone` such as `Europe/Moscow`. The host setting `Local` is rejected. Reopening a saved condition preserves its original zone, including an omitted zone. Clearing the selection restores the literal previously entered in the same editing session.

```json
{"op":"and","args":[
  {"field":"createdBy","op":"has","value":{"context":"actor"}},
  {"field":"deadline","op":"lt","value":{"context":"today","timeZone":"Europe/Moscow"}}
]}
```

Keep the operand in saved views and field conditions. The [evaluation environment](../../mp-backend/internal/core/expressions/context.go) gets a new actor and instant for each transaction. The count, SQL selection and in-memory conditions share those inputs. A second page, retry or subsequent save may cross midnight. An integration uses the API subject. Field permissions and compatible types still apply. The browser may show a local preview but cannot substitute a subject or change the server clock. Context does not create stored field dependencies.
