# Authorization

## Go record API

The [record repository](../../mp-backend/internal/postgres/records.go) enforces one access policy for both the browser and the versioned API. A session must identify a current human User. A key must identify a live credential and its dedicated API User. Key scopes further limit the actions available to that user. The built-in system identity cannot sign in. The durable human administrator grant permits record administration, subject to the same metadata and system field protections as other record operations.

### Subjects and grants

An administrator maintains `Role.users`, `Group.users` and `Group.roles` through the record API. The inverse relations describe the same memberships. A user receives the union of grants from their direct roles and the roles of their groups. Deleted roles and groups contribute no grants. A key uses the memberships of its own API User. Issuing the key gives that user no role or group and does not transfer the issuer's rights.

An object without a policy is closed to ordinary users. Each grant belongs to one object, one role, one CRUD action and one row scope. There are no individual record exceptions or permissions attached directly to a user. The same role may grant several scopes, each with its own fields. For example, someone can see the names of all invoices and the amounts of invoices assigned to them. The broader name grant gives no access to amounts on other invoices.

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

A signed-in human administrator can use `GET /api/web/admin/acl/{object}` to read one policy. The response includes `availableScopes` with stable scope names. It includes `all` and adds `own` or `group` when their configured relation is valid. An object with no policy returns an empty `grants` array. The policy is stored separately from metadata and changing a grant does not republish the catalog.

To replace a policy, send its complete JSON representation to the same path with `PUT`, the session cookie, a trusted origin, `Content-Type: application/json` and the session's CSRF header. Omit `availableScopes` or echo the value returned by GET. The server computes it from the selected fields. A successful write returns 204. Unknown objects return 404. Invalid grants, unknown logical fields or attributes, and invalid ownership selections return 400. Concurrent conflicting changes can return 409. This administration route is available only under `/api/web`.

For example, suppose an Invoice object has a single User relation named `responsible`, a Group relation named `team`, a currency field named `amount` and an existing role with the UUID shown below. This policy gives that role the name of every invoice. On invoices assigned to the caller the same role can also see the amount, with the currency attribute excluded.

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

Saving `{"grants":[]}` clears the object's policy. A policy change invalidates earlier replay authorizations. Sending the same effective policy again preserves the authorization revision. On upgrade, existing accounts and keys keep their identities. An administrator must assign roles and configure grants before ordinary records become accessible to them.

The [policy repository](../../mp-backend/internal/postgres/object_acl.go) keys grants by object and role and resolves direct and group memberships using indexed relation endpoints. A record transaction reuses its decisions only for that transaction. The database installation checks the identity of the accepted ACL tables on startup.

## Earlier Python implementation

The [effective ACL](../../app/server/src/mp_crm/core/access/effective_acl.py) resolves role and group policy inputs for the Python runtime. Its [compiled access plan](../../app/server/src/mp_crm/core/access/access_plan.py) combines object metadata with that authorization decision. Record queries apply visibility before counts, pagination and field projection. Administrative actions and automation invocation use their specific authorization boundaries. The [access scope tests](../../app/server/tests/test_access_scope_contracts.py) and [query proof tests](../../app/server/tests/test_acl_query_proof.py) cover these contracts.
