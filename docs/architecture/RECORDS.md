# Records

A record has a UUID, object identity, version and lifecycle state. A [record command](../../app/server/src/mp_crm/core/access/record_commands.py) resolves the effective object, authorizes the operation, prepares values and delegates to [record storage writers](../../app/server/src/mp_crm/records/writer.py). Individual updates, deletes and restores use expected record versions. Bulk commands can also use server-authorized selections with their own consistency fences. Effects and change events share the persistence boundary.

The active and trash paths are distinct. [Record routes](../../app/server/src/mp_crm/api/record_routes.py) expose single and bulk writes, trash queries and restoration. Deletion retains a tombstone until retention processing. [Retention workers](../../app/server/src/mp_crm/workers/record_trash_cleanup.py) identify expired trash for purge. Dependent relations and attachments must follow lifecycle rules, and special record types may add domain constraints.

The built-in **UUID** field exposes the record identity through the read-only
`recordId` envelope property. It can participate in layouts, filters and
expressions. Its descriptor follows metadata protection and field read access.

The creation form uses a new UUIDv4 throughout a draft. It sends `draftRecordId`
for create previews and `recordId` for creation, separate from ordinary field
values. Preview does no persistence. Creation inserts a new identity and returns
a conflict if it is already in use. The UUID is included in the idempotency
request fingerprint. When a client omits the UUID, the server allocates one.
A subsequent write command checks the current record and model independently
from any draft preview.
