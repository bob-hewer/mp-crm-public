package metadata

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func compilerSettingDefs() Definitions {
	defs := compilerDefinitions()
	f := defs.FieldTypes["short_text"]
	minimum := int64(1)
	f.Settings = map[string]SettingDefinition{"label": {Kind: "text"}, "maxLength": {Kind: "integer", Minimum: &minimum}, "required": {Kind: "boolean"}, "mode": {Kind: "text", Choices: []string{"short", "long"}}, "options": {Kind: "textList"}}
	defs.FieldTypes["short_text"] = f
	return defs
}

func TestCompilerFieldReportsUnsetAvailableSettings(t *testing.T) {
	defs := compilerSettingDefs()
	values := defs.Objects["Ticket"].Fields["subject"].Settings
	values["maxLength"] = json.RawMessage("50")
	values["options"] = json.RawMessage(`["low","high"]`)
	values["mode"] = json.RawMessage(`"long"`)
	c := mustCompile(t, defs)
	if _, ok := c.AvailableSettings("Missing", "subject"); ok {
		t.Fatal("missing object has settings")
	}
	if _, ok := c.AvailableSettings("Ticket", "bad"); ok {
		t.Fatal("missing field has settings")
	}
	settings, ok := c.AvailableSettings("Ticket", "subject")
	if !ok || len(settings) != 5 || settings["required"].Kind != "boolean" || string(c.Definitions().Objects["Ticket"].Fields["subject"].Settings["options"]) != `["low","high"]` {
		t.Fatalf("available settings or value changed: %#v", settings)
	}
	delete(settings, "label")
	settings["mode"].Choices[0] = "changed"
	*settings["maxLength"].Minimum = 42
	defs.FieldTypes["short_text"].Settings["mode"].Choices[0] = "broken"
	*defs.FieldTypes["short_text"].Settings["maxLength"].Minimum = 73
	saved, ok := c.AvailableSettings("Ticket", "subject")
	if !ok || len(saved) != 5 || !slices.Equal(saved["mode"].Choices, []string{"short", "long"}) || *saved["maxLength"].Minimum != 1 {
		t.Fatalf("settings leaked from snapshot: %#v", saved)
	}
	clone := c.Definitions()
	clone.FieldTypes["short_text"].Settings["mode"].Choices[1] = "broken"
	delete(clone.FieldTypes["short_text"].Settings, "options")
	if got := c.Definitions().FieldTypes["short_text"].Settings; len(got) != 5 || got["mode"].Choices[1] != "long" {
		t.Fatal("Definitions leaked setting declarations")
	}
}

func TestCompilerChecksSettingDeclarationsAndValues(t *testing.T) {
	for name, raw := range map[string]string{
		"unknown": `true`, "label": `null`, "required": `"false"`, "mode": `"bad"`,
		"maxLength": `0`, "options": `["once","once"]`,
	} {
		t.Run(name, func(t *testing.T) {
			defs := compilerSettingDefs()
			defs.Objects["Ticket"].Fields["subject"].Settings[name] = json.RawMessage(raw)
			if _, err := Compile(defs); err == nil || !strings.Contains(err.Error(), name) {
				t.Fatalf("bad value for %s accepted: %v", name, err)
			}
		})
	}
	for _, raw := range []string{"1.5", "9223372036854775808", `"4"`} {
		defs := compilerSettingDefs()
		defs.Objects["Ticket"].Fields["subject"].Settings["maxLength"] = json.RawMessage(raw)
		if _, err := Compile(defs); err == nil {
			t.Errorf("accepted maxLength %s", raw)
		}
	}
	for name, decl := range map[string]SettingDefinition{
		"invalid-key":    {Kind: "boolean"},
		"unsupported":    {Kind: "invalid"},
		"nonTextChoices": {Kind: "integer", Choices: []string{"1"}},
		"duplicates":     {Kind: "text", Choices: []string{"a", "a"}},
		"emptyChoice":    {Kind: "text", Choices: []string{""}},
		"nonIntegerMin":  {Kind: "boolean", Minimum: new(int64)},
		"unique":         {Kind: "text"},
	} {
		t.Run(name, func(t *testing.T) {
			defs := compilerSettingDefs()
			defs.FieldTypes["short_text"].Settings[name] = decl
			if _, err := Compile(defs); err == nil || !strings.Contains(err.Error(), name) {
				t.Fatalf("invalid setting declaration accepted: %v", err)
			}
		})
	}
}

func TestCompilerSettingDeclarationsAffectDigest(t *testing.T) {
	defs := compilerSettingDefs()
	initial := mustCompile(t, defs)
	defs.FieldTypes["short_text"].Settings["description"] = SettingDefinition{Kind: "text"}
	if initial.Digest() == mustCompile(t, defs).Digest() {
		t.Fatal("adding an available but unset setting did not change revision")
	}
}
