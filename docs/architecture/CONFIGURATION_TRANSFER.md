# Configuration Transfer

Configuration export serializes a portable bundle of authored resources. Import
enters the same validation, planning and publication boundary as editor changes.

## Archive contents and identity

The [backup API](../../app/server/src/mp_crm/api/backup_routes.py) provides an
administrator catalogue and selected export, preview and restore operations.
[Configuration sections](../../app/server/src/mp_crm/core/configuration/backup_resources.py)
carry option catalogs, object definitions with fields, relations and calculations,
pipeline configuration, layouts, navigation, translations, instance preferences,
workflow drafts and actions. [Supplemental sections](../../app/server/src/mp_crm/orm/configuration/backup_supplement.py)
carry published workflow versions and activation state, role grants and
memberships, user preferences and collaboration data. Record sections carry
record identities, values and relation edges.

Objects and fields are matched by logical keys. Physical schema identifiers
are assigned by the destination and supplemental metadata references resolve
against its installed IDs. Ordinary records receive new local UUIDs when no exact duplicate exists. An exact duplicate retains its local
identity. The restore wizard offers to replace it, and an unchecked duplicate
keeps its existing content. Comparison uses all values and declared record
relationships after their destinations are resolved. It excludes the record's
own UUID and storage bookkeeping. Boards match by resolved list owner and authored board key. Stages match by
key within that board and transitions by their stage endpoints. A changed
board at the same key requires replacement approval. New graph elements get
local IDs. Board order belongs to the owning list.

Catalog and option IDs, workflow and version IDs, action IDs, and pipeline
model and stage IDs follow their authored configuration contracts.

### Installation resources

The restore planner uses existing installation identities for the supported
single-instance or factory records. They include the human administrator, the
internal system actor, the default role identified by its system key, and the
three factory resource sections. A root task is unique per CRM record and
resolves through its owning record. User-created resource sections and
ordinary records of system object types such as Task and TaskList can coexist.
The task inbox is a workspace query. It has no factory TaskList record to
recreate. A stored inbox placement belongs to its task.

Object definitions are unique by object key, fields by their object and field
keys, layouts by object and layout kind, and pipeline configurations by object.
Navigation, translation dictionaries, instance appearance defaults, phone
defaults and the task type catalog have one resource per installation or
document scope. Manage these resources at their keys. Replacing an existing
selected singleton requires confirmation, even when its values already match.
Account preferences, password hashes, access bindings, list settings and
record placement rows have their own narrower owner or relationship keys.
Runtime sessions, installation ledgers and other protected operational state
are outside the archive.

An installation has exactly one human system administrator. Restore resolves
the archived administrator to that installation account and keeps its ID,
login and profile. It resolves the internal system actor separately. Both
identities are available to authorship, assignments, permissions and record
relations even when their record rows are excluded.

The version 1 ZIP manifest can carry `identityHints` for installation accounts
and system roles. This metadata identifies record references in a selective
export without requiring user profiles or password hashes. Older archives can
supply equivalent evidence through their User and Role rows even when the
operator deselects them. The destination checks hints against any included
records. It rejects contradictory account identifications.

Password hashes are opt-in. A different hash for a matched account requires
a separate replacement approval labelled with the destination login. Subsequent
sign-ins use that login and the password corresponding to the archived hash.
A credentials-only restore keeps existing sessions. Different archived hashes
for the same destination account block the selected restore.

### Dependency and identity contracts

| Archive resource                               | Identity and dependencies                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Object definitions, relations and calculations | Object key and object-scoped field key. The resulting definition graph supplies related objects, inverse fields, formula inputs and their types. The publisher assigns registry IDs and owns the physical schema.                                                                                                                              |
| Option catalogs and pipeline models            | Authored catalogs and items, pipelines, stages and transitions preserve their identifiers. Fields can require a catalog. Stage configuration can depend on object fields, records and executable workflows.                                                                                                                                    |
| Workflow drafts, actions and versions          | Authored IDs and immutable version ownership. Nodes can depend on actions, called workflows, typed record literals and task graph elements. A workflow pin must identify a version of that workflow.                                                                                                                                           |
| Layouts and navigation                         | Layouts belong to an object and layout kind. The resulting object and relation paths supply the fields for views and editors. The navigation and translation documents have installation scope.                                                                                                                                                |
| Record sections                                | The record namespace spans object types. Stored fields, record envelopes, individual relation edges and their target object types have separate contracts. A polymorphic edge carries its target object key.                                                                                                                                   |
| Access and personal settings                   | Role memberships have typed endpoint pairs. Grants belong to a role, object, field and action. Preferences belong to the matched user. Presets reference metadata and a user, favorites reference the user and preset or typed record.                                                                                                         |
| Tasks and boards                               | A record-owned list belongs to a TaskList record. A CRM-owned list belongs to an object definition. Board graphs carry board, stage and transition identities. List locations, workspace order, reminders and assignment receipts resolve through the task.                                                                                    |
| Resources and reservations                     | Factory section IDs are derived from the section kind. User sections and resources are ordinary records. Booking and occupancy edges identify their resources and CRM context. The task-to-managed-booking association follows both target records so later edits can maintain the booking.                                                    |
| Collaboration and counters                     | Comments, replies and attachments retain their contribution IDs and resolve their typed parent and author. Feed pagination sequences are local. Field history uses the field identity in effect when the event occurred. Pipeline history belongs to its record and authored pipeline. Naming counters belong to object keys and only advance. Numerator counters belong to object and field keys. |

