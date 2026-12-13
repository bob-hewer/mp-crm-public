# Calculations

The calculation runtime compiles expressions into typed nodes using its [parser](../../app/server/src/mp_crm/calculations/parser.py) and [type checker](../../app/server/src/mp_crm/calculations/type_checker.py). Formula, lookup and rollup definitions resolve against object and relation paths at publication. The runtime keeps expression interpretation and value conversion separate from SQL storage and invalidation.

## Formula parsing

The formula language uses the bounded lexer and Pratt parser. A source may contain up to 4,096 characters and 512 tokens. The parser caps syntax and AST depth at 32. The numeric runtime represents intermediates as exact fractions with a 4,096-bit limit on each numerator and denominator. The interpreter starts with a budget of 20,000 work units. [Lexer](../../app/server/src/mp_crm/calculations/lexer.py) · [Numeric bounds](../../app/server/src/mp_crm/calculations/numeric.py) · [Interpreter](../../app/server/src/mp_crm/calculations/interpreter.py)

A strict LALR prototype with Lark 1.3.1 reused the lexer and emitted the existing AST. Lark alone matched Pratt on 509 of 520 cases. Acceptance changed in three cases where Pratt compares decoded quoted text with syntax markers. Eight rejections differed in diagnostic class or message, including the nesting-limit diagnostic for an incomplete expression. The prototype tracked source positions internally. Formula publication errors expose the validation message and affected field through the HTTP 422 response.

