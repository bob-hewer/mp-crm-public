package resources_test

import (
	"encoding/json"
	"io/fs"
	"mpcrm/resources"
	"testing"
)

// A shipped installation must retain the complete source template as well as its generated ACLs.
func TestFactoryIncludesCompleteGeneralRoleTemplate(t *testing.T) {
	raw, err := fs.ReadFile(resources.Factory(), "acl/roles/general.json")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Objects      struct{ Actions map[string]string }
		Admin, Files map[string]map[string]bool
	}
	if err = json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	if spec.Objects.Actions["delete"] != "own" || spec.Objects.Actions["restore"] != "none" || !spec.Files["files"]["read"] || spec.Files["logs"]["read"] || spec.Admin["metadata"]["update"] {
		t.Fatal(spec)
	}
}
