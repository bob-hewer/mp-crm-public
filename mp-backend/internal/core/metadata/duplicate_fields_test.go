package metadata

import (
	"encoding/json"
	"slices"
	"testing"

	"mpcrm/resources"
)

func TestDuplicateFieldsEffectiveLists(t *testing.T) {
	catalog, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Contact.json": `{"fields":{
   "aArchived":{"type":"email","settings":{"archived":true}},
   "aDeleted":{"type":"phone","settings":{"deleted":true}},
   "aList":{"type":"multi_phone"},
   "aText":{"type":"short_text"},
   "zLast":{"type":"email"},
   "h":{"type":"phone"},"c":{"type":"email"},"g":{"type":"phone"},"b":{"type":"email"},"e":{"type":"phone"},"f":{"type":"email"},"d":{"type":"phone"},"a":{"type":"email","settings":{"unique":true}}
  }}`,
		"definition/objects/Disabled.json": `{"fields":{"email":{"type":"email"}},"settings":{"duplicateFields":[]}}`,
		"definition/objects/Entry.json":    `{"fields":{"name":{"type":"short_text","settings":{"unique":true}},"cost":{"type":"currency"},"mail":{"type":"email"},"buyer":{"type":"relation"},"parent":{"type":"parent"}},"relations":{"buyer":{"targets":["Contact"]},"parent":{"targets":["Entry","Contact"]}},"settings":{"duplicateFields":["parent","name","cost","buyer"]}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	for object, want := range map[string][]string{
		"Contact":  {"a", "b", "c", "d", "e", "f", "g", "h"},
		"Disabled": {},
		"Entry":    {"parent", "name", "cost", "buyer"},
		"Missing":  {},
	} {
		got := catalog.DuplicateFields(object)
		if !slices.Equal(got, want) {
			t.Fatalf("%s: got %v, want %v", object, got, want)
		}
		if len(got) > 0 {
			got[0] = "changed"
		}
		if !slices.Equal(catalog.DuplicateFields(object), want) {
			t.Fatalf("shared backing array on %s", object)
		}
	}
	for _, object := range catalog.ManagerView().Objects {
		var raw json.RawMessage
		for _, p := range object.Properties {
			if p.Path == "/settings/duplicateFields" {
				raw = p.Value
			}
		}
		switch object.Key {
		case "Contact":
			if raw != nil {
				t.Fatalf("defaults became an explicit selection: %s", raw)
			}
		case "Disabled":
			if string(raw) != "[]" {
				t.Fatalf("lost explicit empty list: %s", raw)
			}
		case "Entry":
			if string(raw) != `["parent","name","cost","buyer"]` {
				t.Fatalf("lost authored order: %s", raw)
			}
		}
	}
}

func TestDuplicateFieldValidationPaths(t *testing.T) {
	for _, tc := range []struct{ list, path, code string }{
		{`true`, "", "invalid_type"},
		{`["name",123]`, "/1", "invalid_type"},
		{`["  "]`, "/0", "length_out_of_range"},
		{`["a","b","c","d","e","f","g","h","i"]`, "", "length_out_of_range"},
		{`["name","name"]`, "/1", "invalid_duplicate_field"},
		{`["name","missing"]`, "/1", "invalid_duplicate_field"},
		{`["createdBy"]`, "/0", "invalid_duplicate_field"},
		{`["createdAt"]`, "/0", "invalid_duplicate_field"},
		{`["list"]`, "/0", "invalid_duplicate_field"},
		{`["description"]`, "/0", "invalid_duplicate_field"},
		{`["retired"]`, "/0", "invalid_duplicate_field"},
		{`["child"]`, "/0", "invalid_duplicate_field"},
	} {
		t.Run(tc.list, func(t *testing.T) {
			_, err := Load(resources.Factory(), sourceFiles(map[string]string{
				"definition/objects/Entry.json": `{"settings":{"duplicateFields":` + tc.list + `},"fields":{"list":{"type":"multi_email"},"description":{"type":"rich_text"},"retired":{"type":"phone","settings":{"archived":true}},"child":{"type":"relation"},"parent":{"type":"relation","settings":{"unique":true}}},"relations":{"child":{"targets":["Entry"],"inverseOf":"parent"},"parent":{"targets":["Entry"]}}}`,
			}))
			issue, ok := ObjectChangeIssue(err)
			if !ok || issue.Object != "Entry" || issue.Path != "/settings/duplicateFields"+tc.path || issue.Code != tc.code {
				t.Fatalf("issue %+v, error %v", issue, err)
			}
		})
	}
}

func TestDuplicateFieldsExcludeSystemAndCredentials(t *testing.T) {
	c, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"passwordHash", "userType"} {
		defs := c.Definitions()
		defs.Objects["User"].Settings["duplicateFields"], _ = json.Marshal([]string{key})
		_, err := Compile(defs)
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Path != "/settings/duplicateFields/0" || issue.Code != "invalid_duplicate_field" {
			t.Errorf("%s: issue %+v, error %v", key, issue, err)
		}
	}
}