The operation reserves fresh record and board identities before inserting rows.
The record matcher compares scalar values within the same object and tests
candidate assignments across their relation graph, including cycles. Task
placements and predecessor rules refer to board and stage vertices in this
comparison. A board in turn refers to its list owner. These vertices exist
only during comparison and never become extra stored records. Matching
is one-to-one for ordinary records. Fixed installation identities and matched
owner-scoped records supply anchors. UUID-looking field values and arbitrary
JSON text have no implicit reference semantics. Projection uses declared
reference slots. A partial import can use a matched destination record while
leaving its contents unchanged. A source row that merely reserves a new ID
cannot satisfy a dependency unless the row will actually be created.

## Selection and validation

Restoring a record with a new or changed Numerator value requires the
corresponding state in the `counters` section. The live counter advances
past both installed and archived allocations. A restore into a fresh field
preserves reserved numbers for records that still need values.
When both sides have the same reserved range, the restore keeps the highest
used position in that range. Divergent reservations can overlap assigned values,
so the restore exhausts the remaining reservations and allocates above both sides.

The first preview validates the archive structure and discovers sections and
replacement conflicts. An explicit selection preview resolves dependencies and
validates the proposed configuration and selected data. The restore operation
repeats these checks inside the write transaction.

After the operator chooses sections and replacements, the wizard shows the
numbers of created, updated and retained rows per section. Editing the
selection requires another preview. Replacements identify the destination
resource and a digest of its previously inspected state. The write operation
rebuilds the plan and checks the current state before application.

The resulting model combines destination resources with accepted archive
resources. The ordinary configuration compiler resolves field types, relations,
calculations and layout paths. Record previews use the resulting compiled table
descriptors. Selected permission rules are checked against the resulting
objects and fields using the role editor's validator.

For each record section, discovery returns the installed field choices when
available and the archived choices when its object definition is included.
Selecting or withdrawing an object replacement switches the field picker to
that definition. A full record import omits the field mask. A partial import
sends the explicitly selected fields and the fields required by the effective
definition. Preview and restore validate that mask against the same schema.
Field-selection diagnostics identify the key and schema source. Record-value
diagnostics identify the archived record separately.

Replacement approvals select the archive's version of the indicated
destination resource. Unapproved replacements keep the installed version.
Personal appearance settings belong to the user preferences section and
follow the matched user account. Dashboard filters and nested analytics widgets
resolve typed record values using the widget or filter's object. Analytics presets
and personal metric presets require a preset for that object in the resulting
state. Task layout templates and field scopes bind to their destination list or
board. Widget IDs and free-text values keep their authored values.

