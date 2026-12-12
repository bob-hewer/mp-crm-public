package metadata

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"mpcrm/resources"
)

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
		"definition/objects/Disabled.json": `{"fields":{"email":{"type":"email"}},"settings":{"indexes":[]}}`,
		"definition/objects/Entry.json":    `{"fields":{"cost":{"type":"currency"},"mail":{"type":"email"},"buyer":{"type":"relation"},"parent":{"type":"parent"}},"relations":{"buyer":{"targets":["Contact"]},"parent":{"targets":["Entry","Contact"]}},"settings":{"indexes":[{"field":"parent","dedup":true},{"field":"name","dedup":true,"unique":true},{"fields":["buyer","cost"],"unique":true},{"field":"cost"},{"field":"buyer","unique":true}]}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	contacts := catalog.Indexes("Contact")
	if len(contacts) != 8 || catalog.Definitions().Objects["Contact"].Settings["indexes"] != nil {
		t.Fatal("automatic indexes", contacts)
	}
	for i, key := range []string{"a", "b", "c", "d", "e", "f", "g", "h"} {
		if contacts[i].Field != key || contacts[i].Unique || !contacts[i].Dedup {
			t.Fatal(contacts)
		}
	}
	if len(catalog.Indexes("Disabled")) != 0 || len(catalog.Indexes("Missing")) != 0 {
		t.Fatal("unexpected indexes")
	}
	want := []FieldIndex{{Field: "parent", Dedup: true}, {Field: "name", Unique: true, Dedup: true}, {Fields: []string{"buyer", "cost"}, Unique: true}, {Field: "cost"}, {Field: "buyer", Unique: true}}
	got := catalog.Indexes("Entry")
	if !reflect.DeepEqual(got, want) || !catalog.IsUnique("Entry", "name") || catalog.IsUnique("Entry", "cost") || catalog.IndexPath("Entry", []string{"buyer", "cost"}) != "/settings/indexes/2" || catalog.IndexPath("Entry", []string{"buyer"}) != "/settings/indexes/4" {
		t.Fatal(got)
	}
	got[0].Field = "changed"
	got[2].Fields[0] = "changed"
	groups := catalog.UniqueSets("Entry")
	groups[0][0] = "changed"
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
		{`["name"]`, "/0", "invalid_type"},
		{`[{}]`, "/0/field", "missing_member"},
		{`[{"field":"  "}]`, "/0/field", "length_out_of_range"},
		{`[{"field":"name","dedup":"false"}]`, "/0/dedup", "invalid_type"},
		{`[{"field":"name","unique":null}]`, "/0/unique", "invalid_type"},
		{`[{"field":"name","unsupported":false}]`, "/0/unsupported", "unknown_member"},
		{`[{"field":"name"},{"field":"name","unique":true}]`, "/1/field", "invalid_index_field"},
		{`[{"field":"missing"}]`, "/0/field", "invalid_index_field"},
		{`[{"field":"createdBy"}]`, "/0/field", "invalid_index_field"},
		{`[{"field":"createdAt"}]`, "/0/field", "invalid_index_field"},
		{`[{"field":"list"}]`, "/0/field", "invalid_index_field"},
		{`[{"field":"description"}]`, "/0/field", "invalid_index_field"},
		{`[{"field":"retired"}]`, "/0/field", "invalid_index_field"},
		{`[{"field":"child"}]`, "/0/field", "invalid_index_field"},
		{`[{"fields":["name","parent"]}]`, "/0/unique", "missing_member"},
		{`[{"fields":["name","parent"],"unique":false}]`, "/0/unique", "invalid_choice"},
		{`[{"fields":["name","parent"],"unique":true,"dedup":true}]`, "/0/dedup", "invalid_choice"},
		{`[{"fields":["name","parent"],"field":"name","unique":true}]`, "/0/field", "unknown_member"},
		{`[{"fields":["name"],"unique":true}]`, "/0/fields", "length_out_of_range"},
		{`[{"fields":["name","list"],"unique":true}]`, "/0/fields/1", "invalid_unique_member"},
		{`[{"fields":["name","parent"],"unique":true},{"fields":["parent","name"],"unique":true}]`, "/1/fields", "invalid_unique_set"},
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
	var unique, lookup, hints, groups []FieldIndex
	for i := range 9 {
		for _, prefix := range []string{"u", "l", "h"} {
			fields[fmt.Sprint(prefix, i)] = Field{Type: "short_text"}
		}
		unique = append(unique, FieldIndex{Field: fmt.Sprint("u", i), Unique: true})
		lookup = append(lookup, FieldIndex{Field: fmt.Sprint("l", i)})
		hints = append(hints, FieldIndex{Field: fmt.Sprint("h", i), Unique: true, Dedup: true})
		groups = append(groups, FieldIndex{Fields: []string{"name", fmt.Sprint("l", i)}, Unique: true})
	}
	for code, list := range map[string][]FieldIndex{"": slices.Concat(unique, lookup[:8], hints[:8], groups[:8]), "too_many_lookup_indexes": lookup, "too_many_dedup_indexes": hints, "too_many_unique_sets": groups} {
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

func TestLegacyIndexesNormalizeThroughPublication(t *testing.T) {
	factory := resources.Factory()
	const file = "definition/objects/Entry.json"
	custom := sourceFiles(map[string]string{file: `{"settings":{"uniqueSets":[["phone","name"]]},"fields":{"phone":{"type":"phone","settings":{"unique":true}},"mail":{"type":"email"},"code":{"type":"integer","settings":{"unique":true}}}}`})
	c, err := Load(factory, custom)
	if err != nil {
		t.Fatal(err)
	}
	want := []FieldIndex{{Field: "mail", Dedup: true}, {Field: "phone", Unique: true, Dedup: true}, {Field: "code", Unique: true}, {Fields: []string{"phone", "name"}, Unique: true}}
	if !reflect.DeepEqual(c.Indexes("Entry"), want) {
		t.Fatal(c.Indexes("Entry"))
	}
	view, _ := json.Marshal(c.ManagerView())
	for _, old := range []string{"/settings/unique\"", "duplicateFields", "uniqueSets"} {
		if strings.Contains(string(view), old) {
			t.Fatalf("obsolete %s", old)
		}
	}
	changes, _, err := NormalizeOverrides(factory, custom)
	if err != nil {
		t.Fatal(err)
	}
	var normalized Object
	if err := json.Unmarshal(changes["Entry"], &normalized); err != nil || normalized.Settings["uniqueSets"] != nil || normalized.Fields["phone"].Settings["unique"] != nil || normalized.Settings["indexes"] == nil {
		t.Fatal(string(changes["Entry"]), err)
	}
	after, err := LoadObjects(factory, custom, changes)
	if err != nil || after.Digest() != c.Digest() {
		t.Fatal("publication changed normalized catalog", err)
	}
	normalized.Settings["indexes"] = json.RawMessage(`[{"field":"mail","unique":true}]`)
	normalized.Relations = map[string]Relation{}
	next, _ := json.Marshal(normalized)
	edited, err := LoadObjects(factory, custom, map[string]json.RawMessage{"Entry": next})
	if err != nil || edited.IsUnique("Entry", "phone") || !edited.IsUnique("Entry", "mail") || edited.Digest() == after.Digest() {
		t.Fatal("stale legacy flags retained", err)
	}
}

func TestLegacyUniqueRequiresBoolean(t *testing.T) {
	for _, value := range []string{`"true"`, `123`, `null`, `{}`} {
		raw := json.RawMessage(`{"fields":{"code":{"type":"short_text","settings":{"unique":` + value + `}}}}`)
		_, err := ObjectOverride(resources.Factory(), "Lead", raw)
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Path != "/fields/code/settings/unique" || issue.Code != "invalid_type" {
			t.Fatal(issue, err)
		}
	}
}

func TestIndexProtectionAndMixedSources(t *testing.T) {
	for _, doc := range []string{
		`{"settings":{"indexes":[],"duplicateFields":[]}}`,
		`{"settings":{"indexes":[],"uniqueSets":[]}}`,
		`{"settings":{"indexes":[]},"fields":{"x":{"type":"integer","settings":{"unique":true}}}}`,
	} {
		_, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Entry.json": doc}))
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Path != "/settings/indexes" || issue.Code != "conflicting_indexes" {
			t.Fatal(issue, err)
		}
	}
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/User.json": `{"settings":{"indexes":[]}}`, "definition/objects/Role.json": `{"settings":{"indexes":[]}}`}))
	if err != nil || !c.IsUnique("User", "login") || !c.IsUnique("Role", "key") {
		t.Fatal("protected unique key lost", err)
	}
	for _, key := range []string{"passwordHash", "userType"} {
		defs := c.Definitions()
		defs.Objects["User"].Settings["indexes"], _ = json.Marshal([]FieldIndex{{Field: key}})
		_, err := Compile(defs)
		issue, ok := ObjectChangeIssue(err)
		if !ok || issue.Path != "/settings/indexes/0/field" || issue.Code != "invalid_index_field" {
			t.Errorf("%s: issue %+v, error %v", key, issue, err)
		}
	}
}
