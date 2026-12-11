package publication

import (
	"encoding/json"
	"testing"
)

func TestVersionChangesIgnoresMissingResetAndRetainsExistingRemoval(t *testing.T) {
	raw := []byte(`{"FormatVersion":1,"RevisionVersion":7,"a":1}`)
	s := sources{sourceImages: sourceImages{observed: map[string][]byte{"definition/objects/Lead.json": raw, "acl/objects/Lead.json": raw}, prior: map[string][]byte{"definition/objects/Lead.json": raw, "acl/objects/Lead.json": raw}}}
	ch := Changes{Objects: map[string]json.RawMessage{"Lead": json.RawMessage(`{ "a":1 }`)}, ACL: map[string]json.RawMessage{"Lead": nil, "Missing": nil}}
	actual, err := s.versionChanges(&ch)
	if err != nil || ch.count() != 1 || len(actual) != 1 || string(actual["definition/objects/Lead.json"]) != string(raw) {
		t.Fatal(ch, actual, err)
	}
	if v, ok := ch.ACL["Lead"]; !ok || v != nil {
		t.Fatal("failed to remove existing policy")
	}
}
