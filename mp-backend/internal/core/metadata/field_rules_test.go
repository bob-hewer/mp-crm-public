package metadata

import (
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/utils/jsonutil"
	"mpcrm/resources"
)

func TestDeclaredFieldRuleFamiliesAndEnvelopes(t *testing.T) {
	cases := []struct {
		kind, raw string
		valid     bool
	}{
		{"fieldRules", `{}`, true},
		{"fieldRules", `{"required":[{"field":"enabled","op":"eq","value":true}],"editable":[{"field":"status","op":"is_null"}],"visible":[{"logic":"and","filters":[{"field":"enabled","op":"is_null"}]}]}`, true},
		{"fieldRules", `{"validation":{"invalidWhen":[{"field":"amount","op":"lt","value":"0.01"}],"message":"Positive amount only","relatedObject":"Item","onEnter":[{"field":"status","op":"eq","value":"done"}]}}`, true},
		{"visibilityRule", `{"visible":[{"field":"any","op":"is_null"}]}`, true},
		{"visibilityRule", `{"required":[{"field":"x","op":"is_null"}]}`, false},
		{"fieldRules", `{"visible":[]}`, false},
		{"fieldRules", `{"editable":[7]}`, false},
		{"fieldRules", `{"invalid":[{}]}`, false},
		{"fieldRules", `{"validation":{"filters":[{}],"message":"bad"}}`, false},
		{"fieldRules", `{"validation":{"invalidWhen":[{}],"message":"  "}}`, false},
		{"fieldRules", `{"validation":{"invalidWhen":[{}],"message":"bad","onEnter":[{}]}}`, false},
		{"fieldRules", `{"validation":{"invalidWhen":[{}],"message":"bad","relatedObject":""}}`, false},
		{"fieldRules", `{"validation":{"invalidWhen":[{}],"message":"bad","unknown":false}}`, false},
		{"fieldRules", `{"validation":{"invalidWhen":[{}],"message":"` + strings.Repeat("ж", 513) + `"}}`, false},
	}
	for _, tc := range cases {
		decl := map[string]SettingDefinition{"rules": {Kind: tc.kind}}
		if err := validateSettingDeclarations(decl); err != nil {
			t.Fatal(err)
		}
		v, err := jsonutil.ParseValue([]byte(tc.raw))
		if err != nil {
			t.Fatal(err)
		}
		if err = validateSetting(decl, "rules", v); (err == nil) != tc.valid {
			t.Errorf("%s %s -> %v", tc.kind, tc.raw, err)
		}
	}
}

func TestProtectedRuleSectionsFollowAvailableFamilies(t *testing.T) {
	for _, tc := range []struct {
		kind, path string
		valid      bool
	}{
		{"visibilityRule", "/settings/rules/visible", true}, {"visibilityRule", "/settings/rules/editable", false},
		{"fieldRules", "/settings/rules/editable", true}, {"fieldRules", "/settings/rules/required", true},
		{"fieldRules", "/settings/rules/validation", true}, {"fieldRules", "/settings/rules/validation/message", true},
		{"fieldRules", "/settings/rules/validation/invalidWhen", true}, {"fieldRules", "/settings/rules/validation/onEnter", true},
		{"fieldRules", "/settings/rules/validation/relatedObject", true}, {"fieldRules", "/settings/rules/validation/filter", false},
	} {
		ft := FieldType{Settings: map[string]SettingDefinition{"rules": {Kind: tc.kind}}}
		if got := validProperty("field", ft, pointerParts(tc.path)); got != tc.valid {
			t.Errorf("%s %s: %v", tc.kind, tc.path, got)
		}
	}
}
func TestFieldKeyIsDiscoverableWithoutBeingWritable(t *testing.T) {
	f := sourceFactory()
	d, err := readDefinitions(f, sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"title":{"type":"text"}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	c := Catalog{definitions: d.Definitions}
	if got := c.FieldSetting("Example", "title", "/key"); got != (SettingAccess{Visible: true}) {
		t.Fatalf("key: %+v", got)
	}
	if _, err := readDefinitions(f, sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"title":{"type":"text","key":"shadow"}}}`})); err == nil {
		t.Fatal("a second field key was accepted")
	}
	p := c.definitions.Protection["field-types/text"]
	p.Settings = map[string]SettingAccess{"/key": {Visible: false, Editable: true}}
	c.definitions.Protection["field-types/text"] = p
	if got := c.FieldSetting("Example", "title", "/key"); got != (SettingAccess{}) {
		t.Fatalf("type could not hide key or granted a rename: %+v", got)
	}
	p.Settings["/key"] = SettingAccess{Visible: true, Editable: true}
	obj := c.definitions.Protection["objects/Example"]
	obj.Fields["title"].Settings["/key"] = SettingAccess{Visible: false, Editable: true}
	if got := c.FieldSetting("Example", "title", "/key"); got != (SettingAccess{}) {
		t.Fatalf("local restriction ignored: %+v", got)
	}

}
func TestNullDefaultIsAValueOnlyForAnEditableFieldDefault(t *testing.T) {
	f := sourceFactory()
	f["definition/field-types/text.json"] = &fstest.MapFile{Data: []byte(`{"settings":{"defaultValue":{"kind":"text"}},"attributes":[{"role":"value","kind":"text","storage":"column","suffix":""}]}`)}
	f["definition/objects/User.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"email":{"type":"text","settings":{"defaultValue":"before"}}}}`)}
	f["protection/objects/User.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"fields":{"email":{"visible":true,"open":true,"settings":{"/settings/defaultValue":{"visible":true,"editable":true}}}}}`)}
	patch := sourceFiles(map[string]string{"definition/objects/User.json": `{"fields":{"email":{"settings":{"defaultValue":null}}}}`})
	d, err := readDefinitions(f, patch)
	if err != nil {
		t.Fatal(err)
	}
	if got := d.Objects["User"].Fields["email"].Settings["defaultValue"]; string(got) != "null" {
		t.Fatalf("null default: %s", got)
	}
	f["protection/objects/User.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true}`)}
	if d, err := readDefinitions(f, patch); err != nil || string(d.Objects["User"].Fields["email"].Settings["defaultValue"]) != `"before"` {
		t.Fatal("null bypassed protected default", err)
	}
}

func TestDeclaredNullDefaultSurvivesPublication(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"title":{"type":"short_text","settings":{"defaultValue":null}}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(c.Definitions().Objects["Example"].Fields["title"].Settings["defaultValue"]); got != "null" {
		t.Fatalf("lost null during publication: %s", got)
	}
}
