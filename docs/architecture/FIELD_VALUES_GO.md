# Go record field values

A [published field definition](GO_METADATA.md) pairs a type with per-field settings. A [record graph](RECORDS.md) shares that catalog. Its field value carries the type key and one of two payloads, a sequence of role-keyed items or a sequence of typed record references. For example, `feeValue` and `feeCurrency` together form one `currency` value. Neither role can be saved on its own.

The shared [record codecs](../../mp-backend/internal/core/records/value.go) handle browser, integration and internal graph commands. They normalize the submitted JSON-compatible Go values and materialize columns or references only after validation succeeds. `ReadFieldValue` reconstructs a logical value from an authorized projection, including read-only fields. A missing field or hidden member of a compound value remains unavailable. Derived display names are independent of relation identity. The read path checks representation and keeps historical values readable when limits or allowed options change.

## Presence and requiredness

* Omission on update preserves the existing value. Explicit null clears a singular field. All stored members of a compound field must be provided together, and must all be set or all be null.
* A collection accepts an array or null, which clears it. Empty collections are returned as `[]`. A submitted collection has at most 2,048 items before normalization. Declared `minItems` and `maxItems` apply after normalization.
* Every new node must supply its active, unconditionally required business fields. If the caller cannot supply a required field, creation fails without revealing the inaccessible field. Server-produced audit values are assigned in persistence. A required relation can be supplied from either endpoint in the graph. The repository checks the resulting edges. An explicit empty assignment to a required field is invalid, even if the stored value is already empty. Updates of other fields remain valid.
* Required text must contain a non-whitespace character. Zero and false are present. Optional ordinary text preserves spaces and empty strings, subject to declared length limits. Explicit `preserveEmpty: false` on long text converts an empty string to null. A required collection or relation must have a member. Null cannot satisfy a required JSON field.
* Publication permits old empty values when requiredness is enabled. A fully readable, unfilled required field can produce a nonblocking warning on the detail view. A partial projection cannot establish that an entire field is empty.

## Factory types

Scalar types use one typed PostgreSQL column for each stored role. Ordinary collections use one JSONB column containing whole items in order. A scalar collection sends an array of primitives. Compound collections send an array of objects with role names as keys. The read and write forms of a single stored role use the generated attribute key.

| Field types | Logical Go value and JSON | Physical representation and validation |
|---|---|---|
| `short_text`, `long_text` | UTF-8 string | `text`. U+0000 is invalid. Length bounds count Unicode code points. Local options on free text are suggestions. |
| `boolean` | Go `bool`, JSON Boolean | `boolean`. An explicit null is refused when `nullable` is false. No numeric or textual coercion. |
| `integer`, `duration` | Go `int64`, JSON integer number | `bigint`. Inclusive min/max. Duration is whole seconds from 0 to 315,576,000. See arithmetic below. |
| `decimal` | Exact decimal text, JSON string | `numeric`. Plain base-ten notation up to 1,000 characters, optional minus and fraction. A JSON numeric token with the same plain grammar is also accepted and normalized to text. Exponents, floats supplied by Go callers and leading zeroes on the integer part are rejected. Min/max compare exact values. Explicit precision limits fractional digits, including trailing zeros. No implicit rounding. |
| `currency` | One item with decimal `value` and string `currency`. JSON uses the generated `Value` and `Currency` suffixes. | `numeric` and `text`. Same decimal rules. The unit is a three-letter uppercase code. A configured currency restricts the allowed code. No conversion between units. |
| `date` | String `YYYY-MM-DD` | `date`. A real calendar date from year 0001 to 9999. No time zone. |
| `datetime`, `createdAt`, `updatedAt` | Timestamp string with timezone, returned in UTC | `timestamptz`. RFC 3339 with a numeric offset or Z. Excess nonzero fractional digits beyond PostgreSQL microseconds are refused. Audit values are server-owned. |
| `email`, `multi_email` | One mailbox string or an ordered string array | `text` or JSONB. Outer whitespace removed. A plain address is required. Domain is lowercased. No DNS check. Text limits apply to each normalized address. |
| `phone`, `multi_phone` | One international number string or an ordered array | `text` or JSONB. Outer whitespace removed. Accepts a leading plus and 2–15 digits starting with 1–9. No national-format parsing, carrier validation or inference from `defaultCountry`. Text limits apply to each number. |
| `url`, `multi_url` | One URL string or an ordered array | `text` or JSONB. Outer whitespace removed. Each URL requires HTTP or HTTPS and a host. No request is sent. Declared length limits apply. |
| `enum`, `multi_enum` | One stable option key or an ordered array of keys | `text` or JSONB. Local string options and object options use their keys. Inactive keys cannot be assigned. `allowCustomOptions` accepts a new key matching `[a-z][a-z0-9_]{0,62}` without changing the catalog. Multi-enum keeps the first occurrence of each key. A catalog source or contextual option rules require a resolver. Assigning a nonempty selection using them is rejected. |
| `string_array` | Ordered string array | JSONB, item count bounds. Free-text suggestions do not restrict stored strings. |
| `attachments` | Ordered array of distinct canonical UUID strings | JSONB, item count bounds. File existence, access and lifecycle require a file service. A stored identifier is never an authorization to download a file. |
| `rich_text`, `image` | Detached JSON data | JSONB. Values must be serializable JSON within the nesting limit. The record layer does not render HTML, validate a TipTap document, crop an image or resolve files. Consumers must interpret these as untrusted data. |
| `uuid`, `auto_number` | Server-owned canonical UUID string or text | `uuid` or `text`. Clients cannot assign these fields. Automatic field population needs a generator. Record identity is allocated separately. |
| `relation`, `createdBy`, `updatedBy` | One `Ref{Object, ID}`. Write the generated ID attribute. | A UUID foreign key. Target type is fixed. Name is derived and can be withheld independently of the ID. Audit references are server-owned. |
| `parent` | One typed reference. Write the generated ID and parent type attributes together. | UUID reference to a typed identity, constrained to the published target allowlist. Name is derived. |
| `relation_many`, `parent_many` | Typed references. Write an array of objects with `id` and, for polymorphic links, `parentType`. | Endpoints share an edge table or read an inverse from a foreign key. Duplicate IDs are rejected. Link order is not persisted. Stored membership may exceed the replacement limit when links accumulate over time. Names are read-only. |
| `password_hash` | Credential-service value | Stored text. Excluded from record writes, record projection and logical-value reads. |
| `expression`, `lookup`, `rollup` | Unresolved derived result | No independent column or public record value until a calculation runtime resolves the result. |

