# Fields

The [type catalogue](../../app/server/src/mp_crm/fields/catalogue.py) and [record codec](../../app/server/src/mp_crm/records/codec.py) define field kinds and normalized values. Field metadata carries constraints, defaults and presentation settings. Value preparation distinguishes a missing update key from an explicit null, checks field availability and converts wire values before storage.

Scalar types include text, numbers, Boolean, currency, dates, datetimes and durations. Collections, contact values, rich text and images have structured contracts with dedicated normalization. Enum and relation fields resolve through [options](OPTIONS.md) and [relations](RELATIONS.md). Contact value parsing and storage use the [contact codec](../../app/server/src/mp_crm/fields/contact_values.py).

The UI uses field handlers and resource templates under [client fields](../../app/client/src/core/fields) and [field resources](../../app/resources/client/fields). Characteristics such as query sortability and value presence are explicit metadata capabilities. Keep API codecs, native storage and UI handlers aligned when extending a type.
