# Calculations

A calculation belongs to the published definition of a field. Its [compiled program](GO_METADATA.md#field-expression-programs) binds paths and result types once per catalog revision. A record request supplies the current values. Stored calculations also need a write plan so that changes to another row can reach their dependents.

## Relationship depth

[Installation startup](../../mp-backend/internal/app/installation.go) reads [`MP_EXPRESSION_MAX_HOPS`](../../mp-backend/README.md#environment-variables) and the [accepted catalog, saved views, active automation and pending workflow versions](../../mp-backend/internal/postgres/expression_hops.go) in one database snapshot for the saved state. The [path scan](../../mp-backend/internal/core/expressions/hops.go) counts relationship steps, including a terminal relationship identity. A Rollup predicate starts at its member and consumes the remaining budget. The scan excludes unsaved drafts. Before migration, the scanner normalizes [legacy creation settings](GO_METADATA.md#manual-creation) in memory and leaves the stored definition intact. A database read error or an invalid accepted catalog stops startup so that the server cannot silently lower the limit.

The publication service fixes the greater depth on the compiler until the next startup. New imports and edits use that same limit. The browser receives `maxHops` in record schemas and manager metadata. The [calculation editor](../../mp-frontend/src/workspace/builder-calculation.ts) builds the first two levels within this limit. It expands deeper paths when opened or already referenced, so a cycle does not enumerate the graph up to an arbitrarily high configured value. The environment endpoint returns the configured `value` and running `effective` depth separately. Display-only related columns retain [their independent limit](QUERY_API_GO.md#related-display-fields).

## Formula parsing

The [formula parser](../../mp-backend/internal/core/expressions/formula/formula.go) and [function registry](../../mp-backend/internal/core/expressions/formula/functions.go) define the accepted language. Resolve each path against the published catalog. An author uses technical attribute keys and can traverse relationships within the [installation limit](#relationship-depth). A collection path requires a compatible reduction to produce a scalar field result.

See [grammar and evaluation](QUERY_FILTERS_GO.md#grammar-and-evaluation) for precedence, size limits, exact decimal operations, currency checks and null handling. The limits apply both to the individual formula and to its enclosing expression. Metadata also limits the size of the expanded dependency tree. An invalid definition leaves the current catalog active.

## Expression templates

Use `settings.expressionTemplate.source` to author an expression. The [editor compiler](../../mp-backend/internal/core/expressions/formula/program.go) first tries to interpret a complete scalar expression. A single calculation block preserves the inferred result kind. Text surrounding a block creates a text result. These examples use integer `qty` and decimal `price`.

| Source | Result for 2 at 5.25 |
| --- | --- |
| `{qty} * {price}` | Decimal `10.5` |
| `{{ {qty} * {price} }}` | Decimal `10.5` |
| `Total {{ {qty} * {price} }}` | Text `Total 10.5` |
| `Total {qty} * {price}` | Text `Total 2 * 5.25` |

The [template grammar](QUERY_FILTERS_GO.md#editor-expressions-and-text-templates) explains direct insertions, adjacent blocks and rejected syntax. [Compiler tests](../../mp-backend/internal/core/expressions/formula/program_test.go) cover the corresponding program shape. To add a generated sequence input use a [named number tag](GO_GENERATED_VALUES.md#fields). Its direct insertion into a label can retain leading zeros while arithmetic uses the underlying integer.

## Consumers and compatibility

* The metadata manager receives [publication diagnostics](GO_METADATA.md#field-expression-programs) for an invalid calculation. When a node has a location, the response can identify its UTF-16 range. Preserve the authored text and fall back to the setting path when no range is available.
* A record schema can expose a checked `program` to clients with sufficient access. Evaluate locally only for a supported version, complete inputs and the applicable [capture policy](#storage-and-capture). Use the server value when any requirement is missing.
* Query operands and [field conditions](FIELD_VALUES_GO.md#dynamic-rules) use the [shared filter contract](QUERY_FILTERS_GO.md#shared-evaluation-contract). An operand that reads an open card requires a consumer with a source context. A published calculated field has one root and cannot read `$source`.
* Different consumers may permit different operations. Use [function discovery](QUERY_API_GO.md#discover-functions-for-an-expression-editor) for suggestions and the receiving operation's validation rules before saving. A partial page of related records cannot establish a collection aggregate.

## Computed fields in Go

The Go backend binds Expression, Lookup and Rollup to the same [typed program](GO_METADATA.md#field-expression-programs). A Lookup is a scalar path and a Rollup applies one aggregate to a collection. The compiler checks the path, calculation policy, result kind and dependencies during publication. It rejects cycles and bounds the expanded program to 4,096 nodes, including repeated uses of virtual inputs. An ordinary input retains its declared column type and value when a program reads it.

An ordinary field can also own a calculation through `settings.formula`. With `enabled: true`, the server fills its existing columns and the record schema disables manual creation and update of that field. Its declared type, renderer, title eligibility and read permissions stay in force. A disabled formula leaves the field under its ordinary write policy. A [creation default](FIELD_VALUES_GO.md#creation-defaults) applies only to a new record, while an enabled formula follows subsequent input changes.

The following fragment defines fields on a purchase with an existing single `customer` relation and numeric `qty` and `price` fields.

```json
{
  "name": {
    "type": "short_text",
    "settings": {
      "required": false,
      "formula": {"enabled": true, "expression": "Purchase for {customer.name}"}
    }
  },
  "amount": {
    "type": "expression",
    "settings": {
      "materialized": true,
      "expressionTemplate": {"source": "{qty} * {price}"}
    }
  },
  "caption": {
    "type": "expression",
    "settings": {"expressionTemplate": {"source": "Total {{ ROUND({amount}, 2) }}"}}
  },
  "address": {
    "type": "lookup",
    "settings": {
      "materialized": true,
      "calculation": {"path": "customer.address", "mode": "copy_on_relation_change"}
    }
  }
}
```

With a reciprocal collection called `purchases`, this field totals the customer's purchases that have a positive amount.

```json
{
  "spent": {
    "type": "rollup",
    "settings": {
      "materialized": true,
      "calculation": {
        "path": "purchases.amount",
        "aggregate": "sum",
        "filter": {"field": "amount", "op": "gt", "value": "0"}
      }
    }
  }
}
```

Use technical paths within the [installation limit](#relationship-depth) and a concrete target at each hop. A projected collection can have one plural hop. The Rollup setting accepts `sum`, `avg`, `min`, `max`, `count` and `count_distinct`. SUM and AVG require numeric inputs. MIN and MAX also accept a collection of dates or timestamps and return that scalar kind. See [function signatures and empty sets](QUERY_FILTERS_GO.md#functions-and-aggregation). The SQL compiler inlines virtual dependencies and reads stored dependencies from their columns, so an expression referencing a captured value sees that exact copy.

### Filtering a Rollup

The optional `settings.calculation.filter` is one [condition tree](QUERY_FILTERS_GO.md#shared-evaluation-contract) evaluated for each active member of the to-many relation. For `purchases`, `purchases.amount` and `purchases.product.price` the condition starts at each purchase. The [builder](../../mp-frontend/src/workspace/BuilderCalculation.tsx) uses that object's authorized schema and clears the condition when switching to another member object. Omit the setting to include all members. A primitive array has no member record and cannot carry this setting.

Combine AND and OR groups with typed comparisons against literals or compatible fields, including membership in a member's scalar list or one role of a collection. The overall relationship limit includes the route to the member. If one hop remains, a condition can follow a fixed single relation or check its active target using `has` with a specific UUID or `isNull`. The smart filter selector omits an entire preset if any condition depends on the viewer, the current time or another unsupported input. Each input must allow both calculation and filtering. Additional plural relations, polymorphic paths, formula operands, request context and source-card values are excluded. Both stored and virtual results must depend only on inputs tracked by the calculation graph.

The [catalog](../../mp-backend/internal/core/metadata/rollup_filter.go) binds both sides of comparisons into the dependency graph so cycles and excessive expansion fail early. The [rule compiler](../../mp-backend/internal/core/expressions/rules.go) checks the predicate types before publication. Changing the predicate rebuilds affected stored results. [SQL](../../mp-backend/internal/postgres/computation_filter.go) and [draft evaluation](../../mp-backend/internal/postgres/rule_inputs.go) filter before projecting and reducing the selected values. The standalone formula program cannot express this step, so the record schema withholds it for filtered Rollups. Use the server result and the private draft preview.

A virtual Rollup can still expose its [subscription sources](GO_PRESENTATION.md#shared-selection-and-invalidation). These include objects referenced only by the member condition, so changing a product's active flag can refresh a count of qualifying purchases. The server includes these dependencies only when the path, aggregate and filter settings are visible and the reader has access to every input across all rows. Hiding a source leaves access to the result under the Rollup field's own read policy.

### Storage and capture

For Expression, Lookup and Rollup, omitting `settings.materialized` selects virtual evaluation. PostgreSQL evaluates the requested result in the current record query. A later read can produce another value even if the record itself has not changed. There is no historical snapshot. With `materialized: true`, the inferred result determines a typed column. A synchronized stored result still follows changes. Only the two capture policies retain historical inputs. [Changing a stored result type](GO_METADATA.md#confirming-a-change-of-stored-result-type) requires a confirmed migration, including when a virtual dependency changes type.

An enabled ordinary formula always runs synchronously. Its target must be optional, without a default, and accept a scalar result. The compiler rejects incompatible kinds, credentials, collections and cycles through ordinary columns. Numeric kinds can cross the integer and decimal boundary when the value fits exactly. A currency target needs a configured code compatible with any statically known denomination. A null result clears both columns. This lets a text field remain the object title and preserves the physical contract for downstream expressions. See the [field value codec](FIELD_VALUES_GO.md) for normalization and constraints.

When an administrator enables a formula, the [field editor](../../mp-frontend/src/workspace/BuilderCalculation.tsx) turns off an editable required flag and clears an existing default in the same draft. It keeps a fixed currency. If the code is missing, it tries the currency of the previous default amount, the field default and the installation default in that order, then the sole available currency. If several choices remain, the administrator must select a currency before saving. A protected setting that prevents these changes blocks activation.

During [whole-system migration](GO_LEGACY_IMPORT.md#whole-system-migration), the server validates and preserves historical values of ordinary fields. It rebuilds inferred result caches against those columns. A subsequent change to an input triggers normal recalculation. A record editor must omit these read-only columns when submitting changes.

| Lookup mode | Allowed storage | Select A with address X | Edit A to Y | Switch to B with address Z | Clear the link |
| --- | --- | --- | --- | --- | --- |
| `sync` (default) | Either | X | Y | Z | null |
| `copy_once` | Stored | X | X | X | X |
| `copy_on_relation_change` | Stored | X | X | Z | null |

A missing link postpones the first capture. A complete path with a null source value captures null. The private JSONB state holds the ordered IDs of the path, including any intermediate record. Replacing either link changes the identity sequence. Saving an unrelated field or resubmitting the same link preserves the copy. Clearing and later restoring a link triggers a new capture in the relation-change mode. A single atomic save observes only the final graph.

### Indexed projections and clocks

The parser separates a numeric segment from relationship hops. The catalog binds it only to a multi-relation with a scalar suffix. SQL selects the requested ordinal. Source graphs preserve blank slots through single links and reconstruct the input order after authorization and batched reads. Lookup and Rollup retain their respective scalar-link and aggregate restrictions.

An indexed filter first ranks readable records. If the projected attribute is hidden, the comparison remains unknown even under negation or a null test. A missing position is an accessible null. In a logical call, the first decisive readable argument skips later inputs. It cannot override an earlier access denial.

Integer powers use exact decimal multiplication. SQL halves the exponent at each step to avoid rounding by the native power function. The allowed range of 0 to 100 limits the recursion to seven steps.

The catalog propagates clock usage when binding dependencies, including both sides of a Rollup condition. The live query checks these dependencies in its selection, filters, ordering and field rules. NOW and TODAY use one UTC clock per evaluation. Go truncates the clock to microseconds before validation. SQL keeps native date and timestamp types until template rendering. A stored calculation cannot follow a clock-dependent virtual result through a member projection.

### Date differences

DATE_DIFF compares UTC instants. Go compares whole Unix seconds and the remaining fraction independently so long intervals cannot saturate a time.Duration. PostgreSQL rounds the absolute numeric epoch of the interval before conversion to bigint. Arithmetic in a filter promotes an integer function result to numeric in the same way as an integer field. NOW and TODAY take no arguments.

DATE_ADD and DATE_SUBTRACT keep the original fraction and shift whole seconds. The Go evaluator checks the offset against the full calendar span before converting or negating it. SQL tests the target epoch relative to year 1 in numeric arithmetic before constructing the result in UTC. The [calendar and duration bounds](../REQUIREMENTS.md#computed-fields) apply inside nested calls too.

### Exact products

The [Go evaluator](../../mp-backend/internal/core/expressions/formula_calls.go) and [PostgreSQL function](../../mp-backend/internal/postgres/expression_sql.go) compute multiplication and integer powers by the same sequence of products and squares. Each intermediate product has a budget of 4096 characters in unsigned plain decimal notation including the point, with redundant fractional zeros discarded. Even the next square fits PostgreSQL numeric before the next check. Field storage limits still apply to the final result.

The installer registers `mpcrm_records.decimal_product` with the division helper. Startup detects a missing function even if the catalog digest has not changed. The stable function defers evaluation until a selected branch needs its operands. An invalid exponent returns NULL. Excessive products raise a numeric range error in writes and filters. In historical projections the function marks overflow with an internal NaN, which the compiler converts to NULL and a separate warning code before any enclosing operation. The first failure on the evaluated path determines the warning, so a division in an unselected branch cannot mask an overflow.

### Ordered collections

The [record graph](../../mp-backend/internal/postgres/relation_order.go) assigns positions under the same transaction and version checks as membership edits. A foreign key has a position for its inverse. An edge has independent source and target positions. A NULL rank keeps pre-upgrade rows before appended rows, ordered by object type and UUID. Projection version 4 adds these nullable columns and rebuilds stored results. Trash retains physical slots. An explicit replacement permutes the active slots after access checks. A stale or unauthorized edit fails atomically. The editor uses a complete replacement only for a changed order with a known baseline and continues to submit membership deltas for ordinary additions and removals.

Record pages, graph previews and SQL projections use those ranks. FIRST, LAST and JOIN consume explicit ordinals. An indexed expression selects the error predicate at that same ordinal. Missing members yield NULL and failures elsewhere in the collection still reach whole-collection aggregates. Ordinary JSON arrays retain native ordinality. A table sort is local to its view.

### Transaction and invalidation

The [calculation plan](../../mp-backend/internal/postgres/computation.go) binds every input attribute and relation hop to its consumers. It orders dependencies before consumers, including a stored field that supplies a snapshot during graph creation. A patch starts with the submitted columns, audit attributes and affected link endpoints. Inserting a record or changing its lifecycle selects the whole affected row. Backward traversal follows relation bindings in batches. The previous and next inverse endpoints both participate, so moving a purchase removes its amount from one customer and adds it to the other. Independent scalar imports refresh a page together inside the import savepoint.

For `qty → cost → total`, changing only the name skips the chain. Resubmitting the same quantity evaluates cost once. If its stored value stays equal, that input triggers no further work. Virtual intermediates propagate changes through their bound paths. The transaction writes changed results and capture state together. A record affected only through a stored result gets one version increment without changing audit inputs.

Before committing a source change, PostgreSQL evaluates affected virtual programs that contain division, multiplication or powers, including comparisons and text templates on linked records. A zero or null denominator in a selected branch rejects the change. The [formula rules](QUERY_FILTERS_GO.md#functions-and-aggregation) still allow a null result and skip the unselected branch of `IF`. The check leaves the virtual result and the dependent record's version untouched.

Publishing a virtual field leaves historical inputs in place. If an existing row has a zero or null divisor, a card or query page omits the failed field and reports `calculation_division_by_zero` in its readable warnings. A dependent virtual field propagates that failure, including through lookups and aggregates. The [SQL projection](../../mp-backend/internal/postgres/computation_sql.go) evaluates a separate nullable diagnostic code so a legitimate null remains distinguishable from a failed result. Correct the input or guard the division with `IF`. Materialization still rejects the invalid definition with `calculation_division_by_zero`.

Publication compares the checked programs and bound paths with the locked previous revision. A label change skips recalculation. A synchronous publication rebuilds changed stored fields and their consumers under the publication lock. An eligible [background schema plan](GO_SCHEMA_PLANS.md) can prepare those results in checkpoints before activation. Existing capture identities preserve historical copies. If a cold publisher cannot compile the prior catalog, it falls back to a full rebuild.

For ordinary formulas the [write step](../../mp-backend/internal/postgres/computation_formula.go) reads evaluated SQL results in bounded pages, checks them with the same codec as the draft preview and writes the normalized attributes together. For example, a fractional result for an integer field fails before PostgreSQL can round it. An invalid target value rejects the transaction with `calculation_failed` when the result can be addressed safely. This adds a read and a write per page. Rebuilding these targets requires synchronous publication because the background plan stages only inferred result columns.

### Result limits and recovery

The [decimal codec](FIELD_VALUES_GO.md) accepts up to 1,000 characters, including the sign and decimal point. Arithmetic trims trailing fractional zeros before checking this limit. A submitted change that overflows an affected numeric result rolls back the write. Publishing a materialized calculation that would store an out-of-range value rolls back the entire publication, including its schema changes. The manager receives `calculation_overflow` at the authored setting, for example `/fields/total/settings/expressionTemplate/source`.

On a record write, show the issue at the result and highlight its `causedBy` fields when present. An example for an edited quantity follows.

```json
{
  "object": "Purchase",
  "id": "30c7e37c-dc90-48a5-b629-79c0243d52c8",
  "field": "total",
  "code": "calculation_overflow",
  "severity": "error",
  "causedBy": [
    {"object": "Purchase", "id": "30c7e37c-dc90-48a5-b629-79c0243d52c8", "field": "qty", "action": "update"}
  ]
}
```

The list identifies readable submitted inputs on the same row. Its order does not indicate edit chronology. If an affected row or field cannot be addressed safely, the response omits those details. For an existing row with an unrepresentable result, the projection omits that value and includes `calculation_overflow` in `warnings` when the result is readable. Keep the remaining values usable. A null result is a separate, valid value.

### Reading from either API

Use the existing [record routes](RECORDS.md#go-record-api) under `/api/web/records/{object}` and `/api/v1/records/{object}`. A detail GET, list, selected fields in POST `/query` and a successful record write all use the same projection. An example excerpt for quantity 2 and price 5.25 follows.

```json
{"values":{"amount":"10.5","caption":"Total 10.5","address":"X"}}
```

Decimal values use strings. Templates trim insignificant decimal zeros, display timestamps in UTC and insert an empty string for null. A calculated value is read-only. Exclude it from submitted record edits even when sending a client preview. Record queries can select, [filter and sort](QUERY_FILTERS_GO.md#computed-compound-and-polymorphic-inputs) these fields using their inferred kind.

Custom types use the same derived `result` attribute. For a lookup or rollup declare the `calculation` setting with `kind` equal to `lookupCalculation` or `rollupCalculation`. The setting contract determines path validation, aggregate behavior and lookup snapshot restrictions regardless of the field type name.

Each computed field has its **own** [read policy](../../mp-backend/internal/postgres/computation_access.go). This applies to built-in and custom result types, stored copies, projections, filters, counts and sorting. Granting access to a result can disclose information derived from its inputs. Administrators must restrict the result itself when necessary. A hidden result is omitted from values and the record schema. Never infer zero or null from omission.

The record schema may include an executable `program` only when the source is shareable and the result, traversed links and all transitive inputs are readable across the relevant objects for every row. The original source is edited in metadata administration. An accessible field without a program is server-evaluated. Ordinary formulas use this server-only path so the draft and the saved value follow the same target codec. Render the returned value, avoid reconstructing its inputs and refresh it on subsequent authoritative responses. A client with a program may evaluate it locally only with complete authorized inputs. A partially loaded list cannot establish a full Rollup. Invalidate cached programs on changes to the metadata revision, user or grants.

### Live card results

The [browser schema](QUERY_API_GO.md#record-schema-for-editors) marks a readable calculated field with `calculated: true`, including ordinary fields with enabled formulas. This hint is independent of permission to read a program, its inputs or any particular row. The key-based integration API omits the hint.

The [React card](../../mp-frontend/src/workspace/useCalculationPreview.ts) shares one preview request between calculated outputs and [server-side field rules](FIELD_VALUES_GO.md#local-updates-from-the-record-schema). After 200 ms without further input it posts to the matching [validation operation](FIELD_VALUES_GO.md#browser-editor). A saved card keeps the current input in the field draft. Each change invalidates the previous preview immediately. After the pause the card asks the field to prepare the latest attributes and compare them with the saved baseline, then sends them with the record version. Only inputs needed for local conditions are decoded immediately. Leaving the field cancels pending preview work. A commit uses the current input independently of that delay. A creation form sends the local changes to the draft root, any detached node IDs and the expected draft revision. Incomplete input and locally rejected edits do not trigger requests. For saved partial collections the field writes through the membership operation and waits for the authoritative update. A replacement list would risk losing unseen members.

The server evaluates the proposed values using its normal calculation policies. This also covers private programs, exact decimals and related data the browser cannot evaluate from one page. Only the matching object and UUID supply calculated attributes to the display. They never enter the write queue or the draft input. A successful response replaces those outputs, including explicit nulls and omissions. Superseded attempts are cancelled. The card checks the attempt identity, metadata revision and record version or draft revision before displaying a result. Changing the input, cancelling an edit or losing access invalidates the preview. While waiting or if the check fails, the underlying authorized projection remains available. The write still performs all of its own checks.

### Private draft results

The browser record API includes the optional read-only `preview` array on a successful `POST /drafts`, `PATCH /drafts/{id}` or `GET /drafts/{id}` under the object route. The existing [draft operations](RECORDS.md#go-record-api) carry the revision. No separate calculation request is necessary. For example, suppose a purchase has a quantity default of 2 and the amount and caption from the earlier example. After entering a price, the response can include the following properties.

```json
{
  "id": "30c7e37c-dc90-48a5-b629-79c0243d52c8",
  "revision": 2,
  "values": {"price": "5.25"},
  "preview": [
    {
      "object": "Purchase",
      "id": "30c7e37c-dc90-48a5-b629-79c0243d52c8",
      "values": {"qty": 2, "amount": "10.5", "caption": "Total 10.5", "address": null}
    }
  ]
}
```

Match an entry to the root or a submitted related node by object and UUID. Its values contain the applied defaults, authorized [generated values](GO_GENERATED_VALUES.md) and available calculated results, including materialized fields. Input remains in the root `values` or `related[].values`. When the user types a quantity, it moves into the input and disappears from the default portion of the preview. Send only the edits and the expected revision. The server rejects a client-supplied `preview`.

When a draft edit overflows a result and the server can identify submitted inputs on that node, PATCH returns HTTP 400 with `action: "draft_patch"`, `issues[].code: "calculation_overflow"` and `causedBy` restricted to this patch. Keep the last accepted revision and show the failed edit locally. For example, changing only price in a product of quantity and price points to price. A read has no edit chronology. Errors outside the current edit can be returned with the preview.

Replace the previous preview and rule hints on each accepted response, including when a property is absent. Discard out-of-order responses with an older draft revision. Omitted values can mean insufficient access or an unavailable calculation. An explicit null is a known empty value. A preview can omit a result when the draft lacks readable inputs even if the saved result is independently readable. A failed calculation can produce an addressed `issues[]` entry with code `calculation_overflow` for numeric range errors or `calculation_failed` for other evaluation failures. Other independent results remain available.

The [draft evaluator](../../mp-backend/internal/postgres/rule_draft.go) and rule states share the authorized graph, normalized inputs and a cache of computed dependencies within the request. The evaluator resolves every declared input, including references in both branches of `IF`. Access to those inputs is necessary for preview even though arithmetic executes only in the selected branch. The graph evaluates new nodes and their links, including proposed inverse membership. Only submitted nodes receive preview entries. An existing row outside the edit graph supplies its authorized saved projection. Preview never updates that row or reserves a number.

Go and SQL remove insignificant trailing zeros after decimal arithmetic. A direct lookup can retain a stored value’s decimal scale, such as `"10.50"`. Compare decimal values numerically. A draft revision fences the owner's edits. Live related records, permission changes and metadata publication can affect a fresh projection at the same revision. Server-assigned audit values and final constraints are resolved on save. Use the resulting saved row as the authoritative projection.