Custom types made only of stored scalar roles use the same scalar codecs and tuple rules. Relation shapes with additional roles that need a resolver cannot be round-tripped by this repository. An unsupported composition cannot silently discard a role.

## Numbers and operations

The integer domain is **−9,007,199,254,740,991 through +9,007,199,254,740,991**, inclusive. This applies to incoming JSON numbers, Go integer inputs, projection of stored integers and integer calculations. Publication validates the same bounds for the integer `value` role of built-in and custom field types. Integer fields reject strings, fractional tokens and exponent notation. `CalculateInteger` supports addition, subtraction, multiplication and exact division. An out-of-range operand or result, zero divisor or non-integral quotient returns validation failure. The integer range is independent of PostgreSQL's wider column capacity.

Before upgrading an installation that accepted the full `bigint` range, inspect integer attributes (including integer roles in JSONB collections) for values outside this interval. Repair them through a deliberate data conversion that preserves the business meaning. Projection of an out-of-range stored integer fails. This affects reads and mutations whose response would include the invalid value. A failed transactional projection rolls back the mutation. Publication does not scan or rewrite every historical integer.

Decimal bounds are compared with exact rational arithmetic. Within JSON-valued fields, numbers must be finite in the browser's numeric representation, and integer magnitudes must stay in the safe range. Use decimal fields for exact fractional quantities.

The [Go query API](QUERY_API_GO.md) supports stored scalar ordering, title search and [typed predicates](QUERY_FILTERS_GO.md), including membership in fixed-target relations. Query flags restrict the supported operations. Calculation flags do not enable a formula evaluator. No field type implicitly compares formatted decimal strings, orders connection targets, coalesces missing compound roles or adds amounts in different currencies.

## Validation boundary

Publishing a field checks its setting shapes, bounds and interval ordering. The value codec applies representation checks, fixed constraints and unconditional requiredness to the fields submitted. Conditional field rules, formula execution, default generation, presentation, pipeline transitions and file operations have separate owners. Saving those declarations does not enable these features. A requiredness predicate does not become an unconditional required check. Predicate-based validity is outside this codec.

An addressed validation issue carries a stable `code`, an object, the record or draft ID, a logical field, and when applicable a generated attribute, a JSON Pointer relative to the submitted values, and localization parameters. For example, a rejected option at `/stages/1` belongs to the logical field `stages`. Bounds use the declared setting name as their parameter key. Independent fields can report errors together. An error on a hidden record, a permission failure or a storage failure cannot publish those details.
