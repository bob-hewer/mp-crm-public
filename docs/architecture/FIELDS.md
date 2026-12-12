# Fields

The [type catalogue](../../app/server/src/mp_crm/fields/catalogue.py) and [record codec](../../app/server/src/mp_crm/records/codec.py) define field kinds and normalized values. Field metadata carries constraints, defaults and presentation settings. Value preparation distinguishes a missing update key from an explicit null, checks field availability and converts wire values before storage.

Scalar types include text, numbers, Boolean, currency, dates, datetimes and durations. Collections, contact values, rich text and images have structured contracts with dedicated normalization. Enum and relation fields resolve through [options](OPTIONS.md) and [relations](RELATIONS.md). Contact value parsing and storage use the [contact codec](../../app/server/src/mp_crm/fields/contact_values.py).

The UI uses field handlers and resource templates under [client fields](../../app/client/src/core/fields) and [field resources](../../app/resources/client/fields). Characteristics such as query sortability and value presence are explicit metadata capabilities. Keep API codecs, native storage and UI handlers aligned when extending a type.

For date and datetime fields, `displayFormat` sets the order, separators and
month style of absolute values shown in cards, tables and forms.
The [date format adapter](../../app/client/src/core/fields/temporal-format.ts)
interprets existing format tokens and uses `Intl` for localized month names.
[Date fields](../../app/client/src/core/fields/views/DateEditor.vue)
use the locale's segment order in the Nuxt UI editor. Date parts of all-day
values use the same format without the trailing time portion. The separate
`relativeDisplay` option applies to read mode.

Calendar dates are independent of the time zone. Datetime input resolves local
time in the selected time zone and rejects ambiguous or nonexistent times.
Focusing or leaving an unchanged date preserves its stored precision. An
incomplete edit is retained as a draft. The clear action explicitly empties the
field. Editors embedded directly in other forms report incomplete input to the
owner, which blocks submission or automatic persistence until the date is
complete, cleared or reset.

Calendar schedules with an explicit end field use the native range editor and
the shared calendar picker. An optional open end is stored as null. Partially
entered endpoints and times block save until completed or explicitly cleared.
Duration editing keeps days and the time remainder separate and validates the
result in whole seconds.

Numeric controls keep editable digits in a string. Currency grouping and
decimal separators follow the locale. The Maska adapter works on the digit
string so paste, mid-string edits and trailing zeros retain their precision.
The existing field handlers define the accepted wire values and display
formatting.

## Generated values

Stored UUID and Numerator fields are read-only. The record writer generates
values for new records and preserves them on ordinary updates. A change to the
generator settings affects future values. The [system UUID](RECORDS.md) is a
projection of record identity with its own contract.

A UUID field stores a canonical string and accepts generator versions 1, 4 and
7. Version 4 is the default. Version 1 uses a random multicast node identifier.
The field's **Unique** setting enables a database uniqueness constraint and is
on by default.

A Numerator stores the formatted string. The prefix and suffix default to
empty strings. `digits` sets a minimum width from 1 to 19 and defaults to 6.
`start` is a nonnegative JSON safe integer and defaults to 1. The editor previews
the format using the configured start. See [schema publication](SCHEMA.md) for
number allocation and [jobs](JOBS.md#fill-generated-fields) for filling old
records from a published field.

An **Expression** is a separate read-only calculated field. Its result type is
inferred from the expression. The settings use the same insertion and expression
control as workflows and filters. Inserted tags can be edited, dragged within
the source or removed with Backspace or Delete. **Recalculate all** is available
in the editor and explains through a tooltip when the current changes need to be
saved first. See
[calculation contracts](CALCULATIONS.md#expression-templates).

Opening an interactive creation form assigns the record UUID and reserves any
published UUID field, Numerator and Expression sequence values. The reservation
belongs to the authenticated actor, object and draft UUID, separate from saved
records. A repeated request returns the same allocations. Saving uses and clears
the reservation in the record transaction. In the Python backend cancelling
leaves a gap. The [Go generator](GO_GENERATED_VALUES.md) returns cancelled and
expired numbers for reuse. Imports and clients without a reservation allocate
in the creation transaction.
