# Records

## Go read projection

The [Go projector](../../mp-backend/internal/core/records/projection.go) converts loaded record values to their JSON response shape. A reader must authorize the object, each field and any linked display values before calling it. The projector does not read storage or grant access. No Go record endpoint exposes this operation yet.

Construct a projector once for a compiled metadata revision. Supply values by logical field key, as an ordered list of items for each field. Each item must contain exactly the visible roles declared for its field type. Keeping roles together preserves the association between the ID, display name and object type of a reference.

| Loaded field | Result |
| --- | --- |
| A singular currency field named `amount` | `amountValue` and `amountCurrency` appear as separate properties. |
| A singular polymorphic reference named `owner` | `ownerId`, `ownerName` and `ownerParentType` come from the same item. |
| A multiple polymorphic reference named `related` | `related` holds an array with `id`, `name` and `parentType` in each item. |
| A collection with one URL per item | The logical field holds an array of URL strings in the supplied order. |
| A custom collection with several roles | Each array element is an object keyed by role. |

An omitted field stays absent. An included singular field with no items yields null for each generated property, and an included empty collection yields `[]`. The projector checks system visibility for the object, field and each generated attribute in addition to the caller’s authorization. An invisible field or a field with no visible attributes cannot be requested. Supplying a hidden role also fails. An empty compound collection or one with a single visible role keeps the same array-of-objects shape. Visibility for this read path is independent of navigation, filtering and calculation permissions. An authorized reference can still point to a non-navigable object permitted by the relation. The projector also checks wire value types and validates any supplied polymorphic target against the relation’s allowed objects. Requesting a credential-only field fails the whole operation, including when a caller supplied its value. No partial result is returned on an error. Field-specific readers remain responsible for validating the meaning of each value before projection.

## Python and Vue release

A record has a UUID, object identity, version and lifecycle state. A [record command](../../app/server/src/mp_crm/core/access/record_commands.py) resolves the effective object, authorizes the operation, prepares values and delegates to [record storage writers](../../app/server/src/mp_crm/records/writer.py). Individual updates, deletes and restores use expected record versions. Bulk commands can also use server-authorized selections with their own consistency fences. Effects and change events share the persistence boundary.

The active and trash paths are distinct. [Record routes](../../app/server/src/mp_crm/api/record_routes.py) expose single and bulk writes, trash queries and restoration. Deletion retains a tombstone until retention processing. [Retention workers](../../app/server/src/mp_crm/workers/record_trash_cleanup.py) identify expired trash for purge. Dependent relations and attachments must follow lifecycle rules, and special record types may add domain constraints.

### Emptying the trash

An administrator can permanently delete a single trashed record or empty the
trash for the object selected in the trash view. The toolbar action applies
to every trashed record of that object, including records outside the current
search or page. The row action applies to one record and checks its version.
Both actions require confirmation in the UI and fresh authorization on the
server. A restored or active row is ineligible for permanent deletion.

The administrative purge runs in a transaction and removes incident relations
through the record lifecycle before deleting the identity. A failure rolls back
the operation. The retention worker continues to process records left in the
trash after 100 days. An explicit purge releases unique values immediately at
commit; see [unique field sets](SCHEMA.md#unique-field-sets).


The built-in **UUID** field exposes the record identity through the read-only
`recordId` envelope property. It can appear in layouts, sort orders, filters with
text operators, and expressions and their field suggestions.
Its descriptor follows metadata protection and field read access. The record
envelope's `id` and the workflow record reference `.id` retain their existing
identity contracts.

The creation form uses a UUIDv4 throughout the draft. It sends `draftRecordId`
for create previews and option queries and `recordId` for creation, separate
from ordinary field values. Conditions and calculations can use this UUID before
the record exists. The preview keeps a separate internal identity and performs
no writes. Creation inserts the displayed identity and returns HTTP 409 if that
UUID is already in use. The UUID is included in the idempotency request
fingerprint. When a client omits it, the server allocates one. A subsequent write
command checks the current record and model independently from the preview.

The form reserves generated UUID field values, Numerators and Expression number
tags against the draft identity before preview. The reservation belongs to the
object and authenticated actor. Preview and available-option queries reuse it
without allocating values. Creation consumes it within the record transaction,
and discarding the draft releases the reservation without reusing issued numbers.
A metadata refresh retains the form input and draft identity while refreshing
the permitted generated values. An Expression result-type publication carries
the reserved number to the replacement field identity.

### New records added through a relation

A creation form owns the directly related records added from its relation
fields. A related form starts with the published inverse relation pointing to
the parent draft UUID. Confirming the related form returns its writable values
to the parent form. The parent can reopen or remove that draft before saving.
Canceling the parent discards these forms and releases their generated-value
reservations. Reference labels and linked field operands read the relevant
form's values until the record is saved.

The parent sends the related drafts with its create command. Each entry
identifies the parent field, child object, child UUID, model revision and
writable values. The server verifies the published endpoint and supplies the
inverse link through the ordinary relation writer. This uses the existing
record commands within one unit of work. A rejected child rolls back the
writes, and its error identifies the affected draft and field. Repeating an
identical idempotent request returns the saved parent.

This is a temporary first-level implementation pending ORM support for
validating a proposed record graph. The parent must be valid at insertion with
the initial links to existing records. When entering a state validates its
related records, save the parent and new related records before entering that
state. Read-only preview evaluates the supplied drafts and their proposed
relations through the calculation engine.
