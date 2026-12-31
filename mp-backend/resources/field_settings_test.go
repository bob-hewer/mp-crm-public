package resources_test

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestFactoryDeclaresRecordEditabilityAndOptionLists(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Case.json": {Data: []byte(`{"fields":{"stage":{"type":"enum","settings":{"editability":"read_only_after_create","options":["new","closed"]}}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	types := c.Definitions().FieldTypes
	for _, kind := range []string{"short_text", "long_text", "rich_text", "string_array", "email", "multi_email", "phone", "multi_phone", "url", "multi_url", "integer", "decimal", "currency", "boolean", "date", "datetime", "duration", "enum", "multi_enum", "image", "attachments", "relation", "relation_many", "uuid", "auto_number", "expression", "lookup", "rollup", "parent", "parent_many"} {
		choices := []string{"editable", "read_only", "api_only"}
		switch kind {
		case "uuid", "auto_number", "expression", "lookup", "rollup":
			choices = []string{"read_only"}
		case "relation", "relation_many", "parent", "parent_many":
			choices = []string{"editable", "read_only"}
		}
		got := types[kind].Settings["editability"]
		if got.Kind != "text" || !slices.Equal(got.Choices, choices) {
			t.Errorf("%s editability: %+v", kind, got)
		}
		wantOptions := slices.Contains([]string{"short_text", "long_text", "url", "string_array", "enum", "multi_enum"}, kind)
		if got, ok := types[kind].Settings["options"]; ok != wantOptions || ok && got.Kind != "optionList" {
			t.Errorf("%s options: %+v (declared %t)", kind, got, ok)
		}
	}
	for _, key := range []string{"editability", "options"} {
		if a := c.FieldSetting("Case", "stage", "/settings/"+key); !a.Visible || !a.Editable {
			t.Errorf("custom field %s access: %+v", key, a)
		}
	}
	if a := c.FieldSetting("User", "name", "/settings/editability"); a.Visible || a.Editable {
		t.Errorf("closed User settings became available: %+v", a)
	}
}

func TestFactoryValidatesFieldSettings(t *testing.T) {
	for _, tc := range []struct {
		kind, raw string
		valid     bool
	}{
		{"boolean", `{"displayMode":"switch"}`, true}, {"boolean", `{"displayMode":"unknown"}`, false},
		{"date", `{"relativeDisplay":true}`, true}, {"datetime", `{"relativeDisplay":"yes"}`, false},
		{"phone", `{"displayFormat":"parentheses","minLength":1,"maxLength":20}`, true}, {"multi_phone", `{"displayFormat":"fax"}`, false},
		{"url", `{"options":["personal","work"]}`, true}, {"email", `{"options":["business"]}`, false},
		{"long_text", `{"preserveEmpty":true}`, true}, {"enum", `{"allowCustomOptions":true}`, true},
		{"uuid", `{"version":7,"editability":"read_only"}`, true}, {"uuid", `{"version":2}`, false}, {"uuid", `{"editability":"editable"}`, false},
		{"auto_number", `{"digits":19,"start":9007199254740991}`, true}, {"auto_number", `{"digits":20}`, false}, {"auto_number", `{"start":9007199254740992}`, false},
		{"multi_enum", `{"minItems":-1}`, false}, {"multi_url", `{"maxItems":1001}`, false}, {"multi_email", `{"minLength":"4"}`, false},
		{"integer", `{"min":-2,"max":3,"precision":0}`, true}, {"integer", `{"min":"3","max":-2}`, false}, {"currency", `{"precision":13}`, false},
		{"currency", `{"defaultCurrency":"EUR"}`, true}, {"currency", `{"defaultCurrency":"eur"}`, false},
		{"duration", `{"min":-1}`, false}, {"duration", `{"max":315576000}`, true},
		{"relation", `{"allowCreateRelation":true,"editability":"api_only"}`, false}, {"relation", `{"allowCreateRelation":true,"editability":"read_only_after_create"}`, true},
	} {
		t.Run(tc.kind+"/"+tc.raw, func(t *testing.T) {
			edges := ""
			if tc.kind == "relation" {
				edges = `,"relations":{"example":{"targets":["User"]}}`
			}
			src := fmt.Sprintf(`{"fields":{"example":{"type":%q,"settings":%s}}%s}`, tc.kind, tc.raw, edges)
			_, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Sample.json": {Data: []byte(src)}})
			if (err == nil) != tc.valid {
				t.Fatalf("definition accepted=%t want %t (%v)", err == nil, tc.valid, err)
			}
		})
	}
}

