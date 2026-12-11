# Authorization

## Go record API

The [record repository](../../mp-backend/internal/postgres/records.go) enforces one access policy for both the browser and the versioned API. A session must identify a current human User. A key must identify a live credential and its dedicated API User. Key scopes further limit the actions available to that user. The built-in system identity cannot sign in. A human administrator retains full administrative access with or without direct or group roles. Record operations still enforce system-owned fields and credential protections.

### Subjects and grants

An administrator maintains `Role.users`, `Group.users` and `Group.roles` through the record API. The inverse relations describe the same memberships. A user receives the union of grants from their direct roles and the roles of their groups. Deleted roles and groups contribute no grants. A key uses the memberships of its own API User. Issuing the key gives that user no role or group and does not transfer the issuer's rights.

The installation seeds a permanent Role named General. Every object inherits its entry, including custom objects created later. The entry stays visible even if an administrator disables all its grants for that object. The role applies only after it has been assigned to the user or one of their groups. A fresh ordinary account or integration key has no implicit record permissions.

The [factory template](../../mp-backend/resources/metadata/acl/_defaults.json) grants General create, read, update, relationship changes (`relate`), assignment (`assign`), feed reading (`read_feed`), commenting and uploading attachments on all rows. Delete is limited to owned rows. The default ownership relation is `createdBy`. A protected object that hides its creator offers no inherited own-row grant through that field. Administrators may select another eligible relation. General grants no archive, restore or settings administration rights. The Go record API enforces CRUD, relation and ownership operations. Feed, comment, attachment, archive and restore grants describe permissions for operations whose Go endpoints have yet to ship. Management of ACLs and schemas requires an authenticated human administrator.

Each grant belongs to one object, one role, one action and one row scope. There are no individual record exceptions or permissions attached directly to a user. The same role may grant several scopes, each with its own fields. For example, someone can see the names of all invoices and the amounts of invoices assigned to them. The broader name grant gives no access to amounts on other invoices.

| Scope | Rows covered |
| --- | --- |
| `all` | All active rows of the object. |
| `own` | The row's configured `ownerField` refers to the authenticated User. A visible, forward, single User relation can be selected, including the immutable `createdBy`. |
| `group` | The row's configured `groupField` refers to a group of the authenticated User. The field can be a visible, forward, single or multiple Group relation. |

The groups of a record's responsible user play no part in this decision. An `own` match requires its own grant even when the actor also has a `group` grant. The mutable audit field `updatedBy`, reverse relations and archived or otherwise inaccessible relations cannot supply ownership. A scope whose selected relation becomes unusable no longer admits rows.

### Field and attribute access

Each grant initially covers the fields and generated attributes ordinarily available for its action. The optional `fields` array limits this initial set to the listed logical fields. An empty array starts with no fields. An omitted `fields` member starts with all fields. A `fieldAccess` map records individual exceptions, keyed by logical field name. Attributes inherit the field setting by default. The `attributeAccess` map records exceptions on generated keys, such as `amountCurrency` or `ownerName`. A `false` entry limits that grant. Another matching grant can authorize the same value independently. Delete grants accept only the role, action and scope.

Metadata visibility, protected credentials, system-managed fields and API restrictions still apply. A compound write must authorize every stored attribute it replaces. Relation projection also checks each target's row visibility and access to its display field. List pagination runs after the row scope has been applied. Mutations check the caller's action, row and written fields, including the affected physical relation endpoint. Ownership checks on a completed graph prevent an edit from moving a row outside its authorized scope. See the [Go record API](RECORDS.md#go-record-api) for record operations, versions, validation and retries.

### Managing a policy

A signed-in human administrator can use `GET /api/web/admin/acl/{object}` to read one policy. The response includes `availableScopes` with stable scope names. It includes `all` and adds `own` or `group` when their configured relation is valid. The response includes the permanent `defaultRoleId` for General. A fully disabled policy can have an empty `grants` array. The [metadata service](../../mp-backend/internal/metadata) returns the policy from its published snapshot. Reading a table or its policy requires no file reads or compilation of the object manager catalog.

To replace a policy, send its complete JSON representation to the same path with `PUT`, the session cookie, a trusted origin, `Content-Type: application/json` and the session's CSRF header. Clients may omit the derived `defaultRoleId` and `availableScopes` properties or echo the values returned by GET. The server computes it from the selected fields. A successful write returns 204. Unknown objects return 404. Invalid grants, unknown logical fields or attributes, and invalid ownership selections return 400. Concurrent conflicting changes can return 409. This administration route is available only under `/api/web`.

For example, suppose an Invoice object has a single User relation named `responsible`, a Group relation named `team`, a currency field named `amount` and an existing role with the UUID shown below. This example supplies the complete policy and disables grants omitted from it, including General grants. It gives the example role the name of every invoice. On invoices assigned to the caller the same role can also see the amount, with the currency attribute excluded.

```json
{
  "ownerField": "responsible",
  "groupField": "team",
  "grants": [
    {
      "roleId": "f0bad75b-d9bb-434a-8665-a51c790ab07c",
      "action": "read",
      "scope": "all",
      "fields": ["name"]
    },
    {
      "roleId": "f0bad75b-d9bb-434a-8665-a51c790ab07c",
      "action": "read",
      "scope": "own",
      "fields": [],
      "fieldAccess": {"amount": true},
      "attributeAccess": {"amountCurrency": false}
    }
  ]
}
```

Saving `{"grants":[]}` clears the object's policy. An effective policy change issues a new metadata publication and invalidates earlier replay authorizations. Sending an equivalent policy preserves the digest. On upgrade, existing accounts and keys keep their identities. An administrator must assign roles and configure grants before ordinary records become accessible to them.

The factory supplies one file per shipped object under [resources/metadata/acl](../../mp-backend/resources/metadata/acl). Each object inherits the common template and can refine its settings in its own factory file. Instance edits are written to `custom/metadata/acl/<Object>.json`. A missing override inherits the factory policy. Local changes to a grant are keyed by role ID, action and scope. Clearing an inherited grant suppresses that grant across restarts. Other grants and settings continue to inherit factory changes. Restoring the factory policy removes the local override. The HTTP representation above remains the transport format for a complete policy.

At startup, installations with policies from the previous PostgreSQL implementation import each policy into the instance directory. Before retiring the old tables, the publisher checks the staged policies against their SQL sources under the publication lock. An inconsistent source or a conflicting instance file stops publication. The existing journal can finish a committed migration after a restart. Back up the custom files together with the database and installation state.

The [record repository](../../mp-backend/internal/postgres/object_acl.go) resolves direct and group memberships through the indexed relation tables in the record transaction. It applies the corresponding grants from the metadata snapshot accepted by that transaction. PostgreSQL retains the live assignments, the accepted publication fingerprint and the information needed to invalidate replays.

## Earlier Python implementation

The [effective ACL](../../app/server/src/mp_crm/core/access/effective_acl.py) resolves role and group policy inputs for the Python runtime. Its [compiled access plan](../../app/server/src/mp_crm/core/access/access_plan.py) combines object metadata with that authorization decision. Record queries apply visibility before counts, pagination and field projection. Administrative actions and automation invocation use their specific authorization boundaries. The [access scope tests](../../app/server/tests/test_access_scope_contracts.py) and [query proof tests](../../app/server/tests/test_acl_query_proof.py) cover these contracts.
