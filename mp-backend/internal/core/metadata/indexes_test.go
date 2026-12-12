package metadata

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"testing"

	"mpcrm/resources"
)

func TestIndexGroupIdentity(t *testing.T) {
	const file = "definition/objects/Entry.json"
	for _, tc := range []struct{ groups, path, code string }{

		{`[{"id":0,"fields":["name","code"],"unique":true}]`, "0/id", "value_out_of_range"},
		{`[{"id":-1,"fields":["name","code"],"unique":true}]`, "0/id", "value_out_of_range"},
		{`[{"id":9007199254740992,"fields":["name","code"],"unique":true}]`, "0/id", "value_out_of_range"},
		{`[{"id":1.5,"fields":["name","code"],"unique":true}]`, "0/id", "invalid_type"},
		{`[{"id":null,"fields":["name","code"],"unique":true}]`, "0/id", "invalid_type"},
		{`[{"id":"bad id","fields":["name","code"],"unique":true}]`, "0/id", "invalid_type"},
		{`[{"id":51,"fields":["name","code"],"unique":true},{"id":51,"fields":["name","region"],"unique":true}]`, "1/id", "duplicate_index_group_id"},
	} {
		_, err := Load(resources.Factory(), sourceFiles(map[string]string{file: `{"settings":{"indexes":{"groups":` + tc.groups + `}},"fields":{"code":{"type":"integer"},"region":{"type":"integer"}}}`}))
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Path != "/settings/indexes/groups/"+tc.path || issue.Code != tc.code {
			t.Fatalf("%s: %+v %v", tc.groups, issue, err)
		}
	}
}

func TestIndexGroupAllocation(t *testing.T) {
	load := func(groups string) *Catalog {
		t.Helper()
		catalog, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Entry.json": `{"fields":{"code":{"type":"integer"},"region":{"type":"short_text"}},"settings":{"indexes":{"groups":` + groups + `}}}`}))
		if err != nil {
			t.Fatal(err)
		}
		return catalog
	}
	first := load(`[{"fields":["code","region"],"unique":true},{"fields":["name","code"],"unique":true}]`).Indexes("Entry").Groups
	reordered := load(`[{"fields":["name","code"],"unique":true},{"fields":["region","code"],"unique":true}]`).Indexes("Entry").Groups
	if first[0].ID == first[1].ID || first[0].ID != reordered[1].ID || first[1].ID != reordered[0].ID {
		t.Fatal(first, reordered)
	}
	for _, g := range first {
		if g.ID < 1 || g.ID > MaxIndexGroupID {
			t.Fatal(g.ID)
		}
	}
	// A persisted group whose members were edited can now own the ID
	// another new group would otherwise get.
	collision := load(fmt.Sprintf(`[{"fields":["code","region"],"unique":true},{"id":%d,"fields":["name","code"],"unique":true}]`, first[0].ID))
	groups := collision.Indexes("Entry").Groups
	if groups[1].ID != first[0].ID || groups[0].ID == groups[1].ID {
		t.Fatal(groups)
	}
	edited := ObjectIndexes{Fields: []FieldIndex{}, Groups: []IndexGroup{{Fields: []string{"code", "region"}, Unique: true}}}
	propose := func() (*Catalog, error) {
		raw, err := json.Marshal(map[string]any{"settings": map[string]any{"indexes": edited}, "fields": map[string]Field{"code": {Type: "integer"}, "region": {Type: "short_text"}}})
		if err != nil {
			t.Fatal(err)
		}
		out, err := collision.ManagerOverrides(resources.Factory(), nil, map[string]json.RawMessage{"Entry": raw})
		if err != nil {
			return nil, err
		}
		return LoadObjects(resources.Factory(), nil, out)
	}
	repeated, err := propose()
	if err != nil || repeated.Indexes("Entry").Groups[0].ID != groups[0].ID {
		t.Fatal("reissued ID for existing membership", err)
	}
	edited.Groups[0].ID = groups[1].ID
	if _, err := propose(); err == nil {
		t.Fatal("swapped group identities")
	}
	edited.Groups[0].ID = 0
	edited.Groups[0].Fields = []string{"name", "code"}
	edited.Groups = append(edited.Groups, IndexGroup{Fields: []string{"code", "region"}, Unique: true})
	repeated, err = propose()
	if err != nil || repeated.Indexes("Entry").Groups[0].ID != groups[1].ID {
		t.Fatal("repeat lost persisted ID", err)
	}
}

