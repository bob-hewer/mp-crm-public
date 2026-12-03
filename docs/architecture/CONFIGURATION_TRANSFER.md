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
against its installed IDs. Ordinary records and task boards receive local
UUIDs when no exact duplicate exists. An exact duplicate retains its local
identity. The restore wizard offers to replace it, and an unchecked duplicate
keeps its existing content. Comparison uses all values and declared record
relationships after their destinations are resolved. It excludes the record's
own UUID and storage bookkeeping. Board and graph UUIDs are similarly
excluded from board comparison, and board order is managed by the owning list.

Catalog and option IDs, workflow and version IDs, action IDs, and pipeline
model and stage IDs follow their authored configuration contracts.

### Installation resources

The restore planner uses existing installation identities for the supported
single-instance or factory records. They include the human administrator, the
internal system actor, the default role identified by its system key, and the
three factory resource sections. A root task is unique per CRM record and
resolves through its owning record. User-created resource sections and
ordinary records of system object types such as Task and TaskList can coexist.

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

The current product has one human system administrator provisioned at
installation. The restore planner identifies archived human administrators by
the system administrator flag and maps their incoming references to the
administrator performing the restore. The destination account keeps its
UUID, login and profile. This is a temporary rule while the product has no
interface for creating additional system administrators. Define administrator
identity and conflict resolution for multiple accounts when adding that
capability.

When the archive includes user records, their administrator flags are available
for matching even if the user records section is deselected during restore. The
password hashes section is opt-in. If the selected hash differs for a matched
account, the restore must also get approval for that replacement. Subsequent
sign-ins use the destination login and the password corresponding to the
archive hash. A credentials-only restore keeps existing sessions. Different
archived hashes for one destination account are rejected.

## Selection and validation

The first preview validates the archive structure and discovers sections and
replacement conflicts. An explicit selection preview resolves dependencies and
validates the proposed configuration and selected data. The restore operation
repeats these checks inside the write transaction.

The resulting model combines destination resources with accepted archive
resources. The ordinary configuration compiler resolves field types, relations,
calculations and layout paths. Record previews use the resulting compiled table
descriptors. Selected permission rules are checked against the resulting
objects and fields using the role editor's validator.

Replacement approvals select the archive's version of the indicated
destination resource. Unapproved replacements keep the installed version.
Personal appearance settings belong to the user preferences section and
follow the matched user account.

For workflow-dependent resources, the configuration preview uses the effective
drafts, published versions and actions from the selection and the destination.
A published version remains authoritative over its draft. In a configuration
bundle without versions, an unpinned workflow can use its incoming draft.
During archive activation
the restore service writes the selected workflow versions and state after
the authored workflow rows exist. Pipeline validation then reads the staged
state in the same transaction. The schema guard validates incoming active
workflow definitions and checks selected action and called-workflow references.
Pinned local execution versions retain their existing protections. Record
identities and values are inserted before relation edges. Supplemental tables
with business data are then applied in the dependency order of the installed
PostgreSQL foreign keys. A task board requires its parent list settings in
the selection or in the destination. A CRM-owned task board list uses its
logical object key in the archive and the destination registry ID in storage.
The restore resolves each list, board and task location automatically. New
objects receive registry IDs at the destination and dependent rows use those
IDs. An empty board carries the same portable owner reference as a populated
board. A selected reference that cannot be resolved is rejected. The input
archive is unchanged.

## Atomicity and operational boundaries

Schema, workflow state, grants and data are written in one PostgreSQL
transaction. A pre-commit error rolls them back together. The visible metadata
files are finalized after commit using a recoverable publication intent.
A response failure after commit can require checking the applied revision.
An unreferenced blob uploaded before a rollback remains eligible for deferred
garbage collection.

An application archive carries workflow definitions and selected execution
settings. Running jobs, sessions, API tokens, private keys and the authenticated
publication audit are installation-local. Background triggers that require
that audit remain subject to the normal authority check on the destination.
Use [operator backup and recovery](../OPERATIONS.md#backup-and-recovery) for
full-instance recovery.