Retain Pratt as the single parser. Lark expressed precedence and statement forms declaratively. Its 42-line grammar and 359-line adapter still needed the 219-line Pratt parser as fallback to match all 520 cases. The candidate added a direct dependency with a 113 kB wheel. On the same host with CPython 3.15.2, Pratt and the compatible candidate took about 19 and 85 microseconds per ordinary uncached input, and 6.8 and 82 milliseconds for import plus first parse, respectively. [Parser evaluation](https://github.com/bob-hewer/mp-crm-public/issues/32)

The client and server exercise the same formula fixtures for exact results, field references and resource limits. The server suites also cover typed literals, published formula behavior and malformed input. [Shared cases](../../app/client/tests/fixtures/formula-cases.json) · [Client tests](../../app/client/tests/unit/workflow-expression.test.ts) · [Server tests](../../app/server/tests/test_calculations_language.py)

## Recalculation and field paths

The [calculation ORM](../../app/server/src/mp_crm/orm/calculations) tracks dependencies and coordinates locking, read snapshots and bounded invalidation work. Changes can be handled in the originating operation or queued for deferred work. Consumers use a read fence where derived values must be coherent with source data. Preview runs against the draft source, and rebuild provides an explicit path for recalculating stored derived values.

Changing only table coloring advances the metadata publication revision and preserves stored calculation values. Edits that also change a formula use the ordinary calculation publication path.

Extending the language requires coordinated definition validation, runtime evaluation, value encoding and dependency analysis. Tests cover typed literals, rollup and lookup behavior, relation changes, deferred work and concurrent writers.

The field editor offers non-cyclic one-hop sources for direct calculations. A rollup filter can follow one additional hop from its terminal object. The server compiles authored paths of up to two hops, subject to type, cardinality, and cycle checks. Existing authored definitions and the choices exposed by the editor therefore have different path limits.

## Expression templates

A stored Expression with a `source` uses Formualizer's Excel parser and scalar
evaluator in Python and browser WASM. The shared
[function catalogue](../../app/resources/client/calculations/excel-functions.json)
declares the scalar function profiles. Typed tags bind to adapter-managed cells.
The adapter rejects authored grid references and ranges. The supported functions
exclude volatile workbook functions.

A string tag outside a formula block makes the Expression a text template.
The template copies text and punctuation verbatim, interpolates tags and
evaluates each `{{ … }}` as a scalar. An Expression can also be one scalar
formula, with or without a surrounding pair of braces. A lone block keeps the
inferred type of its result, including when it refers to a string tag inside
the block. Excel string literals inside blocks can contain braces and tag
spellings. Text outside blocks and multiple blocks belong to the template form
with an outer string tag. A direct numeric tag in a template uses its configured
display width. A numeric result from a formula block uses the calculation
decimal precision, with trailing fractional zeros removed.

The scalar runtime treats blank inputs as zero in arithmetic and empty text in
concatenation. A standalone tag preserves its value, including null. Evaluation
failures, including division by blank or zero, surface as calculation errors.
A formula can explicitly handle a spreadsheet error with `IFERROR`. Date tags
format the creation time in their configured time zone. Typed datetime inputs
enter the spreadsheet engine in UTC.

Calculated spreadsheet numbers use IEEE-754 binary64, then pass through the
ordinary decimal codec. This can round away significant digits before output
conversion. For example, adding one to `9007199254740993` through the spreadsheet
engine yields `9007199254740992`. A standalone numeric tag bypasses spreadsheet
conversion and keeps its exact field value. Date outputs use canonical ISO
spelling, including date functions that return an Excel serial. Browser workbook
calculations accept JavaScript Date inputs with
millisecond resolution, while the Python workbook accepts microseconds. The
server draft projection and the stored record are authoritative for calculations
that exceed browser value fidelity.

Direct source tags copy once by default, with options to synchronize or to copy
again when the relation path changes. A copy belongs to its tag ID, source path
and update mode. Copy contents are internal calculation state. The API exposes
the authorized output, and a stored result is independent of the reader's
permissions.

Publication preserves stored values. Each materialized record retains its
applied template revision, tag copies and any raw sequence number. The background
rebuild applies the published revision. It uses the retained number when both
the applied and target templates include a number tag, with the target width.
If the target introduces a number, the rebuild allocates one. If it removes the
number, the rebuild clears that number from the record's expression state.
The rebuild writes record values and triggers dependent recalculation only for
changed results. A change to retained state can commit independently of a
visible value change in the same transaction.

A change of the inferred result type requires explicit confirmation. A published
calculation that depends on the field blocks the change. For an eligible
standalone field on a physical object, publication moves the previous column and
field identity to a flat field of the previous type. The original key gets a new
field identity and a typed column. The same transaction schedules a background
rebuild and preserves the raw sequence, copies and revision needed by that job.
The archive field may be kept visible in the object's settings.

Portable backups carry the counter in `counters` and the applied templates and
per-record state in `collaboration`. Select these sections with the expression
field definition and its records to carry the already assigned numbers and
copies into the destination.

The client evaluates a draft locally when it has readable direct inputs and
the lazily loaded runtime. An interactive new record uses the number already
reserved by its creation draft. Existing rows carry the raw number or an empty
number marker for the materialized revision. Related values, stored copies and
creation time for a new record use the revision-fenced server draft projection.
Pending requests can display the last projection until the current response
arrives.

## Consumers and compatibility

The shared expression input and source picker serve several persisted
contracts. Each context controls available references, allowed operations and
when evaluation runs.

The bounded CRM language supports versioned sources. A plain string retains
the original semantics. The explicit object `{"source":"quantity + 5","version":2}`
selects the second version. It occupies the existing source slot in a Formula,
an expression operand or a workflow binding. The source and its version persist
through configuration revisions and backups. Opening or editing an existing
expression preserves its version. The field editor uses version 2 for newly
enabled Formula settings.

Version 2 uses exact, bounded arithmetic in the CRM interpreter. Arithmetic
operators coerce null to zero, concatenation uses empty text for null, and
division or remainder with a null or zero divisor raises a calculation error.
One surrounding pair of `{{ … }}` delimiters in a scalar source keeps the
result type. Legacy stored Expressions with Excel sources continue using the
spreadsheet runtime and its numeric format.

| Consumer | Evaluation and boundary |
| --- | --- |
| Published Formula fields | The bounded CRM language supports typed references, exact rational arithmetic and statements with local variables. Pipeline stage duration uses a virtual Formula with `elapsedSeconds` and clock-driven reads. Version 2 discovers clock calls from the checked expression and shares the read time across these virtual values. Clock-dependent results remain virtual. |
| Older Expression tag arrays | The array is rendered by concatenating its tags. A formula tag uses the bounded CRM interpreter. Saved formula tags keep their grammar in a modern source as well. |
| [Workflow bindings](WORKFLOWS.md) | The bounded CRM expression grammar exposes typed input, trigger, step and item references. The binding profile bridges selected Excel functions to the workbook runtime. The published graph preserves the version of each binding. Manual invocation evaluates explicit input bindings with an empty source context using the arithmetic and concatenation rules above. |
| [Query filters](QUERIES.md) | The CRM expression parser validates the RHS against current-record and one-hop related sources. A typed SQL compiler evaluates database predicates, with a restricted version 2 profile. The client parses dependencies for live invalidation. It retains a broad subscription for a related expression whose target object has yet to be resolved, even when the query returned no rows. |
| [Field rules](FIELD_RULES.md), option rules and presentation predicates | These use the condition language. Server predicates execute on authorized values and field visibility, requiredness and editability also have local browser evaluation with a restricted set of sources and functions. Version 1 preserves its null propagation and row-local failure handling. |
| [Relation candidate filters](RELATIONS.md) | The browser substitutes a form-scoped `$field` with a literal draft value or a typed relation reference before querying candidates. An explicit record-scoped operand stays relative to the candidate row. |
| [Pipeline transition effects](PIPELINES.md) | The transition handler implements typed set, clear, timestamp and actor assignments. It validates the destination and persists through the ordinary record and relation writers. These assignments have their own execution context and are separate from the virtual duration formula. |

Version 1 propagates null for arithmetic and concatenation and returns null on
division by zero. SQL numeric operators evaluate over PostgreSQL numeric
columns, including PostgreSQL division scale. Each new SQL operation requires
parity with server and browser behavior for its allowed types. Existing Formula
publication applies any explicit version change through its normal validation
and recalculation transaction. Previously published source and workflow
revisions keep their profile until an explicit publication replaces them.
Formula.js provides JavaScript implementations of spreadsheet functions. The
parser, typing, server execution, SQL compilation and invalidation still require
their own contracts.

## Aggregates as expression inputs

An Expression can already use one or more published scalar Rollup fields as
sources. A synchronized tag follows the Rollup's materialized value. Rollup
compilation validates its relation path, aggregate and optional terminal filter.
The reverse dependency index follows terminal values and relation membership, so
moving a related record recalculates both old and new parents and their
dependent Expressions. Copy tags continue to follow their configured update
mode.

An inline Rollup tag would require an aggregate definition per tag and a
collection path across relations. Such a definition would need to reuse Rollup's
validation, traversal limits, filter evaluation, aggregation and invalidation
witnesses. Each aggregate would declare its own dependencies, including all
relation edges and filter inputs, before the enclosing expression could be
published. It would also require a decision about copy and synchronization
modes, since membership can change while the scalar result stays the same.


## Numerator as an Expression input

The [stored template](../../app/server/src/mp_crm/calculations/expression_template.py) separates the source string from tag definitions. For example, an Expression field can use this configuration in the Python backend.

```json
{
  "type": "expression",
  "config": {
    "source": "[@prefix][@serial] / {{ [@serial] * 2 }}",
    "tags": [
      {"id":"prefix","kind":"text","text":"INV-"},
      {"id":"serial","kind":"number","digits":5}
    ],
    "start": 42
  }
}
```

The [evaluator](../../app/server/src/mp_crm/calculations/engine.py) prepares a raw numeric value and a formatted string for the same tag ID. The [template renderer](../../app/server/src/mp_crm/calculations/excel.py) selects the string for a direct insertion in text and the number for a formula. With sequence 42 this gives `INV-00042 / 84`. A standalone calculation such as `[@serial] * 2` returns the number 84. Without a source, the ordered tags are concatenated as text. See [type inference cases](../../app/server/tests/test_generated_fields.py).

In a text template, a Numerator tag can appear alongside ordinary text and fields. Keep the sequence identity and raw value separate from the rendered text so that repeated evaluation never advances a counter. The tag is an input to evaluation. It does not belong in the catalog of callable math functions.

The [existing reservation lifecycle](FIELDS.md) describes the creation draft, reuse on repeated previews and consumption on save. The [existing Expression state](#expression-templates) retains the assigned number across supported rebuilds. Keep allocation out of query planning, validation, previews and client-side recalculation. A client must never generate the next number from the visible list of records.

The [Go generator](GO_GENERATED_VALUES.md) binds a named tag to the same numeric value for direct text insertion and arithmetic. The [Go query functions](QUERY_FILTERS_GO.md#functions-and-aggregation) evaluate typed comparisons without allocating numbers.

## Computed fields in Go

The Go backend binds Expression, Lookup and Rollup to the same [typed program](GO_METADATA.md#field-expression-programs). A Lookup is a scalar path and a Rollup applies one aggregate to a collection. The compiler checks the path, calculation policy, result kind and dependencies during publication. It rejects cycles and bounds the expanded program to 4,096 nodes, including repeated uses of virtual inputs. An ordinary input retains its declared column type and value when a program reads it.

The metadata compiler still parses an enabled `settings.formula` on an ordinary input. The Go record runtime does not execute this setting, generate values from it, or change the field's editability. The record editor should offer Expression, Lookup and Rollup for calculations and [creation defaults](FIELD_VALUES_GO.md#creation-defaults) for literal initial values. It should leave the ordinary Formula control out of the editor.

The following fragment defines fields on a purchase with an existing single `customer` relation and numeric `qty` and `price` fields.

```json
{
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

With a reciprocal collection called `purchases`, the customer can have this field.

```json
{
  "spent": {
    "type": "rollup",
    "settings": {
      "materialized": true,
      "calculation": {"path": "purchases.amount", "aggregate": "sum"}
    }
  }
}
```

Use technical paths with up to two relation hops and a concrete target at each hop. A projected collection can have one plural hop. The Rollup setting accepts `sum`, `avg`, `min`, `max`, `count` and `count_distinct`. SUM and AVG require numeric inputs. MIN and MAX also accept a collection of dates or timestamps and return that scalar kind. The setting has no nested filter. See [function signatures and empty sets](QUERY_FILTERS_GO.md#functions-and-aggregation). The SQL compiler inlines virtual dependencies and reads stored dependencies from their columns, so an expression referencing a captured value sees that exact copy.

### Storage and capture

Omitting `settings.materialized` selects virtual evaluation. PostgreSQL evaluates the requested result in the current record query. A later read can produce another value even if the record itself has not changed. There is no historical snapshot. With `materialized: true`, the inferred result determines a typed column. A synchronized stored result still follows changes. Only the two capture policies retain historical inputs. [Changing a stored result type](GO_METADATA.md#confirming-a-change-of-stored-result-type) requires a confirmed migration, including when a virtual dependency changes type.

| Lookup mode | Allowed storage | Select A with address X | Edit A to Y | Switch to B with address Z | Clear the link |
| --- | --- | --- | --- | --- | --- |
| `sync` (default) | Either | X | Y | Z | null |
| `copy_once` | Stored | X | X | X | X |
| `copy_on_relation_change` | Stored | X | X | Z | null |

A missing link postpones the first capture. A complete path with a null source value captures null. The private JSONB state holds the ordered IDs of the path, including any intermediate record. Replacing either link changes the identity sequence. Saving an unrelated field or resubmitting the same link preserves the copy. Clearing and later restoring a link triggers a new capture in the relation-change mode. A single atomic save observes only the final graph.

### Transaction and invalidation

The [calculation plan](../../mp-backend/internal/postgres/computation.go) binds every input attribute and relation hop to its consumers. It orders dependencies before consumers, including a stored field that supplies a snapshot during graph creation. A patch starts with the submitted columns, audit attributes and affected link endpoints. Inserting a record or changing its lifecycle selects the whole affected row. Backward traversal follows relation bindings in batches. The previous and next inverse endpoints both participate, so moving a purchase removes its amount from one customer and adds it to the other. Independent scalar imports refresh a page together inside the import savepoint.

For `qty → cost → total`, changing only the name skips the chain. Resubmitting the same quantity evaluates cost once. If its stored value stays equal, that input triggers no further work. Virtual intermediates propagate changes through their bound paths. The transaction writes changed results and capture state together. A record affected only through a stored result gets one version increment without changing audit inputs.

Before committing a source change, PostgreSQL evaluates affected virtual programs that contain division, including comparisons and text templates on linked records. A zero or null denominator in a selected branch rejects the change. The [formula rules](QUERY_FILTERS_GO.md#functions-and-aggregation) still allow a null result and skip the unselected branch of `IF`. The check leaves the virtual result and the dependent record's version untouched.

Publication compares the checked programs and bound paths with the locked previous revision. A label change skips recalculation. A changed program or binding rebuilds the affected stored fields and their consumers synchronously under the publication lock. Existing capture identities preserve historical copies. If a cold publisher cannot compile the prior catalog, it falls back to a full rebuild.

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

The record schema may include an executable `program` only when the source is shareable and the result, traversed links and all transitive inputs are readable across the relevant objects for every row. The original source is edited in metadata administration. An accessible field without a program is server-evaluated. Render its returned value, avoid reconstructing its inputs and refresh it on subsequent authoritative responses. A client with a program may evaluate it locally only with complete authorized inputs. A partially loaded list cannot establish a full Rollup. Invalidate cached programs on changes to the metadata revision, user or grants.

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

Match an entry to the root or a submitted related node by object and UUID. Its values contain the applied defaults and available calculated results, including materialized fields. Input remains in the root `values` or `related[].values`. When the user types a quantity, it moves into the input and disappears from the default portion of the preview. Send only the edits and the expected revision. The server rejects a client-supplied `preview`.

When a draft edit overflows a result and the server can identify submitted inputs on that node, PATCH returns HTTP 400 with `action: "draft_patch"`, `issues[].code: "calculation_overflow"` and `causedBy` restricted to this patch. Keep the last accepted revision and show the failed edit locally. For example, changing only price in a product of quantity and price points to price. A read has no edit chronology. Errors outside the current edit can be returned with the preview.

Replace the previous preview and rule hints on each accepted response, including when a property is absent. Discard out-of-order responses with an older draft revision. Omitted values can mean insufficient access or an unavailable calculation. An explicit null is a known empty value. A preview can omit a result when the draft lacks readable inputs even if the saved result is independently readable. A failed calculation can produce an addressed `issues[]` entry with code `calculation_overflow` for numeric range errors or `calculation_failed` for other evaluation failures. Other independent results remain available.

The [draft evaluator](../../mp-backend/internal/postgres/rule_draft.go) and rule states share the authorized graph, normalized inputs and a cache of computed dependencies within the request. The graph evaluates new nodes and their links, including proposed inverse membership. Only submitted nodes receive preview entries. An existing row outside the edit graph supplies its authorized saved projection. Preview never updates that row or reserves a number.

Go and SQL remove insignificant trailing zeros after decimal arithmetic. A direct lookup can retain a stored value’s decimal scale, such as `"10.50"`. Compare decimal values numerically. A draft revision fences the owner's edits. Live related records, permission changes and metadata publication can affect a fresh projection at the same revision. Server-assigned audit values and final constraints are resolved on save. Use the resulting saved row as the authoritative projection.
