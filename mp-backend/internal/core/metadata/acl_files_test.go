package metadata

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io/fs"
	"reflect"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

const roleKey = "804cb26a-571e-4e95-ab3a-07b814a3af1f"
const readKey = roleKey + "/read/all"
const deleteKey = roleKey + "/delete/all"

func aclFactoryFiles(t *testing.T) fstest.MapFS {
	t.Helper()
	files := fstest.MapFS{}
	base := resources.Factory()
	err := fs.WalkDir(base, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := fs.ReadFile(base, path)
		files[path] = &fstest.MapFile{Data: data}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	files["definition/objects/Invoice.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"amount":{"type":"currency"}}}`)}
	files["protection/objects/Invoice.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"objectUse":{"visible":true,"relatable":true},"fields":{"createdBy":{"visible":true}}}`)}
	files["acl/objects/Invoice.json"] = &fstest.MapFile{Data: []byte(`{"ownerField":"createdBy","grants":{"` + readKey + `":{"fieldAccess":{"name":false},"attributeAccess":{"amountCurrency":false}},"` + deleteKey + `":{}}}`)}
	return files
}

func TestFileACLStoresChangedRoleIndependentlyOfFactory(t *testing.T) {
	factory := aclFactoryFiles(t)
	roles := RoleKeys{"sales": roleKey}
	inherited, err := LoadWithRoleKeys(factory, nil, roles)
	if err != nil {
		t.Fatal(err)
	}
	p, ok := inherited.ObjectACL("Invoice")
	if !ok || len(p.Grants) < 3 || p.DefaultRoleID != GeneralRoleID || !slices.Equal(p.AvailableScopes, []string{"all", "own"}) {
		t.Fatal(p)
	}
	// Submitted complete policy drops the delete grant and one inherited
	// attribute exception, while retaining the read grant's original field map.
	i := slices.IndexFunc(p.Grants, func(g RoleGrant) bool { return g.RoleID == roleKey && g.Action == "read" })
	if i < 0 {
		t.Fatal(p)
	}
	r := p.Grants[i]
	if r.Action != "read" {
		t.Fatal(p)
	}
	r.AttributeAccess = nil
	r.Fields = []string{}
	p.Grants = append(slices.DeleteFunc(p.Grants, func(g RoleGrant) bool { return g.RoleID == roleKey }), r)
	diff, err := inherited.ACLOverride("Invoice", p)
	if err != nil {
		t.Fatal(err)
	}
	var got, want map[string]any
	if err := json.Unmarshal([]byte(policyMembers(t, diff)), &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"sales":{"read":{"all":{"fieldAccess":{"name":"none"},"fields":[]}}}}`), &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("override %#v want %#v", got, want)
	}
	custom := sourceFiles(map[string]string{"acl/objects/Invoice.json": string(diff)})
	active, err := LoadWithRoleKeys(factory, custom, roles)
	if err != nil {
		t.Fatal(err)
	}
	p2, _ := active.ObjectACL("Invoice")
	if p2.OwnerField != "createdBy" || len(p2.Grants) != len(p.Grants) || !reflect.DeepEqual(p2.Grants[len(p2.Grants)-1], r) {
		t.Fatalf("effective %#v", p2)
	}
	// Future edits to this factory role cannot expand a role already customized in full.
	factory["acl/objects/Invoice.json"].Data = bytes.Replace(factory["acl/objects/Invoice.json"].Data, []byte(`"name":false`), []byte(`"name":true`), 1)
	next, err := LoadWithRoleKeys(factory, custom, roles)
	if err != nil {
		t.Fatal(err)
	}
	p3, _ := next.ObjectACL("Invoice")
	if p3.Grants[len(p3.Grants)-1].FieldAccess["name"] != AccessNone || next.Digest() != active.Digest() {
		t.Fatal(p3, next.Digest())
	}
	p3.Grants[len(p3.Grants)-1].FieldAccess["name"] = AccessAll
	p4, _ := next.ObjectACL("Invoice")
	if p4.Grants[len(p4.Grants)-1].FieldAccess["name"] != AccessNone {
		t.Fatal("reader mutated active policy")
	}
	receipt, err := json.Marshal(next.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(receipt, []byte(roleKey)) || next.Definitions().ACLDigest == "" || fmt.Sprintf("%x", sha256.Sum256(receipt)) != next.Digest() {
		t.Fatal("invalid schema-only receipt")
	}
	reset, err := LoadChangesWithRoleKeys(factory, custom, nil, map[string]json.RawMessage{"Invoice": nil}, roles)
	if err != nil {
		t.Fatal(err)
	}
	effective, _ := reset.ObjectACL("Invoice")
	if len(effective.Grants) != len(p.Grants)+1 || effective.OwnerField != "createdBy" {
		t.Fatal("reset failed", effective)
	}
	if delta, err := reset.ACLOverride("Invoice", effective); err != nil || delta != nil {
		t.Fatalf("expected no custom file: %s, %v", delta, err)
	}
}

func TestObjectOverridePreservesNewObjectAndSkipsInheritedProperties(t *testing.T) {
	factory := sourceFactory()
	for _, tc := range []struct{ object, input, want string }{
		{"User", `{"settings":{"label":"User"},"fields":{"email":{"type":"text","settings":{"label":"New"}}}}`, `{"fields":{"email":{"settings":{"label":"New"}}}}`},
		{"User", `{"settings":{"label":"User"}}`, ""},
		{"User", `{"settings":{"color":"#3b82f6","label":"Member"}}`, `{"settings":{"label":"Member"}}`},
		{"Project", `{"settings":{"color":"#3B82F6","label":"Blue"}}`, `{"settings":{"color":"blue","label":"Blue"}}`},
		{"Project", `{ "settings": { "color": "#12Ab4C" } }`, `{ "settings": { "color": "#12Ab4C" } }`},
		{"Project", `{ "settings": { "color": "blue" } }`, `{ "settings": { "color": "blue" } }`},
		{"Project", `{}`, `{}`},
	} {
		got, err := ObjectOverride(factory, tc.object, []byte(tc.input))
		if err != nil || string(got) != tc.want {
			t.Errorf("%s %s => %s, %v", tc.object, tc.input, got, err)
		}
	}
}

func TestManagerAndFileLoadingKeepOnlyEditableSchemaOverrides(t *testing.T) {
	factory := sourceFactory()
	source := `{"settings":{"label":"Member","visible":true},"fields":{"email":{"type":"text","settings":{"label":"New","exportable":true}}}}`
	custom := sourceFiles(map[string]string{"definition/objects/User.json": source})
	effective, err := readDefinitions(factory, custom)
	if err != nil {
		t.Fatal(err)
	}
	o := effective.Objects["User"]
	if string(o.Settings["label"]) != `"Member"` || string(o.Settings["visible"]) != "false" || string(o.Fields["email"].Settings["label"]) != `"New"` || string(o.Fields["email"].Settings["exportable"]) != "false" {
		t.Fatal(o)
	}
	raw, err := ObjectOverride(factory, "User", json.RawMessage(source))
	if err != nil || string(raw) != `{"fields":{"email":{"settings":{"label":"New"}}},"settings":{"label":"Member"}}` {
		t.Fatal(string(raw), err)
	}
	normal, _, err := NormalizeOverrides(factory, custom)
	if err != nil || !bytes.Equal(normal["User"], raw) {
		t.Fatal(normal, err)
	}
}

func TestNormalizeOverridesRemovesInheritedFilesAndPreservesCustomFormatting(t *testing.T) {
	const formatted = "{\n  \"fields\": {\"summary\": {\"type\": \"short_text\"}}\n}\n"
	custom := sourceFiles(map[string]string{
		"definition/objects/User.json": `{"fields":{"name":{"type":"short_text"}}}`,
		"definition/objects/Note.json": formatted,
		"acl/objects/User.json":        `{}`,
	})
	objs, policies, err := NormalizeOverrides(resources.Factory(), custom)
	if err != nil {
		t.Fatal(err)
	}
	if len(objs) != 1 || len(policies) != 2 || policyMembers(t, policies["Note"]) != `{"$ownerField":"createdBy"}` {
		t.Fatalf("unnecessary replacements: %v %v", objs, policies)
	}
	if raw, ok := objs["User"]; !ok || raw != nil {
		t.Fatal(objs)
	}
	if raw, ok := policies["User"]; !ok || raw != nil {
		t.Fatal(policies)
	}
	raw, err := ObjectOverride(resources.Factory(), "Note", json.RawMessage(formatted))
	if err != nil || string(raw) != formatted {
		t.Fatalf("new object source changed: %q, %v", raw, err)
	}
}

func TestProtectedObjectFilteringStillRejectsInvalidInput(t *testing.T) {
	for _, doc := range []string{
		`{"fields":{"name":{"type":"missing_type"}}}`,
		`{"fields":{"name":{"type":""}}}`,
		`{"fields":{"name":{"settings":{"required":"yes"}}}}`,
		`{"fields":{"name":{"unknown":true}}}`,
	} {
		c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/User.json": doc}))
		if err == nil || c != nil {
			t.Fatalf("malformed definition silently accepted: %s", doc)
		}
	}
}

func TestInvalidFileACLPreventsPublication(t *testing.T) {
	for _, doc := range []string{
		`{"grants":[]}`,
		`{"grants":{"` + roleKey + `/unknown/all":{}}}`,
		`{"grants":{"` + readKey + `":{"attributeAccess":{"missingKey":true}}}}`,
		`{"grants":{"` + readKey + `":{"fieldAccess":{"missingKey":true}}}}`,
		`{"grants":{"` + readKey + `":{"fields":["name","name"]}}}`,
		`{"grants":{"` + readKey + `":{"fields":["bogus"]}}}`,
		`{"grants":{"` + readKey + `":{"extra":null}}}`,
		`{"ownerField":"name"}`,
	} {
		c, err := Load(resources.Factory(), sourceFiles(map[string]string{"acl/objects/User.json": doc}))
		if err == nil || c != nil {
			t.Fatalf("bad ACL accepted: %s", doc)
		}
	}
}

func TestProtectedGrantOnlyAllowsWholeObject(t *testing.T) {
	factory := aclFactoryFiles(t)
	roles := RoleKeys{"sales": roleKey}
	c, err := LoadWithRoleKeys(factory, nil, roles)
	if err != nil {
		t.Fatal(err)
	}
	const action = "protected_fields"
	grant := RoleGrant{RoleID: roleKey, Action: action, Scope: "all"}
	policy, _ := c.ObjectACL("Invoice")
	policy.Grants = append(policy.Grants, grant)
	raw, err := c.ACLOverride("Invoice", policy)
	if err != nil {
		t.Fatal(err)
	}
	published, err := LoadWithRoleKeys(factory, sourceFiles(map[string]string{ObjectACLPath("Invoice"): string(raw)}), roles)
	if err != nil {
		t.Fatal(err)
	}
	stored, _ := published.ObjectACL("Invoice")
	if !reflect.DeepEqual(CanonicalACL(stored), CanonicalACL(policy)) || published.Definitions().ACLDigest == c.Definitions().ACLDigest {
		t.Fatalf("protected grant did not survive publication: %s", raw)
	}
	for _, invalid := range []RoleGrant{
		{Scope: "own"}, {Scope: "group"}, {Scope: "all", Fields: []string{}},
		{Scope: "all", FieldAccess: map[string]AccessLevel{"name": AccessAll}},
		{Scope: "all", AttributeAccess: map[string]AccessLevel{"amountCurrency": AccessNone}},
		{Scope: "all", FieldAccess: map[string]AccessLevel{}},
	} {
		invalid.RoleID, invalid.Action = roleKey, action
		if _, err := c.ACLOverride("Invoice", ObjectACL{Grants: []RoleGrant{invalid}}); err == nil {
			t.Errorf("accepted grant: %+v", invalid)
		}
	}
	for _, block := range []string{`{"own":{}}`, `{"group":null}`, `{"all":{"fields":[]}}`, `{"all":{"attributeAccess":{}}}`, `{"all":{"fieldAccess":{"name":"all"}}}`} {
		input := `{"sales":{"protected_fields":` + block + `}}`
		if _, err := LoadWithRoleKeys(factory, sourceFiles(map[string]string{ObjectACLPath("Invoice"): input}), roles); err == nil {
			t.Errorf("accepted source %s", input)
		}
	}
}