func TestFactoryIntegerConstraintsAreValidatedAndDetached(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	d.FieldTypes["uuid"].Settings["version"].IntegerChoices[0] = 42
	*d.FieldTypes["auto_number"].Settings["digits"].Maximum = 99
	fresh := c.Definitions()
	if got := fresh.FieldTypes["uuid"].Settings["version"].IntegerChoices[0]; got != 1 {
		t.Fatal("catalog was mutated through integer choices", got)
	}
	if got := *fresh.FieldTypes["auto_number"].Settings["digits"].Maximum; got != 19 {
		t.Fatal("catalog was mutated through maximum", got)
	}

	upper := int64(2)
	for _, decl := range []metadata.SettingDefinition{
		{Kind: "text", Maximum: &upper},
		{Kind: "integer", IntegerChoices: []int64{1, 1}},
		{Kind: "integer", IntegerChoices: []int64{1, 3}, Maximum: &upper},
	} {
		d := c.Definitions()
		d.FieldTypes["uuid"].Settings["version"] = decl
		if _, err := metadata.Compile(d); err == nil {
			t.Errorf("accepted invalid constraint %+v", decl)
		}
	}
}

func TestFactoryDeclaresLegacySettingsByType(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	definitions := c.Definitions().FieldTypes
	groups := map[string]string{
		"short_text":    "minLength maxLength options optionSource formula pipelineRole",
		"long_text":     "minLength maxLength options optionSource formula preserveEmpty",
		"rich_text":     "defaultValue",
		"string_array":  "minItems maxItems options optionSource formula",
		"email":         "minLength maxLength formula",
		"multi_email":   "minLength maxLength minItems maxItems formula",
		"phone":         "minLength maxLength displayFormat defaultCountry formula",
		"multi_phone":   "minLength maxLength minItems maxItems displayFormat defaultCountry formula",
		"url":           "minLength maxLength options optionSource",
		"multi_url":     "minItems maxItems",
		"integer":       "min max precision format formula",
		"decimal":       "min max precision format formula",
		"currency":      "min max precision format currency formula",
		"boolean":       "displayMode nullable formula",
		"date":          "displayFormat relativeDisplay formula",
		"datetime":      "displayFormat relativeDisplay formula pipelineRole",
		"duration":      "min max formula pipelineRole",
		"enum":          "options optionSource optionRules allowCustomOptions formula pipelineRole pipelinePolicyRevision",
		"multi_enum":    "options optionSource optionRules allowCustomOptions minItems maxItems formula",
		"image":         "mode",
		"attachments":   "minItems maxItems",
		"relation":      "allowCreateRelation filters",
		"relation_many": "allowCreateRelation filters",
		"uuid":          "version",
		"auto_number":   "prefix suffix digits start",
		"expression":    "expressionTemplate",
		"lookup":        "calculation",
		"rollup":        "calculation",
		"parent":        "allowCreateRelation filters",
		"parent_many":   "allowCreateRelation filters",
	}
	for kind, keys := range groups {
		s := definitions[kind].Settings
		if _, ok := s["unique"]; ok {
			t.Errorf("%s exposes a field-level unique switch", kind)
		}
		for _, key := range strings.Fields("editability rules api query presentation archived deleted showInFeed hidden workflowService " + keys) {
			if _, ok := s[key]; !ok {
				t.Errorf("%s missing %s", kind, key)
			}
		}
		intrinsicReadOnly := slices.Contains([]string{"uuid", "auto_number", "expression", "lookup", "rollup"}, kind)
		if required := s["required"].Kind; (required == "boolean") != (!intrinsicReadOnly && kind != "image") {
			t.Errorf("%s required: %s", kind, required)
		}
		relational := definitions[kind].Relation != ""
		if got := s["defaultValue"].Kind; (got == "fieldDefault") != (!intrinsicReadOnly && !relational) {
			t.Errorf("%s defaultValue: %s", kind, got)
		}
		ruleKind := "fieldRules"
		if intrinsicReadOnly {
			ruleKind = "visibilityRule"
		}
		if got := s["rules"].Kind; got != ruleKind {
			t.Errorf("%s rules: %s", kind, got)
		}
		if s["presentation"].Kind != "fieldPresentation" {
			t.Errorf("%s has no copyable presentation setting", kind)
		}
	}
}

func TestFactoryConvertsCreationOnlyToPersistentStateCondition(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Case.json": {Data: []byte(`{"fields":{"memo":{"type":"short_text","settings":{"editability":"read_only_after_create","rules":{"editable":[{"field":"name","op":"isNull"}]}}}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{{"Role", "key"}, {"TaskBoard", "list"}, {"TaskBoard", "crmObject"}, {"Case", "memo"}} {
		f, _, _ := c.RecordField(pair[0], pair[1])
		if f.Settings["editability"] != nil || !strings.Contains(string(f.EditCondition()), `"$persisted"`) {
			t.Fatalf("%v: legacy mode or missing predicate: %s", pair, f.Settings)
		}
	}
}
