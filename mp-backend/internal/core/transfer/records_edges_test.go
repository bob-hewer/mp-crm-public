package transfer

import (
	"encoding/json"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

// BackupRecordStore.read indexes edges by RelationSpec.key. The exported
// polymorphic target_object_id is the object key, despite the SQL name.
func TestLegacyRelationRows(t *testing.T) {
	c := entityCatalog(t, fstest.MapFS{"definition/objects/Invoice.json": {Data: []byte(`{"fields":{"buyer":{"type":"relation"},"context":{"type":"parent"}},"relations":{"buyer":{"targets":["User"]},"context":{"targets":["Customer","Project"]}}}`)}, "definition/objects/Customer.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"}}}`)}, "definition/objects/Project.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"}}}`)}})
	source := records.NewID()
	oldUser, newUser, target := records.NewID(), records.NewID(), records.NewID()
	type obj = map[string]any
	parse := func(entity []byte, links obj, remap map[string]string) ([][]records.Node, []records.Ref, error) {
		a := Archive{sections: map[string][]byte{"entity:Invoice": entity}}
		item := obj{"identity": obj{"id": source, "deleted_at": nil}, "values": obj{"record_id": source, "name": "Invoice 1"}, "relations": links}
		raw, err := json.Marshal(obj{source: item})
		if err != nil {
			t.Fatal(err)
		}
		return a.rows(c, map[string][]byte{"records:Invoice": raw}, remap)
	}
	single := obj{"source_id": source, "target_id": oldUser}
	multiple := obj{"source_id": source, "target_id": target, "target_object_id": "Project"}
	entity := []byte(`{"formatVersion":2,"key":"Invoice","fields":{"name":{"type":"short_text"},"buyer":{"type":"relation"},"context":{"type":"relation"}},"relations":{"owners":{"sourceField":"buyer","kind":"many_to_one","target":"User"},"context":{"sourceField":"context","kind":"polymorphic_to_one","allowedTargets":["Customer","Project"]}}}`)
	pages, links, err := parse(entity, obj{"owners": []obj{single}, "context": []obj{multiple}}, map[string]string{oldUser: newUser})
	if err != nil || len(pages) != 1 || len(pages[0]) != 1 || len(links) != 2 {
		t.Fatal(err, pages, links)
	}
	values := pages[0][0].Values
	if values["buyerId"] != newUser || values["contextId"] != target || values["contextParentType"] != "Project" {
		t.Fatal(values)
	}
	if _, _, err = parse(nil, obj{"buyer": []obj{single}, "context": []obj{multiple}}, nil); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []obj{
		{"buyer": []obj{{"source_id": source, "target_id": oldUser, "target_object_id": "User"}}},
		{"buyer": []obj{{"source_id": source, "target_id": oldUser, "manual_rank": 1}}},
		{"context": []obj{{"source_id": source, "target_id": target, "target_object_id": "Customer", "transition_rules": nil}}},
		{"context": []obj{{"source_id": source, "target_id": target}}},
		{"context": []obj{{"source_id": source, "target_id": target, "target_object_id": records.NewID()}}},
		{"context": []obj{{"source_id": oldUser, "target_id": target, "target_object_id": "Project"}}},
		{"buyer": []obj{single, single}},
	} {
		if _, _, err := parse(nil, bad, nil); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted edge %v: %v", bad, err)
		}
	}
}