func TestEffectiveIndexes(t *testing.T) {
	catalog, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Contact.json": `{"fields":{
   "aArchived":{"type":"email","settings":{"archived":true}},
   "aDeleted":{"type":"phone","settings":{"deleted":true}},
   "aList":{"type":"multi_phone"},
   "aText":{"type":"short_text"},
   "zLast":{"type":"email"},
   "h":{"type":"phone"},"c":{"type":"email"},"g":{"type":"phone"},"b":{"type":"email"},"e":{"type":"phone"},"f":{"type":"email"},"d":{"type":"phone"},"a":{"type":"email"}
  }}`,
		"definition/objects/Disabled.json": `{"fields":{"email":{"type":"email"}},"settings":{"indexes":{"fields":[]}}}`,
		"definition/objects/Entry.json":    `{"fields":{"cost":{"type":"currency"},"mail":{"type":"email"},"buyer":{"type":"relation"},"parent":{"type":"parent"}},"relations":{"buyer":{"targets":["Contact"]},"parent":{"targets":["Entry","Contact"]}},"settings":{"indexes":{"fields":[{"field":"parent","dedup":true},{"field":"name","dedup":true,"unique":true},{"field":"cost"},{"field":"buyer","unique":true}],"groups":[{"id":9007199254740991,"fields":["buyer","cost"],"unique":true}]}}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	contacts := catalog.Indexes("Contact").Fields
	if len(contacts) != 8 || catalog.Definitions().Objects["Contact"].Settings["indexes"] != nil {
		t.Fatal("automatic indexes", contacts)
	}
	for i, key := range []string{"a", "b", "c", "d", "e", "f", "g", "h"} {
		if contacts[i].Field != key || contacts[i].Unique || !contacts[i].Dedup {
			t.Fatal(contacts)
		}
	}
	if len(catalog.Indexes("Disabled").Fields) != 0 || len(catalog.Indexes("Missing").Fields) != 0 {
		t.Fatal("unexpected indexes")
	}
	want := ObjectIndexes{Fields: []FieldIndex{{Field: "parent", Dedup: true}, {Field: "name", Unique: true, Dedup: true}, {Field: "cost"}, {Field: "buyer", Unique: true}}, Groups: []IndexGroup{{ID: 9007199254740991, Fields: []string{"buyer", "cost"}, Unique: true}}}
	got := catalog.Indexes("Entry")
	if !reflect.DeepEqual(got, want) || !catalog.IsUnique("Entry", "name") || catalog.IsUnique("Entry", "cost") || catalog.IndexPath("Entry", []string{"buyer", "cost"}) != "/settings/indexes/groups/0" || catalog.IndexPath("Entry", []string{"buyer"}) != "/settings/indexes/fields/3" {
		t.Fatal(got)
	}
	got.Fields[0].Field = "changed"
	got.Groups[0].Fields[0] = "changed"
	got.Groups[0].ID = 2
	if !reflect.DeepEqual(catalog.Indexes("Entry"), want) {
		t.Fatal("shared backing array")
	}
	for _, object := range catalog.ManagerView().Objects {
		for _, p := range object.Properties {
			if p.Path != "/settings/indexes" {
				continue
			}
			expected, _ := json.Marshal(catalog.Indexes(object.Key))
			if string(p.Value) != string(expected) {
				t.Fatalf("%s: %s vs %s", object.Key, p.Value, expected)
			}
		}
	}
}

