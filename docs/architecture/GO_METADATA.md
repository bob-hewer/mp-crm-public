# Go CRM metadata

PostgreSQL owns the active catalog of definitions, protection and permissions. The [publisher](../../mp-backend/internal/core/metadata/publication) validates changes through the [compiler](../../mp-backend/internal/core/metadata) and activates one immutable catalog after commit. The browser and [operator commands](../../mp-backend/internal/cli/metadatacmd) share this publisher. See [PostgreSQL catalog and upgrade](#postgresql-catalog-and-upgrade) for authority, identifiers, recovery and the transition from installation files.

## Definitions

The [factory tree](../../mp-backend/resources/metadata) is embedded in the binary. The installation layer in PostgreSQL supplies additional definitions and permitted overrides. The distribution and legacy import use `definition/field-types/<type>.json` and `definition/objects/<Object>.json`. The separate `acl/objects/<Object>.json` files declare [access to records](ACL.md#managing-a-policy). The final path component supplies the stable key. Each object document owns its fields, relations and object settings. A relation uses the field key to bind its allowed target objects. Its field type determines the shape of the endpoint. Object keys use UpperCamelCase and field keys use lowerCamelCase. Technical keys identify persisted data. Changing an object's display label leaves its storage intact.

Each user-defined [choice catalog](FIELD_VALUES_GO.md#contacts-and-shared-choices) has an installation definition addressed as `definition/catalogs/<uuid>.json`. Its publication uses the same revision and transaction as the other definitions. During an upgrade, embedded lists move out of object settings under their existing UUID. For an unnamed list used by one field, the upgrade replaces the old eight-character UUID placeholder with a name and a key generated from that field. Lists without a unique consumer retain the placeholder until named in settings. Explicit names are preserved. Edits to the old source or an occupied destination stop the upgrade.

The [publisher](../../mp-backend/internal/core/metadata/publication/manager.go) resolves new `enum` and `multi_enum` fields after filtering the object overrides. It preserves any existing reference. Otherwise the [field catalog generator](../../mp-backend/internal/core/metadata/field_catalogs.go) moves even an empty option list into its own source and writes a UUID reference on the field. The initial key combines the object and field keys in lower camel case, for example `orderStatus`. Numeric suffixes resolve collisions. The name joins the singular object caption and the field caption with ` · `. Russian and English captions fall back independently to the base captions and then to the technical keys. This initial copy keeps later edits to either definition independent. The UUID derives from the object and field identifiers so preview, background replay and acceptance produce the same digest.

Startup detects inline choices left by earlier publications. Migration stages both sources in the same transaction and verifies that the field's old keys and option IDs survive under the expected UUID. It leaves record storage and unrelated text suggestions intact. The [factory](../../mp-backend/internal/core/metadata/factory_catalogs.go) derives its own protected catalogs from shipped fields and keeps them in the factory layer.

Example of a definition addressed as `definition/objects/Payment.json`.

```json
{
  "FormatVersion": 1,
  "RevisionVersion": 1,
  "fields": {
    "amount": {"type": "currency"},
    "payer": {"type": "parent"}
  },
  "relations": {
    "payer": {"targets": ["User", "Payment"]}
  }
}
```

A field type declares its available settings and its attribute roles, suffixes, value kinds and storage. Its component key identifies the control used to present the field. An attribute can occupy a typed column, come from a relation or be derived on read. For example, `payerName` has no independent column. A `currency` field has an exact decimal value and a currency attribute. The [record projection](RECORDS.md#go-read-projection) defines their wire representation independently of the SQL layout.

Field keys ending in `ParentType` or `ParentTypes`, including `parentType` and `parentTypes` themselves, are reserved. The compiler checks all other generated names against fields and attributes in the same object. A scalar `payerType` and a polymorphic `payer` can coexist. An independent `payerId` conflicts with the generated ID of that relation. The complete candidate is checked before any DDL runs.

Every object receives the four server-owned audit field types `createdAt`, `createdBy`, `updatedAt` and `updatedBy`. They reuse timestamps and single references to `User`. The [factory types](FIELD_VALUES_GO.md#factory-types) include single and multiple polymorphic references and [single and multiple contacts](FIELD_VALUES_GO.md#contacts-and-shared-choices). A declared type supplies metadata. Generators, record validation, file management and expression evaluation each need their corresponding runtime. Lookup and Rollup can be virtual or stored. Record projection requires a checked result type.

### Manual creation

The setting `allowCreateManual` controls standalone creation in generic CRM views. The setting `allowCreateRelation` controls creation of that object from any relation or related table. Each defaults to enabled. The object editor exposes both switches together under **Relation settings** as **Manual creation** and **Create from a relation field**. Task ships with its standalone button disabled. Quick input and placement on a calendar grid still check the task creation grant.

The browser object catalog reports disabled overrides without changing `actions` or `navigation`. The [workspace](../../mp-frontend/src/workspace/schema.ts) applies the list setting to ordinary views. [Related creation](QUERY_API_GO.md#record-schema-for-editors) requires an enabled target, an enabled direction on the source field, target grants and inverse permissions. Turning off the target preserves each field's value and keeps selection of existing records available. These switches do not grant write access. API v1 omits the object overrides and retains the original field setting name.

Both the field and relation editors edit the same base switch and optional `toggleCreateWhen` conjunction on the source field. The [rule compiler](../../mp-backend/internal/core/expressions/rules.go) binds it to that source object. A match reverses the local switch. A single rule covers all allowed types of a polymorphic field. The server evaluates accepted drafts and checks the [related command](../../mp-backend/internal/postgres/relation_creation.go) in its final transaction, including links supplied from the opposite side. Neither a matching rule nor a placement can override the target prohibition.

In a [draft graph](RECORDS.md#saving-a-draft-graph), each link from a node closer to the root to a new node farther away must allow creation in that direction. Two nodes at the same distance already have independent paths from the root. A link between them requires ordinary link permissions only. For example, two items created directly from an order can refer to each other even if an item cannot create another item through that field.

Object settings accept a `preventDeleteWhen` conjunction in the same condition language. Before changing a record, the [lifecycle transaction](../../mp-backend/internal/postgres/cascade.go) checks the locked plan for delete and archive, including each object that loses its last active parent. Each condition reads one batch per object and relation frontier. With no rule there are no additional reads. A match or unavailable input blocks that transaction without revealing protected values. Preview rolls back the same operation, and execution checks the current graph again. A background batch checks each page in its own transaction. Restore and permanent cleanup retain their separate policies.

The [metadata loader](../../mp-backend/internal/core/metadata/creation.go) and native transfer normalize `allowManualCreate` on objects and `allowCreate` on fields before comparing definitions or checking protection. A new name takes precedence when both are present. Publication rewrites installation overrides and export uses the current names. The [schema transition check](../../mp-backend/internal/core/schema/transition.go) recognizes the old boolean creation switches on the four relation field types and the retired text list on polymorphic relations. Other declaration changes still require a migration. After a successful migration, `mpcrm migrate` reports the object, polymorphic field and types formerly blocked by `disabledCreateTargets` when creation is enabled. Native package preview lists the same changes in `creationChanges` for incoming fields. Review the list before confirming the import. The field's base switch now applies to all of them. To prevent creation of a target from every field, disable **In relations** on that target.

### Global search fields

In the object editor, **Global search fields** writes an ordered list of additional field keys to `/settings/searchFields`. Omission and an empty list both retain normal title search. The [catalog](../../mp-backend/internal/core/metadata/object_views.go) supplies choices and validates the complete selection at publication. Eligible fields are active and listed, have search enabled and have a visible, filterable stored value. Supported types are `short_text`, `long_text`, `rich_text`, `auto_number`, `email`, `phone`, `url`, `contact` and the four corresponding `multi_` contact types. Select the logical field key, including for a compound contact with a separate value attribute. The current title is excluded. When changing the title or retiring a field, remove conflicting bindings in the same publication. The editor does this automatically.

[Browser search](QUERY_API_GO.md#global-search) checks each caller's permissions independently of this choice. See [content matching](QUERIES.md#content-matching) for preparation of existing records and the cost of changing the selection.

### Settings declared by a field type

Even an empty custom object offers a label, description and optional title field. Title choices are restricted to eligible fields of that object. Each field type declares its own configurable settings. The technical key identifies the field and is read-only after creation. Settings include editability, presentation and copying, defaults and applicable query capabilities. Enum types also declare options and option sources. A setting declaration can restrict structured values to the members supported by that type. For example, an ordinary field can offer conditional visibility, editability, requiredness and invalidity (with a message). Generated and calculated types offer only visibility among those conditions. The catalog validates configuration and binds calculation programs. The [record repository](CALCULATIONS.md#computed-fields-in-go) evaluates computed fields and manages Lookup copies. The [rule compiler](FIELD_VALUES_GO.md#dynamic-rules) binds ordinary conditions to the same catalog before publication.

Configurable field types declare the boolean [protected value setting](ACL.md#protected-field-values). The four server-owned audit types have fixed settings. A delegated metadata editor sees `/settings/protected` as read-only and can preserve it when editing other settings. Only a human administrator can change the effective set of protected fields through the manager. The server compares the published and proposed definitions, including omissions in replacement documents, and rechecks authorization when applying a background change.

The same administrator check protects changes to `settings.kanbanColumns`, including removal by omission. A delegated editor can still publish unrelated changes while preserving these rules. [Pipeline routes](GO_PIPELINES.md) retain their own publication contract.

The [record image settings](GO_IMAGES.md#record-images-in-collections) determine which image appears in collections. The compiler checks the active field count and indexes its key and mode in the published catalog.

### Field help

Field types supporting `settings.description` also declare the optional boolean `settings.descriptionEnabled`. With no flag, an existing nonblank description is enabled. An explicit false hides help without deleting text. Empty and whitespace-only strings never produce an indicator. The text retains line breaks, has no separate length restriction and shares the 1 MiB browser metadata change budget. The existing publication and configuration transfer paths carry both properties in the field definition. Changing types preserves them where both declarations permit editing. Generated fields without these settings cannot opt in. Access to the flag is limited by the description policy.

The authorized record schema carries these settings. The shared field caption renders literal text in its help panel, without a separate tab stop. Errors and warnings take priority, in that order. Clearing feedback restores enabled help. This is distinct from the [record description](#record-description).

### Hidden record fields

Set `settings.hidden` to `true` on a configurable field to remove it from ordinary record projections for every principal. Omission defaults to false. The metadata manager still follows [factory protection](#factory-protection) so an authorized editor can reverse the change. Use that policy for fixed system fields.

This setting covers editor schemas, values, direct edits, related paths, search, filters, history and file access through the field. A hidden title cannot supply a relation label. An old draft containing a now-inaccessible assignment cannot be read back as authorized input. The setting preserves the stored column, data and record version. A separate calculation that uses the value retains its own output policy. Review those outputs when hiding an input.

Use `presentation` for layout preferences and [protected fields](ACL.md#protected-field-values) for a role-dependent grant. A layout preference alone can leave a value available to the browser. The global visibility gate applies before role checks.

### Workflow service fields

A workflow can keep a value on a business record for later steps or other processes. The [field publisher](../../mp-backend/internal/core/metadata/publication/workflow_fields.go) adds a hidden scalar column to the existing object definition. It uses the normal revision check and schema transaction. Record updates retain the existing row version check and field and attribute grants. Service fields cannot be calculation inputs, filters, search or ordering keys. Ordinary record schemas, history and the metadata manager omit them. Saving the rest of the object preserves their accepted definitions.

The browser requests `GET /admin/workflow-fields?object=Order` separately from the card schema. This projection requires graph and object read access. Only a human administrator can submit `POST /admin/workflow-fields` with `object`, `revision`, a new lowerCamelCase `key` of up to 63 characters, `type` and optional `label` and `publishExternal`. The editor generates the key unless an integration needs a specific one. The field stores its display name in `settings.label` with a limit of 120 characters. The object must allow adding fields. Supported types are `short_text`, `long_text`, `integer`, `decimal`, `boolean`, `date`, `datetime` and `duration`. A stale revision or duplicate field key returns HTTP 409.

The publication stores `settings.hidden: true` and `settings.workflowService.publishExternal`. The latter defaults to false and is fixed when the column is created. For an authenticated API key, the record detail response places explicitly published values under `values._service` when the caller can read the row, field and attribute. It omits the group if no field qualifies. The integration OpenAPI contract advertises the optional read-only group without listing field names. Direct record writes cannot set these values. The [step adapter](../../mp-backend/internal/postgres/workflow_service_fields.go) shares the pinned record model and compiles separate read and write policies only when the catalog contains service fields.

### Record description

The [object builder](../../mp-frontend/src/workspace/BuilderSettings.tsx) reserves the key `description` for the **Description** switch when adding fields. When the editor can add `rich_text` fields, turning it on adds an optional field through normal publication. The [factory Task](../../mp-backend/resources/metadata/definition/objects/Task.json) includes this field by default. The field manager still supports other rich text fields. Object help in `settings.description` stays independent of record content.

The [publisher](../../mp-backend/internal/core/metadata/publication/manager.go) compares the submitted candidate with the active catalog. For a newly authored `description` it accepts only `rich_text`, including on a new object. Existing fields keep their original contracts. The operator, configuration transfer and restore paths can still load older definitions containing other types.

Turning the switch off before publication cancels the pending field. After publication the switch controls the field's `presentation.create`, `compact` and `detail` flags together, subject to permission to edit presentation. This preserves stored documents, rules and grants. Turning off presentation alone leaves authorized API access intact. A hidden, archived or deleted field or a different type already using that key prevents automatic creation. The [browser schema](QUERY_API_GO.md#record-schema-for-editors) identifies the document for the main card block.

### Record checklist

The **Checklist** switch in object settings uses the same presentation flags as the [record description](#record-description). It adds an optional `checklist` field with key `checklist` or reuses the active field with that key and type. Disabling a published checklist preserves its contents and configuration. The manager protects the primary checklist from removal in the field list. Other named checklists remain independent. A conflicting field keeps its type and prevents automatic creation. A fixed checklist on the factory Task stays read-only here.

### Default titles and paired relations

An ordinary new object receives a short text field named `name`, with `required: true`, and uses it as its default title. This is an ordinary editable field. Set `fields.name.settings.required` to `false` on a declared `short_text` field to make it optional. The builder can instead declare a different initial text field and set both `settings.titleField` and `settings.implicitName: false`. In that case the loader requires an eligible title and skips generation of an additional required `name` field. Omitting this setting preserves the original behavior even for older definitions with a custom title. An explicit title selection survives publication. An existing field named `name` with an incompatible type is preserved and does not become an automatic title.

An upgrade can add a required title field to a populated object. Existing rows keep their values, including nulls. Publishing the definition does not generate titles or require a backfill. The [record write contract](RECORDS.md#go-record-api) determines when the field must be filled.

The [compiler](../../mp-backend/internal/core/metadata/option_catalogs.go) installs the reserved `tags` multi-select on each object. An authorized [editor schema](../../mp-backend/internal/postgres/record_schema.go) identifies this field with `tagField`. The [system tag catalog](FIELD_VALUES_GO.md#system-tags) supplies its options. The field cannot be redefined by an object editor. Its presentation allows selection in lists and the layout editor and retains `copyable: false`. The [card layout](LAYOUTS.md#card-document) controls placement.

When upgrading from the old CRM and task tag relations, the [publisher](../../mp-backend/internal/core/metadata/publication/source_upgrade.go) stages the removal of the source declarations and policies in the publication transaction. The [schema upgrade](../../mp-backend/internal/core/schema/tags.go) checks the exact managed bindings. Under the publication lock the executor drops only empty edge and target tables with restricted DDL, then installs the collection column. An existing interim system collection can be renamed in place. The upgrade never derives tag keys from linked record IDs. Occupied tables, unknown definitions and conflicting source edits stop publication and leave the accepted schema intact.

A relation may have a named inverse. Both objects declare their respective fields. The owner declares ordinary targets. The reverse side must have one fixed target. Its `inverseOf` names the owning field on that target. A new inverse may be added to an existing owner. Changing an already published binding requires a conversion.

A polymorphic owner has one `relation_many` inverse per allowed target. For example, `Item.owner` can point to an Order or a Project. Both parents expose their own collection with `"targets":["Item"],"inverseOf":"owner"`. [Publication](../../mp-backend/internal/core/metadata/publication/inverse_fields.go) adds missing endpoints for new and existing relations in the same transaction. It reuses existing bindings by target and owner field, even when the names differ. [Key selection](../../mp-backend/internal/core/metadata/inverse_fields.go) skips occupied field and attribute names, including other pending changes. A generated collection starts with the owner’s plural caption and its translations when available. Repeated publication keeps edited names, settings and stored links. A queued autosave that omits the new endpoint retains its accepted definition.

Where factory protection forbids manual binding, the loader derives a read-only collection from the validated owner. It does not grant editing rights on that object. Ordinary record and field access still govern the visible members. Moving a child changes the original reference and invalidates both parent collections. Clearing the reference and moving the child leave the child active.

The [browser editor schema](QUERY_API_GO.md#record-schema-for-editors) uses the [compiled binding](../../mp-backend/internal/core/metadata/relations.go) to expose the opposite key as `inverseField` in both directions. This lets a related creation card display its source even when several fields point to the same object. The [projection](../../mp-backend/internal/postgres/record_schema.go) requires visible keys, pairing metadata and readable relation identities at both endpoints. The inverse collection can name the polymorphic owner. The owner itself omits the hint because the collection key depends on the chosen type. Unpaired and restricted links also omit it. The integration API also omits it. Use the target schema and current row rules before displaying a value. A single assignment on the source establishes both ends in the [record graph](RECORDS.md#saving-a-draft-graph).

Render a **Cascade delete** checkbox for each declared endpoint. Bind the checkbox beside Item to `Item.relations.order.cascadeDelete`. Checking it makes the **Item** eligible for deletion when the Order goes to the trash. The location of the foreign key does not determine the direction. Each boolean defaults to false. Omit a false flag or publish it explicitly. Both ends can opt in. In these object fragments deleting a line leaves the order intact.

```json
{
  "Order": {
    "fields": {"items": {"type": "relation_many"}},
    "relations": {"items": {"targets": ["Item"], "inverseOf": "order"}}
  },
  "Item": {
    "fields": {"order": {"type": "relation"}},
    "relations": {"order": {"targets": ["Order"], "cascadeDelete": true}}
  }
}
```

If the checked endpoint holds a collection, deletion must remove its last active peer **in that field**. Other relations are independent. Publication rejects enabling the flag on User, Role, Group, audit fields or system-managed fields. Archived and deleted fields do not propagate deletion. See [preview and restore](RECORDS.md#cascade-preview-and-restoration) before building a confirmation dialog.

| Owner | Inverse | Physical storage |
| --- | --- | --- |
| `relation` with an individual `unique` index | `relation` | One unique foreign key, read from either side as a single reference |
| `relation` | `relation_many` | One foreign key, read in reverse as a collection |
| `relation_many` | `relation_many` | One edge table with the endpoints reversed |
| `parent` | `relation_many` per type | One typed reference on the child |
| `parent_many` | `relation_many` per type | One edge table for all parent types |

For example, the following instance definitions pair a vehicle with at most one permit. The foreign key belongs to Permit. The inverse field cannot declare its own unique constraint. A second unpaired ordinary reference would be an independent link.

```json
{
  "Vehicle": {
    "fields": {"permit": {"type": "relation"}},
    "relations": {"permit": {"targets": ["Permit"], "inverseOf": "vehicle"}}
  },
  "Permit": {
    "settings": {"indexes": {"fields": [{"field": "vehicle", "unique": true}]}},
    "fields": {"vehicle": {"type": "relation"}},
    "relations": {"vehicle": {"targets": ["Vehicle"]}}
  }
}
```

This excerpt shows the `objects` member of a manager save. On disk, place each entry in its own object definition. Both fields use the single-reference wire shape described under [relation changes](RECORDS.md#paired-relations-and-unique-sets).

### Object indexes

The object setting `settings.indexes` holds two ordered arrays. Each entry in `fields` describes one logical field. Each entry in `groups` identifies a combination by `id` and lists its logical field keys in `fields`. Use field keys from the same object. The following example reserves each email address, checks names independently for possible duplicates and indexes status for ordinary filtering.

```json
{
  "settings": {
    "indexes": {
      "fields": [
        {"field": "email", "unique": true, "dedup": true},
        {"field": "name", "dedup": true},
        {"field": "status"}
      ],
      "groups": []
    }
  }
}
```

| Entry | May the value repeat? | How clients use it |
| --- | --- | --- |
| `{"field":"status"}` | Yes | Ordinary lookup. No duplicate suggestions. |
| `{"field":"name","dedup":true}` | Yes | Offer a comparison when the name matches. |
| `{"field":"code","unique":true}` | No | Identify one active record by its exact key and allow navigation on collision. |
| `{"field":"name","unique":true,"dedup":true}` | Only distinct stored spellings | Enforce the key and also suggest names differing in case or outer spaces. |
| `{"fields":["invoice","order","orderLine"],"unique":true}` | Only individual components may repeat in a complete tuple | Check the combination as one key. |

Optional flags default to false. Responses include both booleans. A field may have a single individual entry and also participate in multiple groups. Set both flags on that one entry if both behaviors are needed. Repeating a single-field entry or using an ineligible field returns `invalid_index_field`. The object accepts up to eight lookup-only entries and up to eight entries with `dedup` enabled, including those also marked unique. Individual unique keys have no separate count limit.

Use active stored scalars, including compound scalars, and owning single references. A currency contributes both amount and currency code. A relation contributes its globally unique target ID. Collections, JSON documents, derived values, inverse links, system-managed fields, audit fields and credentials are ineligible.

In the manager, find `/settings/indexes`. Under `declaration.shape.properties`, populate the single picker from `fields.items.properties.field.choices` and the group picker from `groups.items.properties.fields.items.choices`. The group declaration exposes fixed booleans through `const`. Preserve both arrays and the order of group members. The manager withholds the entire value when it references a hidden field. Omit changes to hidden settings when saving. The [record schema](QUERY_API_GO.md#record-schema-for-editors) contains a reader-specific subset and cannot serve as a manager save payload.

### Composite uniqueness in Go

On an invoice line, declare the following key with three owning references.

```json
{
  "settings": {
    "indexes": {
      "fields": [{"field": "code", "dedup": true}],
      "groups": [
        {"fields": ["invoice", "order", "orderLine"], "unique": true}
      ]
    }
  }
}
```

Another invoice can cover the same line. Omitting `invoice` would prohibit this across all invoices. The key does not check whether the line belongs to the order. Use the relation filter for that business rule.

Omit `id` when creating a group. The server assigns a positive integer unique within the object and persists it in the definition. After a successful manager save, refresh `GET /api/web/admin/metadata` and use the returned `id` for edits, including member changes and reordering. Preserve it as a JSON number from 1 through 9,007,199,254,740,991. Its value has no ordering or sequence semantics. A copy with different members gets a new ID by omitting the property.

Initial assignment uses the object and sorted member keys with collision checks. Repeating an unchanged group without an ID recovers its current ID. A duplicated ID returns `duplicate_index_group_id` at the repeated member. An ID unknown to the active object or reassigned to another existing combination returns `invalid_index_group_id`. Strings, null, fractions, zero and out-of-range numbers are invalid. The SQL index name depends on the table and columns. Reordering groups alone therefore leaves the physical keys intact.

A group requires `unique: true` and permits only false or omitted `dedup`. Configure an independent suggestion on a member with a separate `field` entry. Allow up to eight groups per object, each with two to eight distinct fields and at most sixteen physical columns. The limits bound write and preview costs when groups overlap. A repeated member returns `invalid_unique_member`. Repeating a set in another order returns `invalid_unique_set`.

The [projector](../../mp-backend/internal/core/schema/unique_sets.go) expands each group into one unique index. An incomplete key with any SQL null does not collide. An empty string is a value. Moving a business record to the trash releases its keys. [Restoring](RECORDS.md#trash-and-restoration) must reacquire them. Enabling uniqueness checks existing active rows. If the combination above already occurs twice, publication returns `unique_conflict` at `/settings/indexes/groups/0`. A single-field conflict addresses `/settings/indexes/fields/{i}`. JSON Pointers use positions in the submitted arrays. Resolve a group error against the submitted snapshot before mapping the ID to the current editor state. An unindexable value can return `index_value_too_large`. A failed publication preserves the accepted definition and records.

### Independent duplicate fields

Each `dedup: true` entry provides an independent reason to show a matching record, even when other fields disagree. To match by title, select the current title field key (`name` by default). Changing the title does not retarget an explicit index. Only complete unique keys can identify records for integration updates. See [finding duplicates](RECORDS.md#finding-duplicates) for comparisons, permissions and examples.

If `indexes` is absent, the first eight eligible email and phone fields in key order supply default suggestions. An explicit `indexes` object replaces the defaults. Supply at least one array. An omitted array means no entries of that kind, so a group-only definition also turns off contact suggestions. Send both arrays when editing the complete configuration. Sending `{"fields":[],"groups":[]}` removes all configurable indexes, including unique keys. To disable suggestions while retaining uniqueness, keep the keys and set `dedup` to false. Protected identity keys remain mandatory.

### Object types

The [metadata catalog](../../mp-backend/internal/core/metadata/object_type.go) resolves the type from the definition’s origin and the validated `settings.objectType`. Clean installations get one editable `Contact` directory. The initial publication seeds it only when there are no installation sources. Earlier installations retained the directory as a custom object. Without an explicit type, the legacy keys `Contact` and `Contacts` resolve to `contact` without rewriting the source. An explicit type takes precedence. Other installation objects default to `basic` regardless of the translated caption. Other factory objects resolve to the read-only `system` type. Reloading the same catalog preserves the revision.

The [object editor](../../mp-frontend/src/workspace/BuilderSettings.tsx) offers Basic, Contact and Catalog. A contact can represent a person or an organization. Selecting Contact adds no fields. Each integration owns the communication fields it provides. Switching between Basic and Contact keeps record identities, relations, layouts, tasks and scheduling intact.

[Standard links](../../mp-backend/internal/core/metadata/standard_links.go) use independent settings. `teamEnabled` creates a User collection without granting ownership or changing the assignee or group. `contactEnabled` and `contactsEnabled` create polymorphic fields sharing the allowed Contact objects in `contactTargets`. Either switch enables the target selector. The editor waits for a target before publishing a new link. Turning both switches off preserves the selection. Disabling a field hides it and retains its storage. Existing custom keys cannot become generated links. Published targets stay bound even while hidden. Archive or type changes that invalidate them fail publication.

The [record graph](../../mp-backend/internal/postgres/contact_links.go) normalizes the collection before computing changes. Setting a primary promotes or inserts its object and ID. Clearing or replacing it keeps the former member unless the submitted collection also removes it. A full replacement retains the current primary even if omitted. A separate unlink of the current primary fails. Enabling both fields reconciles active records under the publication lock with versioned writes as the editor. Permission failures or graph limits roll the transaction back.

Selecting Catalog creates the single-choice `category` field through the existing publication and choice catalog mechanisms. The protected `catalogCategoryField` binding identifies that field even when archived. A pre-existing unbound key causes a conflict. Leaving Catalog archives the field and keeps its values and option source. Returning restores the same field. Ordinary archive checks reject incompatible dependencies such as a saved filter using that category. A rejected publication retains the previous revision. The compiler validates the binding on package load too.

[Saved views](QUERY_API_GO.md#saved-views) distinguish system objects from ordinary CRM sources. The type does not grant any action or permission.

## Factory protection

Trusted policies use `protection/objects/<Object>.json` and `protection/field-types/<type>.json`. Only the factory layer supplies them. The object manager must check separately whether it may list an item, open its settings, show a particular setting and edit it. The field type declares which settings exist, including settings with no assigned value. Policies can further restrict a field of an individual object.

[Factory choice lists](../../mp-backend/internal/core/metadata/factory_catalogs.go) are derived after field protection has been applied. This keeps service-defined values such as task statuses under the same policy as the shipped field. The manager exposes each visible list with `readOnly`, `factoryObject` and `factoryField` so clients can localize its name from the original field. Lists for hidden fields are excluded and cannot be bound to new fields. The loader reserves these UUIDs. The field policy `catalogEditable` allows installation options independently of field editing. It defaults to false. The shipped [priority catalog](#object-priority) enables it and requires an active `normal` option. Tightening the policy suppresses a previously saved override during compilation. All factory lists retain their identity. Instance backups contain only authored sources. Reloading the same sources recreates the factory lists with the same revision.

Use of CRM data has separate capabilities. An object can be excluded from navigation while remaining a valid relation target, filter source or calculation source. A field and each of its attributes have independent visibility, filtering and calculation flags. The effective permission cannot exceed the restrictions on its owners. These trusted restrictions also apply to administrators and cannot be relaxed by an instance document. Actor-specific permissions on operations and individual records remain a separate check. Public clients can read the [scoped record schema](QUERY_API_GO.md#record-schema-for-editors). Configuration management remains administrative.

The factory flag [`objectUse.serviceOnly`](../../mp-backend/internal/core/metadata/manager.go) reserves an object for a dedicated workspace. It defaults to false. When set, the catalog forces `navigation` off and the manager withholds the `showNavigation` setting, including for administrators. The [record catalog](QUERY_API_GO.md) reports this flag to clients. Generic object pages, dashboard sources and generic workflow selectors exclude service objects. [Global search](QUERY_API_GO.md#global-search) excludes them except for tasks in the browser. [System tag lookup](QUERY_API_GO.md#system-tag-lookup) includes readable records from dedicated workspaces. The manager still applies its own visibility rules.

The shipped [object policies](../../mp-backend/resources/metadata/protection/objects) set this flag on `Task`, `TaskList`, `TaskFolder`, `TaskBoard`, `TaskType`, `PlanningResource`, `ResourceSection`, `ResourceWorkingHours`, `Booking` and `Occupancy`. A hidden menu entry alone would still allow a user to open a generic directory through a saved URL. The [workspace router](NAVIGATION.md#entry-and-route-ownership) uses the flag when resolving both direct and remembered destinations. [Trash recovery](RECORDS.md#trash-and-restoration) remains available under its own grants.

[Tasks and resource planning](GO_TASKS.md) need the authorized schema, reads and writes for these objects. Hiding them through `visible` would also disable their dedicated screens. The flag leaves record API permissions, existing factory relations and field paths intact. It forces `manualRelationTarget` off so instance authors cannot introduce a new path to a service object.

The [administrative editor](../../mp-backend/internal/core/metadata/manager_view.go) supplies `overrideSource` for extensible factory objects. Authors edit the instance layer and leave protected factory definitions intact. Task permits additional fields and relations, [global search fields](#global-search-fields), [Kanban column rules](GO_PRESENTATION.md#allowed-transitions), the [field availability setting](GO_TASKS.md#custom-task-fields) and the [card opening settings](RECORD_CARDS.md#panel-and-navigation). System field protections and target restrictions still apply.

The [User policy](../../mp-backend/resources/metadata/protection/objects/User.json) separately permits references to users and offers User as a target when an administrator defines a relation. The candidate list requires both `relatable` and `manualRelationTarget`. The same check applies when an installation definition introduces or rebinds a target. A factory-defined link may point to a target that is unavailable for new manual relationships. [Tasks](GO_TASKS.md) use factory objects and published relations. Check the target's policy before offering it in the metadata editor, even when an existing system field already points to it.

The [currency declaration](../../mp-backend/resources/metadata/definition/field-types/currency.json) defines the composition and available settings of a monetary field. Its [protection policy](../../mp-backend/resources/metadata/protection/field-types/currency.json) has three groups.

| Group | Scope | Example |
| --- | --- | --- |
| `composition` | Viewing and editing the type's attribute templates in a future type editor | All shipped type compositions are visible and read-only. There is no type editor endpoint. |
| `field` | Listing and opening each field of this type in the object manager, with separate rules per attribute role | `Payment.amount` opens. Its generated `amountValue` and `amountCurrency` can be listed, with their own settings closed. `use` governs visibility of the value, filtering and calculations independently of manager access. |
| `settings` | Visibility and editability of each setting on an instance of the type | `default` applies when no matching rule is declared. `properties` can protect `/settings/editability` and `/settings/options` individually. For an ordered string list a rule can protect a particular index. Relation target allowlists are unordered and are protected as a whole. |

The object and its fields can further limit the factory rules. A field uses stable role names such as `currency` to identify its attributes in policy. A missing attribute manager permission leaves the attribute closed. A role inherits the field's data-use permissions unless explicitly restricted. Policy changes participate in the revision fingerprint.

For a factory object, set `fields.<key>.visible` in its protection file to control listing in the manager. Listing also requires permission to show the field key. The [manager](../../mp-backend/internal/core/metadata/manager.go) applies this check to selectors and factory choice lists that would reveal the key. The [audit type policy](../../mp-backend/resources/metadata/protection/field-types/createdAt.json) permits `/key` even though other settings default to hidden. The four audit fields and `tags` are listed by default and always keep their settings closed.

To restrict record use separately, set `fields.<key>.use` in the same file. Declare `visible`, `filterable` and `calculable` together. An omitted `use` block inherits the object and type limits. For example, [User](../../mp-backend/resources/metadata/protection/objects/User.json) permits reading and filtering the [account type](IDENTITY.md#account-types) and excludes it from calculations. Password verifiers remain credential-only and unavailable to record projections.

For a listed field with closed settings, the [manager response](../../mp-backend/internal/core/metadata/manager_view.go) can include `calculationKind`. The catalog supplies it only when the field key itself resolves to a visible, independently displayable scalar that [calculation paths](../../mp-backend/internal/core/metadata/field_path.go) permit. This gives the picker the value kind without exposing protected settings or storage details. For example, a single `assignee` relation to User offers `assignee.name` and `assignee.login`. The picker skips closed fields without this hint. The hint grants no access to record values.

### Components of a displayed field

The optional `use.componentOnly` flag reserves a value for presentation inside a compound field. A type, field or attribute restriction survives any less restrictive policy below it. An omitted flag adds no restriction. The three data-use permissions and all row, field and attribute grants still apply independently. Setting `visible` to false would prevent a client from receiving the value even inside the compound field.

The [Task policy](../../mp-backend/resources/metadata/protection/objects/Task.json) groups `start`, `end`, `duration`, `allDay` and `deadline` as one schedule. The [catalog](../../mp-backend/internal/core/metadata/schedule.go) applies the same presentation restriction to fields explicitly bound to visible schedule settings on other objects. A matching field name alone has no effect. Publishing a changed binding updates the group without moving data. Internal [task synchronization](GO_TASKS.md) can still use bindings withheld from the browser.

Each component retains its scalar type, storage key, validation and calculation dependencies. This preserves existing expressions and permits different access rights on different dates. The [browser schema](QUERY_API_GO.md#record-schema-for-editors) describes the readable part of the group.

### Identity membership

The factory ships `Role` and `Group` with protected definitions. Both are available as targets for custom relations and omitted from navigation. The following many-to-many fields share one edge table per pair.

| Owning field | Inverse field |
| --- | --- |
| `Role.users` | `User.roles` |
| `Group.users` | `User.groups` |
| `Group.roles` | `Role.groups` |

A human administrator uses the [record API](RECORDS.md#go-record-api) to create roles and groups and edit their membership. For example, the administrator can add a human or API user through the `users` relation of a role or group. Membership edits leave credentials and the separate human administrator grant unchanged. Generic writes to `User` remain prohibited.

An upgrade adds both objects and all three empty edge tables to an installation with no prior `Role` or `Group` objects. Existing accounts start without memberships. An installation with a custom object using either name requires explicit data conversion before publication. Removing the instance definition alone cannot convert its records into security principals.

## Physical storage and publication

The [SQL model](../../mp-backend/internal/core/schema) maps objects to tables in `mpcrm_data`. Each record has a UUID and a row in `record_identity`. Ordinary single references have a foreign key to the target table. Multiple references use an edge table with non-null endpoints and a unique pair. Polymorphic references point to the identity table, where the target's object key is stored. A writer must also enforce the allowed object types and keep identities and concrete record rows consistent in the same transaction. An object-specific foreign key alone cannot enforce those checks for a polymorphic target. The [record repository](RECORDS.md#go-record-api) checks these invariants during the transaction that creates or changes a record graph.

Typed scalar attributes have native PostgreSQL columns. An ordinary value collection uses one JSONB column to keep item attributes together. The record writer enforces product requiredness at creation and when the field is submitted or cleared. Enabling it preserves existing empty values. Physical non-null constraints protect record identifiers, the identity's object key, audit fields, the User account-type discriminator and both endpoints of each edge. The physical projection since version 2 maintains partial unique indexes with `WHERE in_trash IS NULL`. The record writer changes this marker to true on deletion or archive in the same transaction as the lifecycle and audit fields. User and Role retain unconditional keys for authentication and policy identity. A linked record's display name is derived on read. Edge collections do not store a user-selected order.

A single foreign key has a supporting B-tree index for reverse lookups. A primary key, unconditional unique key or modeled index with that column first covers the lookup. A partial key needs a separate lookup index because reverse traversal and purge also inspect tombstones. Edge tables have a unique key on `(source_id, target_id)` and a reverse index on `(target_id, source_id)`. Both ends of a reciprocal relation share those indexes. Changes to field uniqueness transfer lookups between the unique and ordinary indexes as needed.

Version 3 projects [object indexes](#object-indexes) onto PostgreSQL. Plain lookups and exact comparisons use B-trees. A compatible leading key of an existing index can serve the same search. The active-row condition lets ordinary filters and duplicate checks use partial unique indexes. PostgreSQL decides whether an index is useful for a particular query. Very wide B-tree entries can exceed the server's tuple limit.

For short and long text suggestions, a hash index covers the same server-defined lowercase and trim expression used by the matcher. This handles equality on long names without storing a full B-tree key. PostgreSQL rechecks the expression on matches. A simultaneous unique key still uses the original stored value. A single logical entry can therefore require two physical indexes. Removing a declaration retains any index required by a relation or another key.

The [migrator](../../mp-backend/internal/migrations) takes a transaction-scoped advisory lock. It verifies the accepted definition, tables, columns, constraints and supporting indexes before applying a change. It can add an object or field without rewriting old values. Enabling a unique constraint checks the stored rows. Duplicates or an unindexable value reject the save. Ordinary saves require a conversion to remove or retype a stored field. See [archiving and restoring definitions](#archiving-and-restoring-definitions) for reversible changes and operator removal of an empty archive.

A versioned physical model in the acceptance record permits an upgrade when the effective metadata digest is unchanged. Upgrading to version 2 backfills the marker from the record lifecycle, replaces business uniqueness constraints and verifies the partial predicates. Publication rejects missing or inconsistent markers. Before this [upgrade](../../mp-backend/README.md#upgrading-record-keys), pause the application and stop independent writers. Upgrading the pre-index model relaxes old field-level non-null constraints and builds missing relation indexes in the publication transaction. The migrator verifies and renames the original Role and Group user-membership indexes in place. A missing or differently defined index in an already accepted versioned model stops publication.

Application startup, resume and `mpcrm migrate status` use [the same catalog check](../../mp-backend/internal/core/metadata/publication/service.go). They verify the accepted revision, the distribution fingerprint, role initialization and the [physical model](../../mp-backend/internal/postgres/catalog_verify.go). Changed distribution inputs or unfinished installation work require `mpcrm migrate`. Inspection leaves files, roles and tables unchanged.

### PostgreSQL catalog and upgrade

[ADR 0002](../adr/0002-postgres-metadata.md) covers the transaction boundary. The [schema](../../mp-backend/internal/postgres/catalog_schema.sql) in `mpcrm_metadata` and [row mapping](../../mp-backend/internal/postgres/catalog_rows.go) own these inputs.

| Input | Owner and consumers |
| --- | --- |
| Objects, field types, fields, attributes | The compiler binds technical keys to UUIDs. The schema planner and record runtime use the existing physical names. Editors, workflows, background jobs, exchange and both HTTP APIs resolve the same published model. |
| Relations, inverses, index members | Ordered rows bind fields and targets by UUID. The planner, query compiler and record graph use their order and flags for physical and logical transitions. |
| Choice catalogs and options | The catalog manager retains catalog and option identities. Fields reference catalogs, and the compiler retains ordering and localized captions. |
| Flags, labels, translations, conditions, formulas, pipelines and nested settings | The object and localization managers edit authored values. The compiler supplies programs and permitted projections. Layouts, saved views and automation retain their own stores and reference the published definitions. |
| Factory object and field-type protection | The distribution supplies these separately. The compiler applies the accepted rules to both projections and saves. The installation cannot supply protection. |
| Role templates, object, field, attribute, administration and file grants | The role editor and policy publisher bind identities, actions, resources, scopes and exceptions. Identity owns assignments and group membership. Record reads, writes, jobs and exchange use effective [permissions](ACL.md). |

The [layer reader](../../mp-backend/internal/postgres/catalog_layers.go) reconstructs compiler inputs from definitions and individual property rows. The layer, section, entity and path identify a value. Absence means inherit. Explicit false, empty collections, empty text and allowed nulls survive round trips. Variable structures such as conditions use JSONB. Removing an override exposes the current factory value. A new factory restriction suppresses an older override while preserving allowed edits. Existing UUIDs survive, and stable qualified keys give other entities deterministic identities. Labels never select storage. The reader verifies layer fingerprints and the typed graph receipt before activation.

[Property references](../../mp-backend/internal/postgres/catalog_references.sql) connect ordered ACL field lists, direct object references (title, additional search fields, calendar roles, priority, board fields, task scopes and pipeline bindings) and [compiled condition and calculation inputs](../../mp-backend/internal/postgres/catalog_inputs.go) to field and attribute UUIDs. An explicit ACL list has a property marker even when it grants no fields. An absent list leaves field selection unrestricted within the other grants. The reader rebuilds lists from their ordered references. The publisher verifies the previous binding receipt before upgrading older catalogs, then records the references in the same transaction as the replacement.

A singleton revision binds the public effective digest, internal generation UUID, layer fingerprints and compiled hash. The publisher checks the prior revision under the publication lock and commits the graph, schema and acceptance receipt together. Per-definition format and edit revisions are compatibility headers. Object ACL format 2 carries complete role blocks. Other formats start at 1. Revision 65,535 wraps to 1. Use the published digest for editor concurrency. The record model and [compiled cache](CACHE.md#compiled-catalog) are derived from committed state.

On first installation or upgrade [the publisher](../../mp-backend/internal/core/metadata/publication/database.go) loads the distribution. Only the initial transition from files reads the old journal, accepted source snapshot and installation overrides. Missing accepted inputs, invalid documents and conflicting pending edits stop the transition. Correct the reported source and retry migration. SQL rollback preserves the previous publication. The old snapshot is retired in the transaction. A cleanup manifest records only the original relative names and checksums.

Before [cleanup](../../mp-backend/internal/core/metadata/instance/cleanup.go), [installation](../../mp-backend/internal/app/installation.go) reopens the database catalog and verifies startup. Cleanup checks the complete manifest before removing any input and verifies each surviving file again during removal. A retry ignores already retired files, refuses changed or unsafe inputs and never removes a shared directory. A crash after commit resumes from PostgreSQL. The daemon no longer observes installation files for edits. Keep the database, private installation state and user storage together as described in [backup and recovery](../OPERATIONS.md#backup-and-recovery).

### Field expression programs

The accepted object definition is the source of truth. Save an Expression through the existing object definition workflow. For example, the following is the body of a LineItem object definition apart from its version headers.

```json
{
  "fields": {
    "qty": {"type":"integer"},
    "price": {"type":"decimal"},
    "total": {
      "type":"expression",
      "settings":{"expressionTemplate":{"source":"{qty} * {price}"}}
    },
    "caption": {
      "type":"expression",
      "settings":{"expressionTemplate":{"source":"Итого {{ ROUND({total}, 2) }}"}}
    }
  }
}
```

The [catalog compiler](../../mp-backend/internal/core/metadata/expression.go) runs after relation binding on publication and reload. It also reads an enabled field's `settings.formula.expression` string or its structured `source` member. Disabled formulas and templates without source produce no program. Author the [expression language](QUERY_FILTERS_GO.md#editor-expressions-and-text-templates) with technical paths inside braces. This compiler does not interpret legacy workbook tag dictionaries. A saved field has one root object. The `$source` context available to a [query with a source](QUERY_API_GO.md#filter-candidates-using-the-open-card) is unavailable in calculated field definitions.

Each dependency must be eligible for calculation, including intermediate links. A field excluded from filtering can still be a calculation input. Paths obey the [shared relationship limit](CALCULATIONS.md#relationship-depth) and collections require an aggregate. Dependencies on other computed fields use their inferred results. An ordinary field with a formula rule retains its declared column type. A cycle, unknown path or invalid call rejects the candidate with `invalid_expression` at the source property. The previous published revision remains active.

When the failing node is known, the issue's `params` includes `node`, `start` and `end`. These offsets select a zero-based, half-open UTF-16 range in the authored string. Pass each offset to Monaco's `getPositionAt`. An empty range can denote a missing trailing operand. A type mismatch adds `actual` and an array of `expected` kinds. Incompatible fixed currencies add `reason: "currency_mismatch"`. Keep a field-level fallback for errors outside the parsed tree.

The existing manager metadata view includes an optional read-only `program` on an open field when its formula source is visible. The following excerpt shows the computed part of the total field.

```json
{
  "key":"total",
  "program":{
    "version":1,
    "result":"decimal",
    "dependencies":["qty","price"],
    "root":{"op":"*","args":[{"op":"field","path":"qty"},{"op":"field","path":"price"}]}
  }
}
```

Use the original source property for editing. Save only authored definitions. Never copy the generated program into definitions or POST it back. The program is derived in memory, so it cannot drift independently of the definition or change its digest. Program version identifies the instruction format. The enclosing catalog revision identifies the definitions.

| Member or operation | Meaning |
| --- | --- |
| `result`, `dependencies` | Inferred scalar kind and unique direct paths in first-use order. The caption depends on total, which depends on qty and price. |
| `field` | Read `path` from the current row or draft. Missing inputs must not be treated as accessible nulls. |
| `number`, `text` | Read the string `value`, preserving decimal digits or literal whitespace. |
| `+`, `-`, `*`, `/` | Apply [decimal arithmetic](QUERY_FILTERS_GO.md#grammar-and-evaluation) to the two ordered `args`. |
| `eq`, `ne`, `gt`, `gte`, `lt`, `lte` | Compare two numeric arguments and return a boolean. |
| `call` | Apply the named function in `name` to `args` using [function semantics](QUERY_FILTERS_GO.md#function-behavior). |
| `template` | Concatenate the literal and computed parts in `args` order. |

The administrative manager controls configuration access. Ordinary record editors use the [authorized record schema](QUERY_API_GO.md#record-schema-for-editors) for their object and identity. They receive permitted programs with the field descriptions, without access to the manager snapshot or private definitions. See [computed fields in Go](CALCULATIONS.md#computed-fields-in-go) for record reads, invalidation and storage. The [result limits](CALCULATIONS.md#result-limits-and-recovery) apply during materialization. A rejected calculation returns an addressed metadata issue and leaves the previous revision active. Ordinary [query predicates](QUERY_FILTERS_GO.md) compile directly to SQL under the querying principal.

### Saving an object

The web manager uses the [administrative section permissions](ACL.md#file-and-administration-permissions) for viewing and explicitly saving definitions. `GET /api/web/admin/metadata` reads the active catalog, including the publication digest, available settings and their effective protection. It is read-only. `POST` to the same route accepts a trusted origin, the session cookie and its CSRF header. The JSON body contains the digest returned by GET in `revision` and an `objects` map of object keys to complete **instance** documents. The server reduces an override of a factory object to the settings that differ. Restoring factory values removes redundant overrides. An object defined solely by the installation keeps its own definition, including an explicit empty object. Generated fields need no entries in these documents. One save may include both ends of a relation. A malformed definition returns 400, insufficient permissions return 403 and a stale publication returns 409. No part of this interface is exposed on `/api/v1`.

The [transition checker](../../mp-backend/internal/core/schema/transition.go) permits changes to object appearance, translated captions, navigation and validated display and schedule bindings without converting stored field values. Field types, catalog identities, index constraints and pipeline transitions retain their own checks. An unknown setting or a change to the storage contract still requires explicit migration support.

Object `settings.color` uses a palette key independent of the theme shade. [Palette normalization](../../mp-backend/internal/core/fieldtypes/palette.go) maps exact legacy picker swatches, historical defaults and recognized RGB equivalents to keys on save and import. [Startup normalization](../../mp-backend/internal/core/metadata/publication/source_upgrade.go) uses the current editable sources and stages changes through the normal publication transaction. It preserves unrelated edits and combines changes affecting the same object. Custom RGB values outside the mapping survive unchanged. This conversion does not change nested option, pipeline or tag colors.

The [metadata handler](../../mp-backend/internal/api/web/admin_metadata.go) can compile a proposed batch with `POST /api/web/admin/metadata/preview`. Supply the active `revision` and `objects` from a normal publication request. Omit query parameters, background preparation and retype approvals. Only users with read and update access to the metadata manager can preview it. The response includes the base `revision`, proposed `candidate` digest and filtered manager views for the submitted objects. Preview checks definitions and references in memory. Publication checks SQL constraints, stored data, dependencies on saved layouts and any necessary retype confirmation. Publish against the original revision through the normal manager endpoint.

For a supported calculation rebuild or index addition, the manager can request [background preparation](GO_SCHEMA_PLANS.md) with `"background": true`. HTTP 202 returns a job to monitor. The current revision remains active during preparation.

The [job panel](../../mp-frontend/src/workspace/BuilderPlan.tsx) remembers the job UUID per account and object in tab session storage. Reopening the object resumes monitoring when that storage is available. The panel checks a running or queued job every two seconds in the active tab. A failed status read requires an explicit retry. Cancellation requires confirmation. Success refreshes the catalog and record schemas and lets the user open the published object without resubmitting the change.

A rejected definition returns `invalid_metadata_change`. When the server can locate the problem in a submitted object, the response includes an `issues` array with the object key, an optional field key, a JSON Pointer within the object document when available, a stable reason code and any safe localization parameters. For example, `invalid_type` can include the expected value kind, `value_out_of_range` can include the declared bounds, and an existing duplicate blocking a unique constraint produces `unique_conflict` at the corresponding `/settings/indexes/fields/{i}` or `/settings/indexes/groups/{i}` entry. The response omits internal diagnostics and existing record values. A publication failure groups all reported issues for submitted objects in one `diagnostic` event. Its `eventId` matches the `X-CRM-Event-ID` response header and validation log. The editor localizes each reason beside its source address. The session history retains public reason codes and the correlation ID without paths, object names or submitted values. If the server cannot identify a submitted object, only a general reason is returned.

Under the publication lock, the migrator checks the accepted definition before planning physical changes. This preserves the source address when both checks would reject an edit. A change that needs conversion returns `migration_required` at the affected property, such as `/fields/amount/type`. Removing a field identifies its former path. The compiler reports `unknown_relation_target` or `invalid_relation_target` at the submitted target index before sorting the allowlist. It reports `duplicate_relation_target` and `invalid_target_count` on the list, and `invalid_inverse` on the reverse field's `inverseOf` property. A relation error may involve several declarations, so its address helps the author locate it without directing automatic source recovery to rewrite one endpoint.

Factory protection applies to submitted objects and older installation overrides. A protected value keeps its factory definition. Saving a structurally valid mixed document removes the protected override and preserves permitted settings. A fully redundant override is removed. Invalid values in editable settings still reject publication.

The acceptance record retains the current structural model and fingerprint for compatibility and drift checks, including a fingerprint of effective ACLs. Before exposing a newly active catalog, the daemon prepares the shared record model and its projection rules. The first request for a table uses these prepared bindings.

See [PostgreSQL catalog and upgrade](#postgresql-catalog-and-upgrade) for recovery before and after acceptance.

The first publication creates the factory System identity with a stable UUID, self-referencing audit links and no password or login. Replays verify that identity and refuse to recreate a missing actor. The first human administrator can register while System already exists. The [web IAM contract](../ARCHITECTURE.md#browser-and-integration-api-contracts) covers sign-in, session ownership and the separate administrator grant. Generic writes cannot modify User. Integration keys are issued through the authenticated administration API.

An installation marker outside PostgreSQL prevents silently initializing an empty namespace after the loss of accepted CRM tables. Preserve it together with the database. Relation OIDs and column positions identify accepted physical storage. Restoring a logical dump with new OIDs needs a deliberate verification and re-baselining procedure, which this version does not provide. Structural checks cannot restore rows, detect every direct SQL edit or distinguish a first installation after the loss of both the database and its external installation state.

#### Browser object builder

The [object manager](../../mp-frontend/src/workspace/Builder.tsx) lists [active and archived objects](#archiving-and-restoring-definitions) separately at `/crm/settings`. The old `/crm/settings/metadata` link opens this directory with the same access check. The browser uses the publication revision internally. Source recovery, offline migration and permanent retirement remain operator commands.

For administrators, `GET /api/web/admin/metadata` includes `grantActions` on listed fields available for record access. The [record service](../../mp-backend/internal/core/records/write.go) derives the applicable [role matrix](ACL.md#role-templates-creation-and-migration) operations from the field’s read and write policies and active ownership relations. The separate `open` flag controls inspection of field settings. Delegated manager views omit `grantActions`.

The [directory tab strip](../../mp-frontend/src/workspace/BuilderCatalog.tsx) hosts [local search](CLIENT_RUNTIME.md#search-favorites-and-notifications) and the permitted commands. Search by technical key, base caption or English or Russian translation. Active objects and archived objects keep independent queries. Select **Archived** and confirm **Restore object** on an eligible row. `instance` on a manager object identifies an installation-defined object, including one in the archive. A factory override remains a factory object. The manager still enforces the separate listing, opening, addition and property permissions.

[Object settings](../../mp-frontend/src/workspace/BuilderSettings.tsx) open first. Fields, Relations, Indexes, [Pipelines](GO_PIPELINES.md) and Permissions follow when available. Localization stays in its own directory. Fields and Relations share one draft but filter the type selector and the rows independently. On either tab, turn on **Show archived fields** to search the archive of that object and restore an eligible field. The editor remembers the tab and archive selection for each object. Search terms stay in memory separately for each list and archive. Restoration preserves the authored settings and uses normal [publication checks](#object-autosave). Compound contact channels remain readable on existing definitions and are excluded from the creation menu.

For multiple relations the Relations tab exposes [related table sections](LAYOUTS.md#related-tables) to administrators with layout access. The card layout owns each placement.

New objects start with [Calendar](#calendar-switch) off. [Automatic views](RECORD_VIEWS.md#connected-workspace) derive a board per pipeline from the published schema. Additional boards are configured per view. The object editor preserves existing board defaults without synchronizing them to pipeline edits.

#### Calendar switch

The builder sets `calendarEnabled`. Enabling Tasks also enables Calendar and locks the switch. Disabling Tasks leaves Calendar enabled. The [catalog](../../mp-backend/internal/core/metadata/calendar.go) expands the switch during preview and publication. It rejects manual changes to bindings and reserves the following keys and their attributes in the same way as [ownership fields](#record-ownership-switches).

| Role | Default key | Type | Stored binding |
| --- | --- | --- | --- |
| Start | `scheduleStart` | datetime | `scheduleStartField` |
| End | `scheduleEnd` | datetime | `scheduleEndField` |
| All day | `scheduleAllDay` | boolean | `scheduleAllDayField` |
| Duration in seconds | `scheduleDuration` | duration | `scheduleDurationField` |
| Deadline | `scheduleDeadline` | datetime | `taskDeadlineField` |

On activation, accepted bindings take precedence over default keys. A legacy date-only interval uses a date for the end and already covers whole days. It needs no duration or all-day flag. An unrelated edit preserves partial [task synchronization](GO_TASKS.md) on an older object. The built-in Task retains its fixed schedule. A key collision with an unrelated field stops publication and leaves that field untouched.

Startup preserves older bindings. For a legacy object with Tasks already active, save with Tasks off, then enable Tasks and save again. A single save with the original settings does not trigger reconciliation. Explicit first activation of Calendar also fills missing bindings. On task activation or binding changes, [publication](../../mp-backend/internal/postgres/task_schedule_upgrade.go) checks every existing ownership pair with the editor’s record permissions. A populated value fills an empty counterpart. Incompatible values, inaccessible pairs (including records in Trash) or failed record validation roll back both the changes and publication. Restore affected records, resolve differing values while synchronization is off, then retry. Records without a root keep the [ordinary creation rules](GO_TASKS.md#synchronizing-a-crm-record-and-its-root-task).

On disable, [PostgreSQL](../../mp-backend/internal/postgres/catalog_fields.go) checks each column including rows in the trash. An empty component enters the field archive after a second check under the publication lock. A populated component becomes hidden. The catalog keeps the bindings and suppresses the schedule in the record schema. Re-enabling restores the same fields and values, even when an autosave predates the refresh that supplied their definitions.

### Object priority

The [object editor](../../mp-frontend/src/workspace/BuilderSettings.tsx) enables priority by binding `priorityField` to an ordinary single-choice field and setting `priorityEnabled`. The field uses the same catalog as `Task.priority`. When needed the editor stages a new enum with default `normal` in the same publication. A conflicting key gets a numeric suffix. An unrelated column retains its values and meaning. The [binding check](../../mp-backend/internal/core/metadata/object_views.go) excludes pipeline fields, selectors and unavailable fields. Turning the switch off keeps the field, its binding and all record values so it can be enabled again.

The [factory catalog](../../mp-backend/internal/core/metadata/factory_catalogs.go) owns the stable identity. The manager lets administrators maintain its options, translations, colors and icons through the same revision checks as other catalogs. The initial choices are Normal (neutral), Medium (amber) and High (red), each with a flag. Normal must stay active. An installation override is included in configuration export. Import uses the usual catalog conflict rules. A [record card](RECORD_CARDS.md) displays Normal for a blank value without writing on read.


`/crm/settings/new` starts a new installation object from its key and label. It offers field types supported by the record editor and open in the manager, including attachments and images. Where the maximum collection size is editable, an attachment field offers **One file** or **Multiple files**. The first sets `maxItems` to 1 and requires a minimum of at most 1. Switching back before saving restores the previous limit. Both modes use the same [ordered attachment array](GO_ATTACHMENTS.md). An image can serve as the avatar, the cover or a regular field. Checking a boolean field can make another new field required. The builder leaves generated fields to the compiler.

The [builder](../../mp-frontend/src/workspace/builder-model.ts) submits only authored fields. Generated audit fields and tags appear when the server compiles the definition.

Select a field type from the available choices. The [default editor](../../mp-frontend/src/workspace/BuilderParameters.tsx) and [field preview](../../mp-frontend/src/workspace/BuilderFieldPreview.tsx) use administrative record fields with the component and attribute roles from the manager. The default editor reads the authored value and writes changes only to the definition draft. A Currency field keeps its exact amount and currency together. Its [currency selectors](PREFERENCES.md#currency-choices) distinguish a suggested unit from a fixed currency. Both settings require a three-letter uppercase code. Phone fields can set a [default region](PREFERENCES.md#phone-regions) independently of their default number. A collection keeps its individual items. Calendar fields show the local format and convert to the stored representation on edit. A required field can still have no default.

The preview takes its initial value from the draft default. Trial input stays local and is discarded on closing the preview. Relations, files and generated fields are read-only here. Boolean defaults distinguish no default from false. For an enumeration, the default picker uses the current inline options or the chosen shared catalog. Switching the option source clears the previous default.

On a new object an enum can define a simple [pipeline](GO_PIPELINES.md). Assign the stage roles to active option keys. The [field editor](../../mp-frontend/src/workspace/BuilderFields.tsx) seeds an empty enum from the same template as the pipeline editor. The suggested route goes from the start through the ordinary stages in display order to success. When a failure stage is assigned, the route also allows cancelling from every active stage. Administrators can select distinct destinations for each active stage, including branches and returns. The builder checks reachability before saving. Enabling reopening adds a transition from each terminal stage to the start.

The browser requires `metadata.read` to open Objects. [Separate projections](../../mp-backend/internal/core/metadata/settings_projection.go) protect Catalogs and Translations. A delegate can use `GET /api/web/admin/metadata/catalogs` with `catalogs.read` or `GET /api/web/admin/metadata/localization` with `localization.read` even when Objects is closed. The object manager omits unauthorized catalogs and translations. The editor submits `revision`, changed `objects` with complete per-language caption maps, `locale` and its `messages` overrides to `PUT /api/web/admin/metadata/localization`. The publication transaction commits the locale and changed objects together. Older clients can send `PUT /api/web/admin/metadata/localization` with `revision`, `object` and the complete `translations` map for an editable installation object. The server merges this into the source privately and rejects a stale revision. The publication transaction checks each changed subsection against the prior policy, including changes by omission in complete replacement documents. Enabling Calendar or Tasks generates the standard captions for new schedule fields under the object permission. A change to an existing caption or any other translation still requires `localization.update`.

[Read-only views](../../mp-frontend/src/workspace/BuilderOverview.tsx) show the returned values for objects, fields, relations, indexes, shared options, pipeline stages and transitions, and localized captions. A delegated user with both `metadata.read` and `metadata.update` can also create and save a new object. The server marks the protected-field setting as non-editable for delegates. Only administrators can open the Access tabs or transfer the configuration.

The manager view supplies available properties, targets, permissions and the base revision. It can omit settings. Before editing an installation object the builder requests its complete authored definition through a [configuration export](RECORD_EXCHANGE.md#portable-configuration) with no records. Factory objects use only the authorized sparse `overrideSource` from the manager. Without the appropriate source the definition stays read-only. The definition editor uses property permissions to offer supported controls. It preserves unrelated settings when replacing the document.

The [editor inventory](../../mp-backend/resources/testdata/editor-inventory.json) links each property to its editor, submitter and consumer. The [server test](../../mp-backend/resources/editors_test.go) checks editable property coverage against a manager containing factory and installation objects. [Client checks](../../mp-frontend/src/workspace/Builder.test.tsx) load the participating components and exercise the switches through one publication. Add coverage for a new control and its consumer when adding an editable setting.

A field override can include a single setting without repeating its type. The editor presents the effective value and transmits only the override. **Reset to factory value** removes a permitted property from the override. The next read resolves the factory value. A policy granting only one child of `api`, `query` or `presentation` exposes only that switch. A false `showInFeed` omits the field from history reads without deleting the stored value. Legacy [Kanban defaults](RECORD_VIEWS.md#kanban) remain in configuration transfers and are preserved on unrelated edits.

The editor inspects numeric tokens on import. Decimal bounds and decimal defaults that would change in the browser's numeric representation are converted to accepted exact decimal strings. The editor refuses a replacement when another value would change during encoding. Browsers without source tokens can edit definitions containing only small integer numbers and text values. The [transfer page](RECORD_EXCHANGE.md#portable-configuration) retains numeric tokens even for opaque metadata.

* Set singular and plural labels, object description, title field, Tabler icon, theme or palette color and menu visibility. Existing RGB values remain valid. The [builder](../../mp-frontend/src/workspace/BuilderSettings.tsx) takes the initial title key and localized caption together with the object. On subsequent edits it offers the eligible fields supplied by the server, excluding fields being retired. `showNavigation: false` can remove a published item from navigation. Setting it to true cannot override the publication or the actor's permissions. The [object catalog](QUERY_API_GO.md#object-catalog-and-row-actions) carries `label`, `pluralLabel`, `icon` and `color` when visible. Store the lowercase hyphenated icon name, independent of the component used to render it. Archive or restore an object or field through the same save operation as other edits. The separate field deletion action asks for confirmation and sets `deleted` in the draft. Publication removes the field from use and keeps its physical storage.
* Search and open a field to edit permitted settings such as the label, description, requiredness, editability and length limits. Published field keys and types are fixed in the browser. A new choice field can start a list or use an existing [catalog](FIELD_VALUES_GO.md#contacts-and-shared-choices). A published binding keeps its catalog ID. The field dialog edits options in place where permitted. Applying stages shared changes by catalog ID so other fields in the draft see the same choices. The save request includes `catalogOptions` only for referenced lists. Combined changes use synchronous publication because background schema plans cannot include catalog edits.
* The type declaration determines which defaults, limits and display options the editor offers. The **Private field** switch controls the field’s [additional ACL requirement](ACL.md#protected-field-values) where the setting is editable. [Factory protection](#factory-protection) belongs to the installation. The field dialog shows the permitted API, query and presentation switches for the field type. Each switch updates its own member and preserves other properties. On a published field the [rule editor](../../mp-frontend/src/workspace/BuilderRules.tsx) uses the authorized record schema and the same filter editor as pipeline conditions. It edits visibility, requiredness, editability, validation, related candidate filters and ordered option rules. The [server rule compiler](FIELD_VALUES_GO.md#dynamic-rules) checks their types and referenced fields at publication.
* Define [computed fields](CALCULATIONS.md) through expressions, lookup paths, aggregation and capture settings. The [expression editor](../../mp-frontend/src/workspace/BuilderCalculation.tsx) keeps Fx active. It inserts SQL-capable functions, attribute paths and the configured number tag at the cursor. The draft keeps the original `settings.expressionTemplate.source` with technical keys, even when the menu displays captions. The manager can expose a saved field's compiled result type. For an ordinary input the enabled `formula` setting writes into its existing typed column. The editor keeps the source encoding of an imported formula when changing its text. See [computed fields](CALCULATIONS.md#computed-fields-in-go) for eligible types and write rules.
* The expression menu and the [path picker](../../mp-frontend/src/workspace/builder-calculation.ts) follow up to two fixed relations and allow one collection, including a new link in the same object draft. Choose a relation and a field by their localized captions. The picker uses the visible type composition of open fields and the [calculation kind](#factory-protection) of closed fields. Lookup (**Лукап**) reads a scalar. Rollup (**Роллап**) can count whole records through the **Record count** operation with no field selected, or aggregate a field using the operations available for its kind. A [member filter](CALCULATIONS.md#filtering-a-rollup) applies before aggregation. Every path still goes through the server's permission, cardinality and type checks.
* Create and edit [fixed or polymorphic links](#relation-authoring-in-react) from the declared targets.
* Configure [indexes](#object-indexes), duplicate detection and composite uniqueness using the manager's eligible field lists. Configuration exports omit local group IDs. The editor matches an existing group by member set to recover its ID from the manager before changing its members.
* Edit a [pipeline](GO_PIPELINES.md) and its stage field in the same object draft. A stage or selector with a single editable catalog consumer can append choices in that draft by supplying the existing reference and the complete extended list. The publisher verifies the unchanged prefix and stores the additions in the catalog. Shared and factory lists offer only existing options in the pipeline editor.

#### Object autosave

**Save** publishes a new object. On creation the [editor](../../mp-frontend/src/workspace/Builder.tsx) replaces the new-object URL with the object's settings URL. Applying a field or relation dialog updates the object draft. A relation edit can include the other affected objects in the same request. Open dialogs retain control of unconfirmed input.

For an existing object [autosave](../../mp-frontend/src/workspace/useAutosave.ts) starts when the first valid change is ready. The editor keeps an immutable snapshot for each attempt and a separate live draft. Only one publication runs at a time. Changes during a request update the draft immediately. Its latest values are submitted together against the acknowledged revision. Publishing and refreshing the catalog leave the editor mounted. A replacement manager view and its full source become the baseline together, only for the acknowledged revision and with no newer edits or active dialog.

On HTTP 409 the [conflict view](../../mp-frontend/src/workspace/BuilderConflict.tsx) reads the current authorized manager view, definitions and affected option lists. The [three-way merge](../../mp-frontend/src/workspace/merge-settings.ts) compares each property with the common baseline. It treats ordered lists as whole values and distinguishes removal from setting a value to false or null. Independent changes merge automatically. The [shared review](../../mp-frontend/src/workspace/resolve-settings.ts) offers **Keep current** and **Replace with mine** for each competing value. Cancelling any decision preserves the complete draft. Catalogs, tags and translations also rebase their edits on the latest authorized snapshot. Ordered options stay together, while a concurrent change to the list name or another language can merge independently. Edits made while the retry is in flight also undergo this comparison against the accepted result before the next write. If the next write also conflicts, the comparison starts from the last draft the editor displayed, preserving the distinction between values the user saw and values merged from a newer server document. The server checks the new revision again. A failed read leaves the draft available. A failed write keeps the form open for correction or retry. Only the latest confirmed draft produces [save feedback](CLIENT_RUNTIME.md#record-views-and-feedback).

Saving a formula, calculation or storage setting keeps the editor locked until the server completes any rebuild and the client refreshes the catalog. New indexes can opt into [background preparation](GO_SCHEMA_PLANS.md) for the current editing session. A calculation change in the same draft always uses foreground publication. The server checks the proposed transition, and an unsuccessful job submission leaves the draft available for foreground publication. A supported result type change asks for separate confirmation after the first publication reports `migration_required`. Approval resends only the rejected proposal for that object, field and exact type pair at the same revision. Newer edits remain queued for a separate submission. Cancelling retains the proposal and offers retry or reload. Retry requests a fresh confirmation.

The [Access tabs for published objects and fields](ACL.md#managing-a-policy) save independently of object autosave. The manager describes compatible endpoints through `scopeTarget`. Only the [object switches](#record-ownership-switches) control ownership.

The following administrative routes share the same catalog and authorization rules.

* `/crm/settings/catalogs` lists [shared choices](FIELD_VALUES_GO.md#contacts-and-shared-choices) and [system tags](FIELD_VALUES_GO.md#system-tags). Search by list name, key, UUID, option key, translated caption or a visible field that uses the list. The use count includes only visible references. Opening a list and returning to the directory both stay in this section.
  The [editor](../../mp-frontend/src/workspace/BuilderOptions.tsx) creates a standalone list with a key and a name. Its UUID disambiguates equal names. Saving publishes additions, translations, appearance changes, reordering and deletions for all consumers. Recreating a removed key restores its display on records that still hold the key.
* `/crm/settings/localization` edits [installation captions](LOCALIZATION.md#installation-captions) by object. One search covers every section.
* [Data transfer](RECORD_EXCHANGE.md#portable-configuration) opens Import at `/crm/settings/transfer` and Export at `/crm/settings/export`.

#### Record ownership switches

Human administrators can set `assigneeEnabled` and `groupEnabled` independently on instance objects. The [catalog](../../mp-backend/internal/core/metadata/ownership.go) expands these settings during preview and publication. It creates a single `assignee` relation to User and a `group` collection to Group as needed. Existing bindings keep their field keys, labels and values. The loader still understands earlier policies with an implicit group binding to a sole compatible relation. New ACL edits cannot select a different relation.

The manager reserves `assignee`, `assigneeId`, `assigneeName`, `group`, `groupId`, `groupName`, `groupIds` and `groupNames`. Manual creation and conflicts with unrelated installed fields return `reserved_name` at the offending key. The editor displays “Недопустимый ключ поля” in Russian. Publication never renames or overwrites an occupied key.

On disable, PostgreSQL checks the published relation storage, including records in the trash. A populated field becomes hidden. An empty field leaves the record through field archiving, subject to the usual dependency checks. Publication rechecks empty fields under its lock. A concurrent assignment rejects a stale archive so a retry can hide the populated field. A paired or cascading relation must remain intact and becomes hidden. Re-enabling restores the same field. Ownership changes leave [role grants](ACL.md) and their field and attribute exceptions intact.

#### Relation authoring in React

The [dialog](../../mp-frontend/src/workspace/BuilderRelationDialog.tsx) presents the relation from the object whose settings are open. Either end of a [paired relation](#default-titles-and-paired-relations) can open the same editor. The field key identifies the endpoint. For a new field the [draft model](../../mp-frontend/src/workspace/builder-relations.ts) lowercases the first word of the opposite object's key, appends `s` for a collection and resolves ordinary collisions with numbers starting at 2. A reserved key requires a new name. It uses the corresponding singular or plural caption in the active locale. A polymorphic field takes suggestions from the first selected target. The opposite column lists the selected parents and their published collection keys. Published targets can be extended but cannot be removed here.

A fixed relation can create the other field when both objects permit the binding, or use a compatible unpaired owner on the target. A single or collection field can also stand alone. The singular side owns a one-to-many link. For a new pair with equal cardinalities the current object owns the link. A new one-to-one pair adds a unique index on that owner, preserving other indexes and [default contact suggestions](#independent-duplicate-fields). A published binding keeps its keys, types and owner. Each column identifies its own field by key and localized name. On a self relation, the heading includes both to distinguish the two fields. The [Fields tab](../../mp-frontend/src/workspace/BuilderPublished.tsx) uses the same name and opens the field’s [rules and candidate filters](FIELD_RULES.md) with the targets of that endpoint.

Each cascade switch applies to the record in its own column. Hover over or focus the [help icon](../../mp-frontend/src/ui/FieldActions.tsx) beside **Cascade delete** to see when deleting the last linked record moves this record to the trash. **Allow creation** in the same column controls creating that record from the opposite field. For example, the switch under Item writes `Order.fields.items.settings.allowCreateRelation`. The switch under Order writes `Item.fields.order.settings.allowCreateRelation`. This also lets a one-sided field control creation of its target. An omitted creation flag enables creation. An omitted cascade flag on an existing relation leaves the cascade off. Publication keeps both settings on their original fields, so upgrading or opening the pair from the other side needs no data rewrite. [Layout menus](LAYOUTS.md#related-tables) edit the same creation flag.

For a polymorphic relation the dialog shows one switch per direction. The Item switch edits `allowCreateRelation` on its parents’ collections. An explicit change on any editable collection also updates the other editable collections for that owner field. On first upgrade a legacy prohibition also applies to missing collections. A single switch on `Item.owner` controls creation of Order and Project. The browser receives eligible [creation targets](QUERY_API_GO.md#record-schema-for-editors) separately from existing-record candidates.

Only a new `parent` draft prefills cascade deletion on the child. The inverse and both ends of a new `parent_many` start unchecked. The publisher never infers a cascade from the field type.

Applying the dialog stages both sides in the object editor. Cancel discards the dialog changes. At publication the builder merges all pending endpoints for each object into its complete authorized source, including both ends of a self relation in the same document. The single revision-checked publication avoids a partially installed pair. A failed read of a required source blocks applying that edit and offers a retry. [Card table placements](../../mp-frontend/src/workspace/BuilderRelationTables.tsx) use separate versioned layout writes after publication. If a later layout write fails, the accepted metadata and earlier layouts remain in place. A retry checks the requested placement before writing again.

#### Archiving and restoring definitions

An archive conflict caused by a workflow (including its filters) exposes the workflow label, key and node only with automation read permission. The field and the dependency kind remain available to the editor.

The [object directory](../../mp-frontend/src/workspace/BuilderCatalog.tsx) offers Archive and Restore as row actions for eligible installation objects. Confirming the action submits the complete current source with the changed archive flag.

Save the complete installation document through the manager or `mpcrm metadata save` with `settings.archived` set to `true` on the object or field. For example, an installation object with one archived field can have the document `{"fields":{"detail":{"type":"short_text","settings":{"archived":true}}}}`. To restore it, submit the same document with that flag cleared at the current publication revision. The usual authorization, factory protection, validation and concurrency checks apply. Use synchronous publication for these operations.

The manager retains archived definitions and names. Tables, columns and stored values remain in place. The archived object leaves the record catalog. An archived field leaves the object's record input and output, queries, required-field checks and active calculation inputs. Restoring it makes its retained values available according to current permissions. Archiving metadata leaves individual record lifecycles unchanged.

Keep `User`, `Role` and `Group` active. Objects must be free of authored incoming and outgoing relations when archived. A paired or cascading relation cannot be archived on one side. Resolve dependencies such as titles, indexes, active formulas, rules, selectors and ownership fields before archiving a field. Under the publication lock the server checks personal and shared views, including sort keys and filter paths. A rejection identifies the affected field and the location of the reference. Personal views are identified by ID to protect private names. The same transaction removes column placements, including hidden columns, and advances the version of each affected view. It also removes obsolete card and related-table placements. Filters, sorts and totals there remain dependencies. Formula and field-rule errors identify the edited field and the rule or calculation to fix. The [workflow check](../../mp-backend/internal/postgres/catalog_workflows.go) covers drafts, active versions and versions used by unfinished runs. It reports the workflow and node for a command or query. A literal with the same spelling as a field does not create a dependency.

##### Deleting an installation object

A human administrator with metadata update access can choose **Delete object** for an active or archived installation object. The manager loads the complete definition through configuration export and requests explicit confirmation. Before writing, it checks the candidate with `settings.deleted` set to `true` and the archive flag removed. If a protection policy ignores the deletion flag or the revision has changed, it stops without publishing. The server applies the same relation, layout and saved-view checks as for archiving. [Publication](../../mp-backend/internal/postgres/catalog.go) rechecks administrator status under the publication lock. Factory objects and background schema plans do not support this operation.

Logical deletion is irreversible. The [manager](../../mp-backend/internal/core/metadata/manager_view.go) retains only the reserved key and read-only deletion status in its projection. The object disappears from both directory tabs, record access, relation targets and configuration export. Its source, table and stored values remain in place. The [transition check](../../mp-backend/internal/core/schema/transition.go) rejects attempts to clear the flag. Reusing the technical key returns `reserved_name`. A new object can have the same display name with a different key. Use Archive when restoration or subsequent operator removal may be needed.

##### Permanent removal by the operator

A trusted operator can retire one empty archive over the private control socket. Review the active catalog with `mpcrm metadata view` and use the exact digest from `mpcrm metadata status`. The field argument selects one column. Omitting it selects the entire object.

```text
mpcrm metadata purge <digest> <object> <field> --confirm
mpcrm metadata purge <digest> <object> --confirm
```

The operator must explicitly confirm each request. The browser and integration APIs expose no such command. Only an archived installation object with no rows, or an independently archived simple scalar column of an installation object with only SQL nulls, can qualify. Trashed records count. Generated, credential, relation, collection, compound and protected identity fields are excluded from column removal. Historical data, active references, saved views, relevant queued work or pending schema preparation can also prevent removal.

The publisher derives the exact source deletion from the accepted archive. Under the publication lock the migrator verifies the current storage, checks emptiness under an exclusive table lock and performs a restricted drop. The standard transition and storage plan still check the remaining catalog. A failure rolls back the DDL. The accepted physical model permanently reserves retired names, including against a future virtual field with the same key. **A purged definition cannot be restored through the manager.**

#### Confirming a change of stored result type

A virtual calculation has no result column. Its inferred kind can change whenever the candidate and all its consumers still compile. For a [stored calculation](CALCULATIONS.md#computed-fields-in-go), publication checks the inferred kind against the accepted column under the migration lock. This includes changes caused by another field. The initial save of a type change returns HTTP 400 without applying any part of the batch. For an affected field in the submitted objects the response looks like this.

```json
{
  "error": "invalid_metadata_change",
  "issues": [{
    "object": "Payment",
    "field": "total",
    "path": "/fields/total/settings",
    "code": "migration_required",
    "params": {"from": "decimal", "to": "text", "irreversible": true}
  }]
}
```

The manager must show the object, field and both result types. Warn that the migration is irreversible through the application, the previous values will be archived outside the record API and the new value will be calculated from current data. A copied Lookup will begin a new capture. Cancel leaves the accepted definition and records intact. Only after explicit user confirmation may the manager repeat `POST /api/web/admin/metadata` at the same revision. Include this optional member alongside `revision` and `objects`.

```json
{
  "retypes": [
    {"object": "Payment", "field": "total", "from": "decimal", "to": "text", "irreversible": true}
  ]
}
```

List every affected field exactly once and include each affected object in the batch. A malformed confirmation returns `invalid_metadata_request` (400). Missing, mismatched and unused approvals cannot authorize a migration. A stale revision returns `metadata_revision_conflict` (409). Reload the definitions and review the new change before requesting another confirmation. The approval is never saved in a definition. The migration command cannot grant one. Other `migration_required` errors without the type pair and irreversible flag have no such confirmation path. For example, removing materialization, changing a stored Lookup mode or switching a captured path without changing its type requires a separate data conversion.

[Schema preparation](../../mp-backend/internal/core/schema/retype.go) preserves previous results by renaming the original PostgreSQL column, together with the capture state column when applicable. [The transaction](../../mp-backend/internal/migrations/apply.go) then adds a nullable column under the original name, rebuilds stored results and accepts the revision. A failed rebuild rolls back the DDL as well. Private archive columns remain in the physical model across restarts and later migrations. They have no editable field or record API key. After success, reload metadata and invalidate cached values for the previous revision even when field keys are unchanged.

## Editor layouts

See [loading an editor](LAYOUTS.md#loading-an-editor) for field selection, fallback and cache behavior. A shared layout stores an opaque renderer document with an explicit list of all local field keys it needs. It contains presentation data only. Keep record values, private rules, secrets and per-user settings out of it. The renderer owns the internal format and must declare its inputs. The server never infers references by searching JSON strings.

| Browser request under `/api/web/records/{object}` | Contract |
| --- | --- |
| `PUT /layouts/{key}` | Administrator publishes `{"version":0,"revision":"<catalog digest>","fields":["name","amount"],"content":{"sections":[]}}`. Use zero for creation and the last returned version for replacement. Content must be non-null JSON. The whole request body is limited to 1 MiB. Declare up to 1,000 different local field keys. The response returns the accepted layout and version. |
| `GET /layouts/{key}` | Returns `{layout,schema}` in a single transaction. The schema contains the requested fields and the readable inputs required by their local rules and published calculations. |
| `DELETE /layouts/{key}?version=…` | Administrator removes that exact version. Returns 204. A stale write or delete returns 409. |
| `GET /schema?fields=name,amount` | Requests an [editor projection](FIELD_VALUES_GO.md#browser-editor) independently of a layout. Omit `fields` for the full authorized schema. |

A shared layout whose declared fields cannot all be described for the caller is unavailable (404). The client can request the authorized schema to build a fallback. The catalog publisher removes retired placements from layout rows, their settings, dependency manifests and related tables. It preserves unrelated groups, updates the layout version and rejects unresolved filters, sorts and totals. An unreadable layout with a declared dependency blocks the change.

The standalone schema GET also accepts [related display paths](QUERY_API_GO.md#related-display-fields). The ETag includes the requested local fields and paths. Shared layout declarations remain local.

Keep the exact `ETag` from either GET and send it as `If-None-Match` for that same request. The [repository](../../mp-backend/internal/postgres/layout.go) rechecks live membership, publication and layout version on every read. A match returns 304 with no body and skips fetching the content. The ETag also accounts for the version of the tag catalog when the schema or layout can include tag choices. Read actual row values under their own current permissions. Cached responses are private and require revalidation.
