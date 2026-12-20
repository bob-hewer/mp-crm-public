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
	for _, legacy := range []string{"archive", "restore"} {
		if _, present := spec.Objects.Actions[legacy]; present {
			t.Fatal("template still contains independent", legacy, "permission")
		}
	}
	if spec.Objects.Actions["delete"] != "own" || !spec.Files["files"]["read"] || spec.Files["logs"]["read"] || spec.Admin["metadata"]["update"] {
		t.Fatal(spec)
	}
}
