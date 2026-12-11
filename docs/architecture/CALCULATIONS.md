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

The [Go query functions](QUERY_FILTERS_GO.md#functions-and-aggregation) currently evaluate numeric comparisons. They do not allocate sequence numbers or provide materialized Expression templates. The Numerator input contract concerns that subsequent integration. It imposes no specific tag appearance or text encoding on the editor.
