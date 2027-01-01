# Authorization

## Go record API

The [record repository](../../mp-backend/internal/postgres/records.go) enforces one access policy for both the browser and the versioned API. A session must identify a current human User. A key must identify a live credential and its dedicated API User. Key scopes further limit the actions available to that user. The built-in system identity cannot sign in. A human administrator retains full administrative access with or without direct or group roles. Record operations still enforce [task list privacy](GO_TASKS.md#visibility-and-assignments), system-owned fields and credential protections.

### Subjects and grants

An administrator maintains `Role.users`, `Group.users` and `Group.roles` through the record API. The inverse relations describe the same memberships. A user receives the union of grants from their direct roles and the roles of their groups. Deleted roles and groups contribute no grants. A key uses the memberships of its own API User. Issuing the key gives that user no role or group and does not transfer the issuer's rights.

The [membership editor](../../mp-frontend/src/workspace/Memberships.tsx) opens from the corresponding record or from an integration. On a Group or Role, it reads current members separately from eligible candidates so that an existing assignment can still be removed after the candidate rules change. For an inverse relation it searches the objects that own the assignment. The editor checks the writable field and the current source row's capabilities. [One-member writes](RECORDS.md#atomic-membership-edits) use the observed version of the owning Group or Role and preserve other members. Refresh the projection and permissions after each attempt.

A role has a display `name`, a record UUID and a unique, case-sensitive `key`. Supply the key when creating the role. The standard [record creation condition](FIELD_VALUES_GO.md#dynamic-rules) allows edits in an uncommitted draft and prevents changing the key after the first save. Renaming a custom role changes its display name only. The key uses the same grammar as a field type identifier (for example `salesManager` or `sales_manager`, up to 128 ASCII characters). The policy property names `actions`, `grants`, `ownerField` and `groupField` are reserved. Memberships and record grants identify roles by UUID. The role definition endpoint and policy files identify them by key, so another installation can read a policy after its administrator creates the corresponding roles. An unknown key prevents publication.

On upgrade, General receives the key `general`. Each existing role without a key receives `role` followed by its UUID without separators. A numerical suffix resolves a collision with an already assigned key. Existing names, memberships and role UUIDs are preserved. A deleted role retains its key.

The installation seeds a permanent Role named General. Its [factory template](../../mp-backend/resources/metadata/acl/roles/general.json) specifies object actions, administration actions and each storage area. General applies only after assignment to a user or group. [Factory record protection](../../mp-backend/resources/metadata/protection/objects/Role.json) currently allows administrators to edit only its memberships. The policy addresses the stable record UUID. Each entry declares `editableFields` and separately controls grant edits with `protectPermissions`. A release can change these properties independently. The permanent identity and role key remain reserved. The role editor reads `protected` from the role inspection. Object and field editors read `protectedRoleIds` from the ACL response. The server checks the policy from the accepted catalog on every write independently of these hints.

### Role templates, creation and migration

The factory role template and the installation baseline belong to distinct layers of the [PostgreSQL catalog](GO_METADATA.md#postgresql-catalog-and-upgrade). The database Role record supplies the identity and memberships. The publisher resolves object, administrative and file permissions against that identity. Requests use the published grants.

| Event | Result |
| --- | --- |
| First installation | Create the General Role and its materialized definition, and publish its permissions. |
| Create a role | Publish empty grants for every object, module, administration section and storage area. Membership remains explicit. |
| Copy a role | Create an independent custom role with a snapshot of the source permissions. Leave users and groups on the source. |
| Create an object | Create its ACL in the same publication as its definition. General receives the current factory template's object rights. Custom roles receive empty entries, including roles with legacy object defaults. |
| Change one object's ACL | Only that object’s grants for custom roles can change. Future objects keep their own initialization rules. |
| Edit a custom role | A human administrator uses `GET` and `PUT /api/web/admin/acl/roles/{key}` with the publication revision. The editor publishes module access, resource settings and the selected role’s object grants together. |
| Inspect a role | A human reader with `roles.read` uses `GET /api/web/admin/acl/roles/{key}`. The [repository](../../mp-backend/internal/postgres/object_acl.go) checks the Role row and its key against the same snapshot as the grant. The response includes the role definition, revision, `roleId` and `policies` with only the selected role’s grants on visible objects. The full object policy and all writes require an administrator. |
| Transfer or restore an object | Publish General's current object grants in the same transaction as the object, including during [whole-system migration](GO_LEGACY_IMPORT.md#administrative-permissions). Keep the applicable ownership bindings and custom roles. |
| Migrate an installation | Replace General’s object settings and all its object grants from the shipped template. This includes task and archived objects, empty blocks and previous field or attribute restrictions. Other roles and all memberships retain their settings. |

The [publisher](../../mp-backend/internal/core/metadata/publication/role_creation.go) uses the factory role as the sole source for [General’s object grants](../../mp-backend/internal/core/metadata/acl_general.go). The [factory generator](../../mp-backend/tools/generalacl/main.go) refreshes the packaged copies without changing an object's ownership fields. Run `go run ./tools/generalacl -check` in `mp-backend` to verify them. A saved `$factoryBase` still tracks the baseline for independent administrative and file permissions. It is reserved for the publisher. Startup reports a required migration if any object lacks the current General entry, even if the baseline already matches. Publishing the same content leaves definition revisions unchanged.

Ordinary record creation commits the new Role record and its pending initialization together. An uninitialized role grants no membership rights. A successful creation response requires publication of the role's ACL. After a lost response, retry with the same idempotency key or draft revision to finish interrupted initialization. If the application restarts with a pending role, the [catalog check](GO_METADATA.md#physical-storage-and-publication) reports a required migration. `mpcrm migrate` finishes initialization before service resumes.

A human administrator chooses **Copy role** from a role card or row menu, including General. The [dialog](../../mp-frontend/src/workspace/RoleCopyDialog.tsx) submits `name`, `key` and the current catalog `revision` to `POST /api/web/admin/acl/roles/{sourceKey}/copy`. The [publisher](../../mp-backend/internal/core/metadata/publication/role_creation.go) reads the accepted object policies, including archived objects, field and attribute exceptions, effective module, administration and storage grants, and denied booking resources. It assigns the grants to a new UUID. The copy keeps no reference to its source. The compatibility property `definition.objects` cannot grant access to future objects.

[PostgreSQL](../../mp-backend/internal/postgres/role_publication.go) rechecks the administrator and active source under the publication lock. The record graph creates the Role from its name and key. The transaction publishes its permissions and consumes the pending marker before commit. Rejection rolls back both the record and its staged permissions. A duplicate key returns `409 role_key_taken`, a stale revision returns `409 acl_conflict`. On success the endpoint returns HTTP 201 with the new `id` and the dialog opens its editable permissions.

The [factory template](../../mp-backend/resources/metadata/acl/roles/general.json) grants General create, read, update, relationship changes (`relate`), assignment (`assign`), feed reading (`read_feed`), commenting and uploading attachments on all rows. Delete is limited to owned rows. The default ownership relation is `createdBy`. The creator counts as an owner even when the creator field is hidden. Administrators can enable a responsible user in [object settings](GO_METADATA.md#record-ownership-switches). General grants no settings administration rights. The same delete grant governs [moving a record to the trash and restoring it](RECORDS.md#trash-and-restoration). A delete grant alone cannot permanently remove records. Changing ACLs and assigning roles requires an authenticated human administrator. Access to the schema manager can be delegated separately.

Choose **Configure** beside the shield in the role card or **Role permissions** in the row menu to open the [role editor](../../mp-frontend/src/workspace/IdentityPermissions.tsx). Settings, CRM and Tasks share one draft. Changing an object or a tab keeps pending edits. The switch above each module’s object permissions changes only the module grant. Save publishes the entire draft once. Going back prompts before discarding changes and returns to the original card and list. An error leaves the draft open. A revision conflict starts the [same review as the object matrix](../../mp-frontend/src/workspace/save-access.ts).

The [shared table](../../mp-frontend/src/workspace/AccessMatrix.tsx) sizes the name column and ten permission columns against the available width. Shorter tables use only the leading columns. This aligns the management and booking controls with the task row and keeps the columns aligned when expanding a section. At narrow widths the table scrolls horizontally with the names pinned. For rows with children, clicking anywhere in the name cell toggles expansion. Enter and Space perform the same action. The permission selectors act independently.

The [Settings matrix](../../mp-frontend/src/workspace/SettingsMatrix.tsx) has **View** and **Edit** columns. A section offers Yes or No. A subsection under an allowed section offers **Same as section** or **No**. Denying View disables Edit. Closing a section disables the corresponding child selectors without removing explicit restrictions. Reopening it restores those restrictions until the administrator chooses inheritance. A dash marks an operation that cannot be delegated. The User, Group and Role record rows below the matrix control reading and access to private fields. A separate table controls file uploads and downloads.

The [CRM matrix](../../mp-frontend/src/workspace/AccessMatrix.tsx) lists ordinary objects by name. Search filters object and field names without resetting edits. A matching field opens its object row. The header and object names stay visible during scrolling. Each row shows read, create, edit, delete, link, assign, feed, comments, attachments and private fields in that order. A dash indicates an unavailable operation such as assignment when both ownership switches are off. Selectors use red for denial, green for full access and neutral text for partial access. Creation and the additional [protected field grant](#protected-field-values) use Yes or No. Other selectors offer only the applicable scopes. An operation with no read permission in this row is inactive. The [level editor](../../mp-frontend/src/workspace/access-levels.ts) retains untouched grants and exceptions. When narrowing multiple grants to the same scope, it combines permitted values within that scope, checking each attribute together with its parent field.

The Tasks tab uses the same matrix for `Task` and its fields. It also shows [management controls](../../mp-frontend/src/workspace/task-management.ts) for shared lists, shared folders, boards, columns, task types and resources. **Yes** enables create, update, delete and relate, adding read if absent. **No** removes the object's mutation grants including any old assignment grant. It preserves existing read grants, field restrictions on retained actions and the ability to use readable records as task destinations. For resources the choice covers `PlanningResource`, `ResourceSection` and `ResourceWorkingHours` together. It never edits bookings or occupancy. A legacy role with any management grant in a row displays **Yes**. Switching back before saving restores its exact previous scopes and exceptions. Once saved, a read grant added by **Yes** is an ordinary explicit permission. Disabling management later keeps that read, including access to board settings such as WIP limits and outcome requirements unless the grant restricts them. The editor submits changes through the ordinary object grant map in the same save as the task fields.

When a task reader has no explicit grants for the corresponding structure, the [record permission resolver](../../mp-backend/internal/core/metadata/record_access.go) exposes the built-in list and folder navigation fields. List membership and folder visibility still apply. Guests cannot see the owner’s placement or membership settings. With Booking and Occupancy read access, task readers also receive the board identity, resources and booking mode needed for planning. These fallback reads never authorize a write or widen an explicit policy from another role. Reserving a slot that sets the task schedule requires modification rights for those fields.

The separate **Booking** row controls `Booking` and `Occupancy`. Enabling it on a blank role supplies read access to resources and their categories for the picker. Existing resource read scopes and field exceptions stay in effect. Disabling it removes all reservation and occupancy grants, including legacy read-only grants. Expanding the row shows **Same as section** and **No** for each resource. A disabled row keeps its exceptions without allowing a local grant. The [role definition](../../mp-backend/internal/core/metadata/role_template.go) stores only denied resource UUIDs in `deniedBookingResources`. Its absence in older files means inheritance. The ordinary role publication and revision mechanisms carry the exceptions. See [booking permissions](GO_RESOURCES.md#per-resource-booking-permissions) for the combined checks.

Expanding an object lists the active fields with [applicable operations](GO_METADATA.md#browser-object-builder) from the same metadata revision. The assignee relation identified by the object policy appears only in the **Assign** column. Field search skips that relation. The creator and other fields with a similar caption remain searchable. A selector offers **Same as object** and levels strictly below the inherited limit. Hover or focus shows that limit. The editor exposes **Read**, **Edit** and **Feed** only when supported by the field. Nested rows align each control with the corresponding object column. A field’s own Access tab omits the other columns entirely. Edit governs changes to an existing value, including clearing it. The server still enforces the separate checks for setting the initial value, linking and assigning. Saving other field permissions preserves those exceptions. The read level caps later edits and access to field history. Private fields stay disabled until this role has the additional grant. Each row shows the selected role’s own rights. The server applies [combined permissions](#protected-field-values) across all memberships.

The draft retains the original scopes of each action together with pending field edits. Narrowing, disabling and restoring an action uses this copy, including its attribute exceptions. Only the active grants are published. Restoring inheritance on a field previously available only on a narrower grant carries its attribute restrictions to the wider grant. Other fields and the default for newly added fields stay unchanged.

The role response reports effective administration and storage grants, including independent file overrides. The editor sends `revision`, the complete `definition` and, optionally, a `policies` map from edited object names to arrays of grants for this role. An empty array revokes this role’s grants on that object. Omitted objects keep their policies when changing only resource grants. The object manager still owns the shared owner and group fields. The [role publisher](../../mp-backend/internal/core/metadata/publication/role_definitions.go) validates the grants against the same catalog, keeps the other roles and preserves untouched resource overrides. It rejects an invalid edit or a stale revision without applying any part of the draft. A request without policies can still edit resource settings. The compatibility property `definition.objects` must match the loaded role. A change to General through either permissions endpoint returns 403.

The role response reports active ownership fields and keeps the stored scopes of existing grants. With the group switch off, both the role editor and its read-only view display existing `group` levels as `own`. Editing another action preserves the stored levels. Both the role and object publishers reject new `group` grants and exceptions until the switch is back on.

The [record permission resolver](../../mp-backend/internal/core/metadata/record_access.go) combines direct and group roles first. With no object read grant, it disables all other operations, including creation. Otherwise, the combined read scope limits operations on existing records. For example, a user with read on owned records and delete on all records can delete and restore only owned records. Additional permissions can come from any assigned role. Creating a record requires no existing visible rows.

The `archive` and `restore` commands use `delete`. When reading legacy policies, [ACL normalization](../../mp-backend/internal/core/metadata/acl.go) keeps the widest of those three grants for each object and role after applying overrides. The same rule applies to stored role defaults. The next migration writes the unified grant. New web policy writes cannot supply separate archive or restore grants. This change leaves the archive of object and field definitions independent.

Each grant belongs to one object, one role, one action and one row scope. There are no individual record exceptions or permissions attached directly to a user. The same role may grant several scopes, each with its own fields. For example, someone can see the names of all invoices and the amounts of invoices they created or are responsible for. The broader name grant gives no access to amounts on other invoices.

| Scope | Rows covered |
| --- | --- |
| `all` | All active rows of the object. |
| `own` | The authenticated user created the row or is its assigned responsible user. An active `ownerField` identifies a visible, forward, single User relation. Creator ownership always uses the immutable `createdBy`. |
| `group` | The row is owned by the actor, or at least one group linked to the row is also a group of the actor. A many-to-many relation matches any of its linked groups. With the group switch off, this scope covers owned rows only. |

A user with no groups can create and read a record with `create: group` and `read: group` because the repository sets the creator on insertion. Another user with no groups gets no access from the empty memberships. Assigning the record to a different responsible user gives both the creator and that user ownership. The last editor (`updatedBy`) and the responsible user’s group memberships do not confer access. The same predicates apply when validating a draft and saving its graph.

### Field and attribute access

A field inherits the access granted on the row for that action. Its attributes inherit the field's access. Adding a field or attribute leaves the policy unchanged. An explicit `fieldAccess` or `attributeAccess` entry accepts one of the following levels.

| Level | Effect within a matching grant |
| --- | --- |
| `all` | Allow on every row covered by the parent permission. |
| `own` | Require the actor to be the creator or the assigned responsible user. |
| `group` | Require ownership or a common group between the row and the actor. |
| `none` | Deny this field or attribute for this grant. |

An attribute cannot make a denied field readable, and a field cannot extend the grant to additional rows. Another matching role or grant can independently allow the value. The optional `fields` array limits a grant's initial field set. With an explicit list, newly added fields start excluded. An empty array starts with no fields. An omitted list covers all ordinarily accessible fields. Delete grants take no field or attribute rules. File and administration policies grant an action on a resource and have no row levels. Earlier boolean field exceptions are read as `all` or `none`.

Metadata visibility, protected credentials, system-managed fields and API restrictions still apply. Creation, update, linking and assignment require both read and the relevant write grant for each affected field and stored attribute on that row. The two permissions may come from different roles. An integration also needs both read and write enabled for that field in its API settings. The [scope resolver](../../mp-backend/internal/core/metadata/record_access.go) includes the read predicates when checking writes against both current and proposed ownership. A compound write must authorize every stored attribute it replaces. The source record grants its [relation label](RECORDS.md#relation-labels-and-navigation) through the name attribute. For example, `Order.customerName` can display the current customer title even when `Customer` or its title field is outside the reader's grants. Restrict `customerName` on Order to withhold that label. Target row access still governs the linked identity and direct reads. System visibility and transport restrictions apply to the title in either case. With file read access the label of a closed target can also carry a [small avatar](GO_IMAGES.md#avatars-on-closed-relations). The source label grants no access to the original image or cover. For a readable target the image field must itself be readable. List pagination runs after the row scope has been applied. Mutations check the caller's action, row and written fields, including the affected physical relation endpoint. Ownership checks on a completed graph prevent an edit from moving a row outside its authorized scope. See the [Go record API](RECORDS.md#go-record-api) for record operations, versions, validation and retries.

The [SQL compiler](../../mp-backend/internal/postgres/records_permissions.go) binds the actor's group IDs as a parameter. Each record source joins the distinct matching IDs once, including a separate source for each related path. The same row mask governs selection, sorting, cursor boundaries and projection. Counts use the filtered source before seeking or limiting. A group shared through several links still contributes one record. Independent predicates outside the query planner can use an existence check.

PostgreSQL masks restricted scalar values, calculation diagnostics, image previews and individual collection attributes in the page projection. The [record projector](../../mp-backend/internal/postgres/records_read.go) omits denied attributes while preserving authorized nulls. A user expression needs access to the operands it evaluates. Hidden inputs remain unknown under negation and blank checks. A [published calculation](CALCULATIONS.md) has its own read grant.

### Protected field values

A human administrator can mark a field with `"settings": {"protected": true}`. An omitted setting is equivalent to `false`. This controls access to the field and all its attributes, independently of presentation and [factory protection](GO_METADATA.md#factory-protection).

To allow a role to work with protected values on one object, add the following entry to that object's `grants`, using the role's UUID.

```json
{"roleId":"8fd6d70f-e372-4a2c-981b-4151dd508af1","action":"protected_fields","scope":"all"}
```

Omit the entry to disable it for that role. Only `all` is valid. The entry accepts no field lists or exceptions. In a role template, `objects.actions.protected_fields` accepts `none` or `all`. The factory General template and earlier templates without this action default to `none`.

The repository resolves this permission once per object for the caller's direct and group roles. Any of those roles can supply it. Ordinary permissions still determine which rows, fields and attributes the user may read, set on creation, change or clear. For example, a reader with `protected_fields` can read a protected passport number only on otherwise authorized rows and cannot edit it without update access. Human administrators retain their usual access. API key scopes still apply.

Without the permission, the field follows the same rules as a denied field in records, schemas, [API discovery](GO_OPENAPI.md), filters, sorting, history and file access. The editor can use the resulting projection directly, with no extra request or per-row flag. Changing the protected set invalidates the authorization fingerprint used to replay saved responses.

Protection does not propagate through dependencies. [Computed fields](CALCULATIONS.md#computed-fields-in-go), including lookups and rollups, retain their own access rules. [Relation labels and navigation](RECORDS.md#relation-labels-and-navigation) follow the same rules as for any other field. For example, a permitted formula can reproduce a protected address, and a relation label can show a protected title even when `canOpen` is false. Administrators must restrict the result field, the source relation or its name attribute separately if those outputs are sensitive.

### Managing a policy

The [Access tab](../../mp-frontend/src/workspace/BuilderAccess.tsx) in the object manager presents the [role matrix](#role-templates-creation-and-migration) with one row per role, including roles with no grants. Expand a role to edit exceptions on the published fields. In a [published field dialog](../../mp-frontend/src/workspace/BuilderPublished.tsx), Access shows just that field’s operations for each role. Both use the same field operations and inheritance limits as the role editor. General is read-only.

Each Access tab edits a complete object policy. **Save** submits all changed roles together, retaining General and grants outside the visible rows. Applying ordinary field settings and saving access are separate operations. Leaving the matrix or refreshing after an error requires confirmation to discard a draft. A failed save preserves edits. On a revision conflict the matrix compares the original policy, the edited grants and a newly authorized snapshot. Independent changes survive. For each intersection the administrator can keep the saved value or replace it. Cancelling any choice keeps the whole draft. The next command checks the reviewed revision and current access. A missing field or a conflict without a newer snapshot requires a refresh.

A signed-in human administrator can use `GET /api/web/admin/acl/{object}` to read one policy. The response includes the opaque publication token `revision` from the same snapshot as the policy. It also includes `availableScopes` with stable scope names. It includes `all` and `own` because every record has a creator. The catalog offers `group` only with an active group binding. The response retains configured ownership headers and grants even while a binding is disabled. Record checks and the authorization digest use only active bindings. The permissions editor displays the effective scope and disables assignment when both switches are off. The response includes the permanent `defaultRoleId` for General. A fully disabled policy can have an empty `grants` array. The [metadata publisher](../../mp-backend/internal/core/metadata/publication) returns the policy from its published snapshot. Reading a table or its policy requires no file reads or compilation of the object manager catalog.

To replace a policy, send its complete JSON representation to the same path with `PUT`, the session cookie, a trusted origin, `Content-Type: application/json` and the session's CSRF header. Clients may omit the derived `defaultRoleId`, `protectedRoleIds` and `availableScopes` properties or echo the values returned by GET. Omit `ownerField` and `groupField` or return their configured values. Echo every protected role grant unchanged. The server rejects attempts to redirect ownership or add group rules and exceptions without an active group binding. Include the nonempty `revision` from the GET that supplied the policy being edited. Omitting it returns 400. A successful write returns 204. Unknown objects return 404. Invalid grants, unknown logical fields or attributes, and invalid ownership selections return 400. A change to the published catalog since that read returns 409 and leaves the policy unchanged. Fetch the policy again and reconcile any intended edits before resubmitting. This check also applies when another object changed, because a policy depends on the published catalog. This administration route is available only under `/api/web`.

For example, suppose an existing Invoice policy already binds a single User relation named `responsible`, a Group relation named `team`, a currency field named `amount` and an existing role with the UUID shown below. The following excerpt shows the custom grants for a replacement. The client also includes all General grants from GET. It gives the example role the name of every invoice. On invoices the caller created or is responsible for, the same role can also see the amount, with the currency attribute excluded.

```json
{
  "revision": "<revision returned by GET>",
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
      "fieldAccess": {"amount": "all"},
      "attributeAccess": {"amountCurrency": "none"}
    }
  ]
}
```

To revoke all custom roles, return only General’s grants with the current `revision`. An effective policy change issues a new metadata publication and invalidates earlier replay authorizations. Sending an equivalent policy preserves the digest. On upgrade, existing accounts and keys keep their identities. An administrator must assign roles and configure grants before ordinary records become accessible to new users.

PostgreSQL locks the publication and verifies the accepted schema, administrator and role references even for an equivalent policy. For a single policy change it can retain the physical schema and stored calculations. Pending schema work and storage upgrades still go through the full transition. The new grants, effective digest and replay authorization revision commit together.

The [shipped object ACLs](../../mp-backend/resources/metadata/acl/objects) and installation overrides identify roles by key. The publisher binds them to UUIDs. In object ACL format 2, each named block is the complete set of grants for that role. Removing a custom role's last permission leaves an empty block. The publisher upgrades older sparse blocks and UUID-keyed removals using the custom roles' effective permissions. Removing an administration or file-storage override resets that resource to its shipped policy.

In the following legacy object ACL, publication replaces the empty `general` block with the current template. The `sales` role keeps its access to orders. It can read `margin` only on its own rows and cannot read `internalNote`. Other fields inherit the read grant.

```json
{
  "FormatVersion": 2,
  "RevisionVersion": 1,
  "general": {},
  "sales": {
    "read": {
      "all": {
        "fieldAccess": {"margin": "own", "internalNote": "none"}
      }
    }
  }
}
```

Omitting a field exception from the role's complete grant restores inheritance from the object action. The web policy still uses UUIDs and the full `grants` array. The persisted role blocks use stable keys.

[Migration](GO_METADATA.md#postgresql-catalog-and-upgrade) resolves legacy pending policy writes before importing the accepted definitions. Conflicting definitions stop publication. Preserve the affected files, resolve the reported discrepancy and retry the migration.

The [record repository](../../mp-backend/internal/postgres/object_acl.go) resolves direct and group memberships through the indexed relation tables in the record transaction. It applies the corresponding grants from the metadata snapshot accepted by that transaction. PostgreSQL retains the live assignments, the accepted publication fingerprint and the information needed to invalidate replays.

## File and administration permissions

The active metadata catalog keeps separate policies for [storage purposes](../../mp-backend/resources/metadata/acl/files) and [administrative sections](../../mp-backend/resources/metadata/acl/admin). Effective rights are the union of a user's direct roles and the roles of their groups. Granting General to an object does not assign that role to any user. Human administrators retain full access. A public API key belongs to a separate API user whose role grants and key scopes must both permit a transfer.

| Policy | Factory behavior |
| --- | --- |
| `files/files` | General can create and read files. |
| `files/backups`, `files/logs` | General has no access. Each purpose can be granted separately. |
| `admin/metadata` | `read` opens ordinary configuration through the [manager view](../../mp-backend/internal/core/metadata/manager_view.go). Publishing definitions requires `update`. Privileged operations such as changing the protected field set or transferring an installation require a human administrator. |
| `admin/catalogs`, `admin/localization` | Independently control [option lists](FIELD_VALUES_GO.md#contacts-and-shared-choices) and [translations](GO_METADATA.md#browser-object-builder). |
| `admin/groups` | `read` shows the group directory subject to Group record access. |
| `admin/users` | `read` shows the user directory in Settings subject to User record access. Account administration remains separate. |
| `admin/roles` | `read` shows the role directory in Settings and allows [role inspection](#role-templates-creation-and-migration). Membership fields in both directions require this grant and their normal record permissions. |
| `admin/sharedFilters` | `update` lets a human reader create, edit or remove [shared filter presets](QUERY_API_GO.md#saved-views) on readable objects. The saved definition must have a filter and no sort or columns. Only administrators can publish general shared views. |
| `admin/jobs` | `read` permits inspecting [queues, runs and schedules](GO_JOBS_API.md#operating-the-queues). `update` permits adding queues and changing group settings and schedules. `create` permits [deferring a single record update](RECORDS.md#selecting-and-changing-multiple-records) under the caller’s record permissions. Owners can [inspect their own bulk runs](GO_JOBS_API.md#bulk-imports-and-exports) independently. |
| `admin/audit` | `read` opens the [cross-object audit log](GO_HISTORY.md#administrative-audit). Each entry still requires record and history access. |
| `admin/storage` | A role can be granted `read` for connection and assignment settings and `update` to change them. Responses never include connection credentials. |
| `admin/crm`, `admin/tasks` | General receives both module entry grants. Each module has an independent `read` action. |
| `admin/actions` | `read`, `create` and `update` govern [manual action settings](GO_WORKFLOWS.md#editing-and-running-in-the-browser). Selecting or changing a standalone action on a graph requires `actions.read` and `actions.update`. These grants also apply when publishing or withdrawing a subscribed graph and when saving, switching or deleting a subscribed [outgoing rule](GO_WEBHOOKS.md#named-actions). Creating an action in the trigger editor additionally needs `actions.create`. |
| `admin/automations` | `read` exposes complete workflow drafts. `create` starts a draft and `update` edits an existing one. |
| `admin/triggers`, `admin/webhooks` | [Publishing or deactivating a workflow](GO_WORKFLOWS.md#publish-a-process) requires `automations.read`, `automations.update` and `triggers.update`. A live or newly activated inbound webhook also requires `webhooks.update`. |
| `admin/apiKeys` | `read` lists [keys](INTEGRATIONS.md#api-key-lifecycle), `create` issues a key and `update` rotates or revokes one. |
| `admin/outgoing` | `read` lists [rules, deliveries](GO_WEBHOOKS.md#standalone-rules) and [signed subscriptions](GO_WEBHOOKS.md#configure-a-subscription). `update` permits editing. A [webhook action](GO_WEBHOOKS.md#named-actions) additionally requires the corresponding action grant. Both the caller’s and publisher’s data access are checked at delivery. |

The [settings compiler](../../mp-backend/internal/core/metadata/settings_access.go) records each section in `definition.settings` with `read`, `update` and optional `denyRead` and `denyUpdate` arrays of child names. The sections are `schema` (objects, catalogs, translations), `automation` (processes and manual actions), `access` (users, groups, roles), `integrations` (API and outgoing webhooks) and `system` (storage, audit and jobs). A browser save must preserve the displayed flat flags of these resources. The publisher computes their new values from the matrix. Add a new delegated child to its section, its resource policy, the role upgrade, workspace projection, editor and navigation. Missing children in grouped roles inherit the parent. The server checks view access before executing a subsection command.

For each ungrouped role, the [publisher](../../mp-backend/internal/core/metadata/publication/role_creation.go) applies prior resource overrides before merging commands. An effective creation or modification grant becomes View and Edit for that subsection. A reader retains View only. A denied sibling becomes an explicit exception where needed. The next publication preserves the stored choices. Review these changes when upgrading.

* An issuer can now list, issue, rotate and revoke API keys. Only prior key managers receive outgoing webhook management.
* A previous metadata grant seeds Objects, Catalogs and Translations. A previous role reader retains both Roles and Groups.
* Background jobs editing covers deferred record changes, queues and schedules. A role with an existing `jobs.create` grant gains queue management. An older format with no such grant contributes no scheduling permission.
* Editing Automations covers creating and updating graphs, activating them and configuring incoming webhooks. Manual launch actions have their own editing grant.
* Account and membership changes, access rules, environment control and installation backups remain administrative. [File transfer](GO_STORAGE.md) grants stay independent. The role editor preserves the unused file `delete` flag.

The [record authorization layer](../../mp-backend/internal/core/metadata/record_access.go) checks the module before applying object grants. Tasks covers Task, TaskFolder, TaskList, TaskBoard, TaskStage, TaskType, PlanningResource, ResourceSection, ResourceWorkingHours, Booking and Occupancy. User, Role and Group are shared identity objects with independent policies. Their record permissions still govern ordinary references, names, user logins and role keys. A directory grant alone cannot expose a record. All other record objects require CRM. A module grant and an object grant may come from different memberships. Without the module grant even an explicit object grant cannot open its records. Entering a module alone gives no access to its records.

The [role publisher](../../mp-backend/internal/core/metadata/publication/role_definitions.go) upgrades previously accepted role definitions that predate these module grants. It enables both modules to preserve existing record permissions, leaves action management disabled and carries the old effective API key management grant into listing and issuance. Subsequent publications preserve explicit choices.

General receives no other factory grants in the administrative sections. Changing ACLs or memberships and resetting a blocked IP through the web API require a human administrator. An operator with private socket access can also use [the CLI](GO_CLI.md#iam-unblock-ip) for an address reset. Publishing definitions still enforces the factory protection on system objects and fields. Access to storage settings and access to stored content are independent.

Each factory resource declares its supported actions. Installation overrides for files and administration can override individual grants. For example, the following `acl/files/files.json` removes upload permission from General and leaves its inherited download permission in place.

```json
{"FormatVersion":1,"RevisionVersion":1,"general":{"create":null}}
```

Within a role, each member names an action supported by the resource. The factory file declares these actions in `$actions`. An empty object grants that action. A null value removes the inherited grant. Omitted entries continue to inherit from the factory. Save changes through the role editor. The catalog validates role references and actions before activation. Resource permissions are part of the publication digest and can change on an existing session or key without reissuing credentials.

File content is immutable. Upload consumes `create` and download consumes `read`. There is no `update` action. A `delete` action is defined for explicit grants, but the transfer API currently exposes only upload and download. The [file storage contract](GO_STORAGE.md#integration-api) lists the required key scopes.
