# Relations

A relation is a field on the source object. Its type determines whether it accepts one or many members and whether a member must specify its object. The object definition binds the allowed targets. A declared inverse exposes the same relationship from the other side. The [binding compiler](../../mp-backend/internal/core/metadata/relations.go) checks the endpoints. See [paired relations](GO_METADATA.md#default-titles-and-paired-relations) for supported combinations and ownership.

## Reading a link

Use the [authorized schema](QUERY_API_GO.md#record-schema-for-editors) to discover readable attributes and possible picker targets. Include the logical field in a record query or request a single endpoint from `GET /records/{object}/{id}/relations/{field}`.

* A singular relation exposes flat attributes in `values` and a separate `relationAccess[field]`. A collection carries the permitted roles and `canOpen` on each member.
* Follow a target only when its own `canOpen` is true. A name and an authorized avatar can remain visible without a target ID. For such an avatar use the [source relationship](GO_IMAGES.md#record-images-in-collections) when fetching the thumbnail. A label alone grants no permission to read the target.
* To display another field of a linked object, request [related display fields](QUERY_API_GO.md#related-display-fields). These projections follow up to two single-valued hops. They require authorization at the target. An incomplete collection of labels cannot serve as a source of related rows.

## Selecting a target

Send a [candidate query](QUERY_API_GO.md#relation-candidates) to the target object with `candidateField` and a `source` on the owning form. A saved source supplies current authorized data. A creation draft supplies the authenticated browser's accepted revision. Local edits that the server has never received cannot participate. A candidate list can change before save.

Published picker conditions and the opposite endpoint's filters apply in their respective directions. [Graph validation](FIELD_VALUES_GO.md#validation-and-related-records) checks new links and any applicable business rules. A link can satisfy the picker filter and still fail a uniqueness or requiredness check during the write.

## Editing the graph

| Intent | Operation |
| --- | --- |
| Preserve all links | Omit the field from the patch. |
| Change a single link, clear it or replace a complete collection | Submit the writable [relation attributes](RECORDS.md#paired-relations-and-unique-sets) with the source version. |
| Add or remove one member while keeping all others | Use the member PUT or DELETE with target object, target ID and source version. |
| Change several members of a partially loaded collection | Use the browser [membership delta](RECORDS.md#atomic-membership-edits) with a single initial version. |
| Create a target and link it atomically | Use [related creation nodes](RECORDS.md#new-records-added-through-a-relation) or a [direct graph command](RECORDS.md#saving-a-draft-graph). |

Never send projected names, image descriptors or navigation hints as edits. Replacing a collection with visible IDs alone can try to remove inaccessible members. A delta preserves unmentioned members. The [writer](../../mp-backend/internal/postgres/records_graph.go) checks both directions, physical ownership and final membership within the same transaction. Refresh affected endpoints after commit.

[Trash and restoration](RECORDS.md#trash-and-restoration) preserve physical links until replacement or purge. The optional `cascadeDelete` flag belongs to each endpoint. [Lifecycle preview](RECORDS.md#cascade-preview-and-restoration) counts affected records before a move or restore. Ordinary unlinking does not trigger a cascade.
