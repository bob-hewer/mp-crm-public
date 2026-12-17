package metadata

import (
	"encoding/json"

	"maps"
	"testing"

	"mpcrm/resources"
)

func TestFactoryPerTypeQueryAndRuleMembers(t *testing.T) {
	c, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		typ    string
		query  []string
		rules  []string
		linked bool
	}{
		{"short_text", []string{"filter", "sort", "search"}, []string{"visible", "required", "editable", "validation"}, false},
		{"enum", []string{"filter", "sort"}, []string{"visible", "required", "editable", "validation"}, false},
		{"multi_email", []string{"filter"}, []string{"visible", "required", "editable", "validation"}, false},
		{"relation", []string{"filter"}, []string{"visible", "required", "editable", "validation"}, true},
		{"parent_many", []string{"filter"}, []string{"visible", "required", "editable", "validation"}, true},
		{"rich_text", nil, []string{"visible", "required", "editable"}, false},
		{"multi_url", nil, []string{"visible", "required", "editable"}, false},
		{"string_array", nil, []string{"visible", "required", "editable"}, false},
		{"checklist", nil, []string{"visible", "required", "editable"}, false},
		{"image", nil, []string{"visible", "required", "editable"}, false},
		{"attachments", nil, []string{"visible", "required", "editable"}, false},
		{"expression", []string{"filter", "sort", "search"}, []string{"visible"}, false},
		{"lookup", []string{"filter", "sort"}, []string{"visible"}, false},
	} {
		t.Run(tc.typ, func(t *testing.T) {
			s, _ := c.AvailableTypeSettings(tc.typ)
			for name, want := range map[string][]string{"query": tc.query, "rules": tc.rules} {
				var have map[string]bool = map[string]bool{}
				for k := range s[name].Shape.Properties {
					have[k] = true
				}
				expected := map[string]bool{}
				for _, k := range want {
					expected[k] = true
				}
				if !maps.Equal(have, expected) {
					t.Errorf("%s: %v, want %v", name, have, expected)
				}
			}
			if v, ok := s["rules"].Shape.Properties["validation"]; ok {
				if _, found := v.Properties["onEnter"]; found != tc.linked {
					t.Fatal("wrong linked conditions")
				}
			}
		})
	}
	for _, f := range []string{`{"type":"enum","settings":{"query":{"search":true}}}`, `{"type":"rich_text","settings":{"rules":{"validation":{"message":"x","invalidWhen":[{}]}}}}`, `{"type":"short_text","settings":{"rules":{"validation":{"relatedObject":"User","message":"x","invalidWhen":[{}]}}}}`} {
		if _, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"subject":` + f + `}}`})); err == nil {
			t.Fatal("undeclared setting accepted", f)
		}
	}
	b, err := json.Marshal(c.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	d, err := DecodeDefinitions(b)
	if err != nil {
		t.Fatal(err)
	}
	again, err := Compile(d)
	if err != nil || again.Digest() != c.Digest() {
		t.Fatal("lost restricted members on receipt replay", err)
	}
}

func TestChecklistEditorSettings(t *testing.T) {
	catalog, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range catalog.ManagerView().FieldTypes {
		if field.Key != "checklist" {
			continue
		}
		if !field.InstanceOpen || field.Composition == nil || !field.Composition.Collection || field.Composition.Component != "checklist" {
			t.Fatal("missing checklist composition")
		}
		editable := map[string]bool{}
		for _, property := range field.Properties {
			editable[property.Path] = property.Editable
		}
		for _, key := range []string{"minItems", "maxItems", "required", "editability", "presentation", "defaultValue"} {
			if !editable["/settings/"+key] {
				t.Errorf("missing checklist setting %s", key)
			}
		}
		return
	}
	t.Fatal("checklist missing from the manager")
}

func TestSettingMemberValidationAndManagerDisclosure(t *testing.T) {
	for _, d := range []SettingDefinition{
		{Kind: "queryAccess", Members: []string{"/filter", "/filter"}},
		{Kind: "fieldRules", Members: []string{"/validation", "/validation/message"}},
		{Kind: "fieldRules", Members: []string{"/validation/message"}},
		{Kind: "fieldRules", Members: []string{"/visible/0"}},
		{Kind: "queryAccess", Members: []string{"/misspelled"}},
		{Kind: "text", Members: []string{}},
	} {
		if err := validateSettingDeclarations(map[string]SettingDefinition{"example": d}); err == nil {
			t.Fatal("bad property subset accepted", d)
		}
	}
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"stage":{"type":"enum"},"note":{"type":"rich_text"}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	if a := c.FieldSetting("Example", "stage", "/settings/query/search"); a != (SettingAccess{}) {
		t.Fatal("undeclared flag exposed", a)
	}
	for _, o := range c.ManagerView().Objects {
		if o.Key != "Example" {
			continue
		}
		for _, f := range o.Fields {
			for _, p := range f.Properties {
				if f.Key == "note" && p.Path == "/settings/query" {
					t.Fatal("empty group offered for editing")
				}
				if f.Key == "stage" && p.Path == "/settings/query" {
					if p.Declaration == nil || p.Declaration.Shape == nil || len(p.Declaration.Shape.Properties) != 2 {
						t.Fatal("wrong query controls", p)
					}
				}
			}
		}
	}
	d, _ := c.AvailableTypeSettings("enum")
	d["query"].Members[0] = "/search"
	again, _ := c.AvailableTypeSettings("enum")
	if again["query"].Members[0] == "/search" {
		t.Fatal("caller mutated available members")
	}
}

func TestEmptyFieldSettingsSupplyNoOverrides(t *testing.T) {
	if c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"private":{"type":"password_hash","settings":{}}}}`})); err != nil {
		t.Fatal(err)
	} else if _, _, ok := c.RecordField("Example", "private"); ok {
		t.Fatal("closed type was used")
	}
	if _, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"title":{"type":"short_text","settings":{}}}}`})); err != nil {
		t.Fatal(err)
	}
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"title":{"type":"short_text","settings":{"workflowService":{}}}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	if field, _, exists := c.RecordField("Example", "title"); !exists || field.Settings["workflowService"] != nil {
		t.Fatal("protected value was stored in field settings")
	}
}

func TestFactoryOmitsFixedPresentationAndAPIMembers(t *testing.T) {
	c, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"uuid", "auto_number", "expression"} {
		s, _ := c.AvailableTypeSettings(kind)
		if _, ok := s["api"].Shape.Properties["write"]; ok {
			t.Errorf("%s advertised write", kind)
		}
		if _, ok := s["presentation"].Shape.Properties["inlineEditable"]; ok {
			t.Errorf("%s advertised inline editing", kind)
		}
	}
	rich, _ := c.AvailableTypeSettings("rich_text")
	if _, ok := rich["presentation"].Shape.Properties["list"]; ok {
		t.Error("rich text advertised list presentation")
	}
}
