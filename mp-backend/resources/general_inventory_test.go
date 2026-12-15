package resources_test

import (
	"encoding/json"
	"io/fs"
	"reflect"
	"slices"
	"testing"

	"mpcrm/resources"
)

// Assert the shipped files themselves so runtime inheritance cannot mask a missing role.
func TestFactoryGeneralIsExplicitAtEveryResource(t *testing.T) {
	factory := resources.Factory()
	raw, err := fs.ReadFile(factory, "acl/roles/general.json")
	if err != nil {
		t.Fatal(err)
	}
	var template struct {
		Objects struct{ Actions map[string]string }
	}
	if err = json.Unmarshal(raw, &template); err != nil {
		t.Fatal(err)
	}
	if template.Objects.Actions["protected_fields"] != "none" {
		t.Fatal("General must explicitly disable protected field access")
	}
	for _, dir := range []string{"objects", "files", "admin"} {
		entries, err := fs.ReadDir(factory, "acl/"+dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.Name() == "_defaults.json" {
				continue
			}
			path := "acl/" + dir + "/" + e.Name()
			raw, err := fs.ReadFile(factory, path)
			if err != nil {
				t.Fatal(err)
			}
			var doc struct {
				FormatVersion int
				Owner         string `json:"$ownerField"`
				General       map[string]map[string]any
			}
			if err := json.Unmarshal(raw, &doc); err != nil {
				t.Fatal(err)
			}
			if doc.General == nil {
				t.Errorf("%s has no explicit general", path)
				continue
			}
			if dir == "objects" {
				owner := "createdBy"
				if path == "acl/objects/Task.json" {
					owner = "assignee"
				}
				if doc.FormatVersion != 2 || doc.Owner != owner {
					t.Errorf("%s uses format %d owner %q", path, doc.FormatVersion, doc.Owner)
				}
				want := []string{"assign", "attach", "comment", "create", "delete", "read", "read_feed", "relate", "update"}
				if len(doc.General) != len(want) {
					t.Errorf("%s unexpected grants", path)
				}
				for _, op := range want {
					scope := "all"
					if op == "delete" {
						scope = "own"
					}
					if !reflect.DeepEqual(doc.General[op], map[string]any{scope: map[string]any{}}) {
						t.Errorf("%s invalid %s grant", path, op)
					}
				}
			} else {
				var keys []string
				for key := range doc.General {
					keys = append(keys, key)
				}
				slices.Sort(keys)
				var want []string
				switch path {
				case "acl/files/files.json":
					want = []string{"create", "read"}
				case "acl/admin/crm.json", "acl/admin/tasks.json":
					want = []string{"read"}
				}
				if !slices.Equal(keys, want) {
					t.Errorf("%s grants %v instead of %v", path, keys, want)
				}
			}
		}
	}
}