func TestIndexValidationPaths(t *testing.T) {
	for _, tc := range []struct{ list, path, code string }{
		{`true`, "", "invalid_type"},
		{`[]`, "", "invalid_type"}, {`{}`, "", "missing_member"},
		{`{"fields":null}`, "/fields", "invalid_type"},
		{`{"fields":[{"field":"name","id":"extra"}]}`, "/fields/0/id", "unknown_member"},
		{`{"fields":["name"]}`, "/fields/0", "invalid_type"},
		{`{"fields":[{}]}`, "/fields/0/field", "missing_member"},
		{`{"fields":[{"field":"  "}]}`, "/fields/0/field", "length_out_of_range"},
		{`{"fields":[{"field":"name","dedup":"false"}]}`, "/fields/0/dedup", "invalid_type"},
		{`{"fields":[{"field":"name","unique":null}]}`, "/fields/0/unique", "invalid_type"},
		{`{"fields":[{"field":"name","unsupported":false}]}`, "/fields/0/unsupported", "unknown_member"},
		{`{"fields":[{"field":"name"},{"field":"name","unique":true}]}`, "/fields/1/field", "invalid_index_field"},
		{`{"fields":[{"field":"missing"}]}`, "/fields/0/field", "invalid_index_field"},
		{`{"fields":[{"field":"createdBy"}]}`, "/fields/0/field", "invalid_index_field"},
		{`{"fields":[{"field":"createdAt"}]}`, "/fields/0/field", "invalid_index_field"},
		{`{"fields":[{"field":"list"}]}`, "/fields/0/field", "invalid_index_field"},
		{`{"fields":[{"field":"description"}]}`, "/fields/0/field", "invalid_index_field"},
		{`{"fields":[{"field":"retired"}]}`, "/fields/0/field", "invalid_index_field"},
		{`{"fields":[{"field":"child"}]}`, "/fields/0/field", "invalid_index_field"},
		{`{"groups":[{"fields":["name","parent"],"id":1}]}`, "/groups/0/unique", "missing_member"},
		{`{"groups":[{"fields":["name","parent"],"unique":false,"id":1}]}`, "/groups/0/unique", "invalid_choice"},
		{`{"groups":[{"fields":["name","parent"],"unique":true,"dedup":true,"id":1}]}`, "/groups/0/dedup", "invalid_choice"},
		{`{"groups":[{"fields":["name","parent"],"field":"name","unique":true,"id":1}]}`, "/groups/0/field", "unknown_member"},
		{`{"groups":[{"fields":["name"],"unique":true,"id":1}]}`, "/groups/0/fields", "length_out_of_range"},
		{`{"groups":[{"fields":["name","list"],"unique":true,"id":1}]}`, "/groups/0/fields/1", "invalid_unique_member"},
		{`{"groups":[{"fields":["name","parent"],"unique":true,"id":1},{"fields":["parent","name"],"unique":true,"id":2}]}`, "/groups/1/fields", "invalid_unique_set"},
	} {
		t.Run(tc.list, func(t *testing.T) {
			_, err := Load(resources.Factory(), sourceFiles(map[string]string{
				"definition/objects/Entry.json": `{"settings":{"indexes":` + tc.list + `},"fields":{"list":{"type":"multi_email"},"description":{"type":"rich_text"},"retired":{"type":"phone","settings":{"archived":true}},"child":{"type":"relation"},"parent":{"type":"relation"}},"relations":{"child":{"targets":["Entry"],"inverseOf":"parent"},"parent":{"targets":["Entry"]}}}`,
			}))
			issue, ok := ObjectChangeIssue(err)
			if !ok || issue.Object != "Entry" || issue.Path != "/settings/indexes"+tc.path || issue.Code != tc.code {
				t.Fatalf("issue %+v, error %v", issue, err)
			}
		})
	}
}

func TestIndexLimitsAreIndependent(t *testing.T) {
	fields := map[string]Field{}
	var unique, lookup, hints []FieldIndex
	var groups []IndexGroup
	for i := range 9 {
		for _, prefix := range []string{"u", "l", "h"} {
			fields[fmt.Sprint(prefix, i)] = Field{Type: "short_text"}
		}
		unique = append(unique, FieldIndex{Field: fmt.Sprint("u", i), Unique: true})
		lookup = append(lookup, FieldIndex{Field: fmt.Sprint("l", i)})
		hints = append(hints, FieldIndex{Field: fmt.Sprint("h", i), Unique: true, Dedup: true})
		groups = append(groups, IndexGroup{Fields: []string{"name", fmt.Sprint("l", i)}, Unique: true})
	}
	for code, list := range map[string]ObjectIndexes{
		"":                        {Fields: slices.Concat(unique, lookup[:8], hints[:8]), Groups: groups[:8]},
		"too_many_lookup_indexes": {Fields: lookup, Groups: []IndexGroup{}},
		"too_many_dedup_indexes":  {Fields: hints, Groups: []IndexGroup{}},
		"length_out_of_range":     {Fields: []FieldIndex{}, Groups: groups},
	} {
		raw, _ := json.Marshal(map[string]any{"fields": fields, "settings": map[string]any{"indexes": list}})
		_, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Item.json": string(raw)}))
		if code == "" && err == nil {
			continue
		}
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Code != code || issue.Params["max"] != 8 {
			t.Fatalf("%s: %+v %v", code, issue, err)
		}
	}
}

func TestIndexProtection(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/User.json": `{"settings":{"indexes":{"fields":[]}}}`, "definition/objects/Role.json": `{"settings":{"indexes":{"fields":[]}}}`}))
	if err != nil || !c.IsUnique("User", "login") || !c.IsUnique("Role", "key") {
		t.Fatal("protected unique key lost", err)
	}
	for _, key := range []string{"passwordHash", "userType"} {
		defs := c.Definitions()
		defs.Objects["User"].Settings["indexes"], _ = json.Marshal(ObjectIndexes{Fields: []FieldIndex{{Field: key}}, Groups: []IndexGroup{}})
		_, err := Compile(defs)
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Path != "/settings/indexes/fields/0/field" || issue.Code != "invalid_index_field" {
			t.Errorf("%s: issue %+v, error %v", key, issue, err)
		}
	}
}