For workflow-dependent resources, the configuration preview uses the effective
drafts, published versions and actions from the selection and the destination.
A published version remains authoritative over its draft. In a configuration
bundle without versions, an unpinned workflow can use its incoming draft.
During archive activation
the restore service writes the selected workflow versions and state after
the authored workflow rows exist. Pipeline validation then reads the staged
state in the same transaction. The schema guard validates incoming active
workflow definitions and checks selected action and called-workflow references.
Event relation selectors use the declared relation key to resolve the
receiving object's registry-derived relation ID. Typed literal inputs, including
assignees, record targets and the trigger's publisher ID, use the record map. Rewriting an immutable
snapshot validates the original checksum and computes the checksum of its
projected definition. The publisher ID identifies the corresponding account.
Execution that requires authenticated publication also checks the destination's
audit for the exact workflow and version. Restore cannot grant that authority.
Pinned local execution versions retain their existing protections. Record
identities and values are inserted before relation edges. Supplemental tables
with business data are then applied in the dependency order of the installed
PostgreSQL foreign keys. A task board requires its parent list settings in
the selection or in the destination. A CRM-owned task board list uses its
logical object key in the archive and the destination registry ID in storage.
The restore resolves each list, board and task location automatically. New
objects receive registry IDs at the destination and dependent rows use those
IDs. Task placement and predecessor transition rules resolve against the
accepted board graph. A board's automatic resources must belong to its
effective list resource selection. Its workflow hooks use the resulting
published trigger or draft under the same rules as pipeline hooks.
A managed root task also needs its CRM root registration and a context edge
to that registration's owning record on the destination. An empty board
carries the same portable owner reference as a populated board. A selected reference that cannot be resolved is rejected. The input
archive is unchanged.

### Older task board archives

A physical owner UUID on its own does not identify a CRM object on another
installation. A matching destination registry entry or a consistent witness
inside the archive can identify it. A root registration binds a task to a
record and its object key. A CRM placement for that task supplies the source
registry UUID. A placed descendant can also supply evidence when each link
in its parent chain has exactly one typed CRM context pointing to the registered record
and no competing task-list membership.
An arbitrary context edge or display name is insufficient. Conflicting
witnesses and unresolved owners require correction or a new export carrying
the logical owner key. This also applies to an empty legacy board without any
owner evidence. Current exports carry the key directly.

### Collaboration history and diagnostics

Feed sequence numbers are local pagination cursors. The planner matches the
projected content of immutable events, preserves repeated identical events and
appends new events in source order. Active history fields export their qualified
logical keys. The reader binds these to destination field IDs, including
envelope fields. A retired field gets an opaque historical marker so that a new
field at the same key cannot display its history. Typed relation changes project
record IDs in their before and after values. Free-form change values preserve
their contents.

Older exporters kept the source UUID inside each feed change. Preview accepts
a UUID already identified by the installed registry for the same object and
field. On another installation the key stored beside a change identifies the
field at the time of the event. A later field can reuse that key. The archive's
object definition alone cannot establish that the two fields are the same.

To transfer this history, export again using a portable exporter on a copy
of the source installation, or convert the legacy ZIP offline. For native
fields, run the [read-only registry query](../../app/server/scripts/export_backup_feed_fields.sql)
against the source database. The result is a JSON object mapping field UUIDs to
qualified keys.

```sh
psql -XAt -f export_backup_feed_fields.sql -o source-fields.json
```

The connection must point to the source database. A database snapshot from the time of export is appropriate
when the source fields have since been removed. System envelope fields have
derived identities and require their entries from the source readable-field
registry if those changes occur in the archive.

Run the converter using the project Python environment.

```sh
python -m mp_crm.bootstrap.backup_feed_cli original.zip source-fields.json portable.zip
```

The converter verifies the archive, checks the UUID, owner and key of each
legacy change and creates a new ZIP. Unresolved or contradictory references
stop conversion before an output file is created. The new ZIP uses the ordinary
preview and restore workflow. Record values and credentials stay local throughout.

The selected plan checks supplemental rows against destination table shapes,
the resulting metadata, projected records and required contributions. Embedded
attachments must match their declared size and checksum before file staging.
Dependency issues use the ordinary API diagnostic envelope and correlation ID.
The wizard displays the affected section, resource, reference and expected
identity when available. Comment mentions and record links are projected in typed rich-text nodes.
Replies and attachments must belong to their record. Diagnostics exclude
credential contents and file data.

## Atomicity and operational boundaries

Schema, workflow state, grants and data are written in one PostgreSQL
transaction. A pre-commit error rolls them back together. The visible metadata
files are finalized after commit using a recoverable publication intent.
A response failure after commit can require checking the applied revision.
Each upload reserves cleanup in a separate transaction before sending bytes to
the blob store. A rollback leaves that reservation eligible for deferred
garbage collection. A successful replacement schedules the superseded blob
for deletion. PostgreSQL sequence allocation can leave unused numbers after a
rollback.

An application archive carries workflow definitions and selected execution
settings. Running jobs, sessions, API tokens, private keys and the authenticated
publication audit are installation-local. Background triggers that require
that audit remain subject to the normal authority check on the destination.
Use [operator backup and recovery](../OPERATIONS.md#backup-and-recovery) for
full-instance recovery.
