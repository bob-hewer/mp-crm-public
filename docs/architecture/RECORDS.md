# Records

A record has a UUID, object identity, version and lifecycle state. A [record command](../../app/server/src/mp_crm/core/access/record_commands.py) resolves the effective object, authorizes the operation, prepares values and delegates to [record storage writers](../../app/server/src/mp_crm/records/writer.py). Individual updates, deletes and restores use expected record versions. Bulk commands can also use server-authorized selections with their own consistency fences. Effects and change events share the persistence boundary.

The active and trash paths are distinct. [Record routes](../../app/server/src/mp_crm/api/record_routes.py) expose single and bulk writes, trash queries and restoration. Deletion retains a tombstone until retention processing. [Retention workers](../../app/server/src/mp_crm/workers/record_trash_cleanup.py) identify expired trash for purge. Dependent relations and attachments must follow lifecycle rules, and special record types may add domain constraints.

Clients use server-side preview for draft validation and derived values. A subsequent write command runs its own checks against the current record and model.
