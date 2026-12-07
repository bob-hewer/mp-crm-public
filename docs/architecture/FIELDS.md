# Fields

The [type catalogue](../../app/server/src/mp_crm/fields/catalogue.py) and [record codec](../../app/server/src/mp_crm/records/codec.py) define field kinds and normalized values. Field metadata carries constraints, defaults and presentation settings. Value preparation distinguishes a missing update key from an explicit null, checks field availability and converts wire values before storage.

Scalar types include text, numbers, Boolean, currency, dates, datetimes and durations. Collections, contact values, rich text and images have structured contracts with dedicated normalization. Enum and relation fields resolve through [options](OPTIONS.md) and [relations](RELATIONS.md). Contact value parsing and storage use the [contact codec](../../app/server/src/mp_crm/fields/contact_values.py).

The UI uses field handlers and resource templates under [client fields](../../app/client/src/core/fields) and [field resources](../../app/resources/client/fields). Characteristics such as query sortability and value presence are explicit metadata capabilities. Keep API codecs, native storage and UI handlers aligned when extending a type.

For date and datetime fields, `displayFormat` sets the segment order, separators
and month style for absolute values and for editors on cards, tables and forms.
The [date format adapter](../../app/client/src/core/fields/temporal-format.ts)
interprets existing format tokens and uses `Intl` for localized month names.
[Date fields](../../app/client/src/core/fields/views/FormattedDateInput.vue)
use Reka for segment editing and keyboard navigation. Date parts of all-day
values use the same format without the trailing time portion. The separate
`relativeDisplay` option applies to read mode.

Calendar dates are independent of the time zone. Datetime input resolves local
time in the selected time zone and rejects ambiguous or nonexistent times.
Focusing or leaving an unchanged date preserves its stored precision. An
incomplete edit is retained as a draft. The clear action explicitly empties the
field. Editors embedded directly in other forms report incomplete input to the
owner, which blocks submission or automatic persistence until the date is
complete, cleared or reset.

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

An **Expression** is a separate read-only text field. Its ordered tags insert
text, a sequence number, a formatted part of the record's creation time,
another field, or the result of a scalar formula. The editor previews the
template and exposes **Recalculate all** before saving. The action requires the
published expression and runs as a background job. See [calculations](CALCULATIONS.md#expression-templates)
for materialization and the meaning of field tag update modes.
