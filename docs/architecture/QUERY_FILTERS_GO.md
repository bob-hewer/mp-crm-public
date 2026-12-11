# Filtering records in Go

Both `POST /api/web/records/{object}/query` and `POST /api/v1/records/{object}/query` accept one optional filter in the JSON body. The browser uses its session, trusted origin and CSRF header. An integration supplies a Bearer key with `records:read` and the API user's object and field grants. See the [API boundaries](../ARCHITECTURE.md#browser-and-integration-api-contracts) and [record permissions](ACL.md#go-record-api).

A filter selects rows independently of the fields requested for display. A table can show invoice titles while filtering on amounts. The filter still requires permission to use those amounts. Page reads and counts use the same predicate before the cursor is applied.

## Two forms of the same expression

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
| `eq`, `ne` | `=`, `!=` | Compare stored text, integer, decimal, date, datetime, boolean or UUID values. |
| `lt`, `lte`, `gt`, `gte` | `<`, `<=`, `>`, `>=` | Ordered comparisons for text, numbers, dates and datetimes. |
| `contains`, `startsWith` | `contains`, `startsWith` | Case-insensitive literal text using PostgreSQL lowercasing. Percent and underscore are ordinary characters. |
| `isNull` | `isNull` | Omit `value`. Tests for a missing scalar. Empty text is present. |
| `oneOf`, `notOneOf` | `oneOf`, `notOneOf` | Compare one scalar to a list or collection of its own type. |
| `contains`, `notContains` on a collection | `contains`, `notContains` | Compare whole members against one scalar. |
| `has` | `has` | Match a fixed-target relation by one canonical UUID string. |

For a scalar, `field` names the stored attribute, for example `amountValue` on a currency field. For `has`, use the logical relation field, for example `{"field":"team","op":"has","value":"16cfba19-13f1-4524-9264-0b79d2694e55"}`. Forward and inverse relations use their published storage binding. A deleted or inaccessible target row cannot establish membership. The caller must be able to read the target object. Polymorphic references, JSON, collections of compound values and calculated results have no filter operator here.

Text uses case-sensitive field keys and case-insensitive operator words. Negation binds tightest, followed by conjunction, then disjunction. Parentheses override precedence. Use JSON literals, including double quotes for text, dates, datetimes and UUIDs. Use an exact decimal string to preserve precision. Numeric decimal tokens retain their original digits at the server. An integer operand must be a safe integer token. The [value codec](FIELD_VALUES_GO.md) validates representations without applying current write limits to historical data. Write `not (age isNull)` for a present value. Two accessible null values are equal. A null differs from a non-null value. Ordered and substring comparisons with a null return false. A hidden value remains unknown under negation.

## Dynamic operands

For a deal with an integer quantity and a company whose region defines an integer limit, the following condition selects deals above their regional limit.

```json
{"filter":{"op":"gt","field":"quantity","value":{"field":"company.region.limit"}}}
```

The same condition in text is `quantity > company.region.limit`. An unquoted path reads a value from the candidate row. A quoted string is a literal. The two sides can each use a path. A path has at most two fixed, single-valued relations followed by a stored scalar attribute. A self-reference uses the same fixed hop budget. No recursive traversal occurs. A collection cannot implicitly pick a first row. Both attributes must have the same scalar kind. An amount comparison does not convert currencies.

The [path resolver](../../mp-backend/internal/core/expressions/path.go) checks the published relation bindings and operation settings. The SQL compiler shares repeated path prefixes and permits up to eight distinct joins in a filter to bound planning cost. Each step checks the source link ID, target object and active target rows. The last attribute receives its own grant check. An empty readable link yields null. A link to an inaccessible row cannot match either a positive or negated test of its value. Left joins retain the original record and a single-valued path cannot duplicate its ID in the count.

## Membership and grouping

Scalar membership and collection membership are opposite directions of the same comparison. For example, `region oneOf ["north", "west"]` compares a scalar with two literal values. The equivalent reference forms `region oneOf $source.allowedRegions` and `allowedRegions contains $source.region` place the collection on different sides of the comparison. The [source contract](QUERY_API_GO.md) identifies a saved card or a specific revision of a private draft.

Use `notOneOf` and `notContains` for the negative forms. Exact text membership is case-sensitive. Scalar text `contains` remains a case-insensitive substring test. A missing collection is empty and a null scalar matches no item. Negation reverses these results for accessible operands. A literal list may contain up to 2,048 compatible non-null members within the overall filter budget. A fixed to-many link contributes visible UUIDs. Checking its targets consumes one of the two allowed hops.

Groups can contain other groups. For example, `(region = "north" or region = "west") and rank > $source.minimum` applies the threshold to both regions. A visual editor sends one `and` node containing an `or` node and the threshold comparison. Group boundaries determine the result. The API accepts a nested tree, with no external node references or cycles.

## Authorization and execution

The [text parser](../../mp-backend/internal/core/expressions/text.go) produces the same tree consumed by the [SQL compiler](../../mp-backend/internal/postgres/query_filter.go) for JSON. Only catalog-derived column names and known SQL operators enter the statement. Operands are bound separately. Unsupported expressions fail before row retrieval. No fallback scans records in application memory.

The compiler requires visible, filterable metadata, record readability and a read grant for the attribute. An explicit `settings.query.filter: false` disables the operation. API keys also respect field API restrictions. A field unavailable to the caller is rejected. For a grant that varies by row, SQL evaluates the comparison only under the matching grant. A hidden comparison has unknown truth even for `isNull`, so negation cannot turn hidden data into a match. An independent true branch of an OR can still admit the row. The [PostgreSQL tests](../../mp-backend/internal/postgres/query_filter_test.go) cover both forms, relation membership and hidden null and non-null values.


## Shared evaluation contract

[Core expressions](../../mp-backend/internal/core/expressions/expression.go) owns condition syntax, valid type pairs and literal conversion. Field references are typed inputs, never string substitutions into SQL. The [in-memory evaluator](../../mp-backend/internal/core/expressions/evaluate.go) consumes a resolver over preloaded values. It cannot issue database queries. An authorized caller supplies the value kind and distinguishes an empty value from an inaccessible input. SQL uses a guarded comparison and three-valued logic for the same distinction. Equality handles null explicitly. Text ordering in predicates uses byte order and case-insensitive operations use PostgreSQL's built-in `pg_c_utf8` simple case mapping. The [parity test](../../mp-backend/internal/postgres/query_filter_test.go) checks the same expressions against stored and in-memory inputs.

The shared condition tree is the basis for field rules, relation selection and aggregate predicates. Consumers must bind and authorize all dependencies before evaluation, including branches skipped by short-circuit evaluation. A collection requires explicit semantics for which rows contribute to a comparison or aggregate. Keep collection reduction in a separate scoped query so multiple child sets cannot multiply the root rows. Formula evaluation, saved field rules and collection reductions are separate integrations. The current query operations support candidate-relative conditions, explicit membership and a single source graph. They have no aggregate operator.
