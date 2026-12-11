package schema

import (
	"encoding/json"
	"testing"
)

func TestTransitionRejectsNewerAndReinterpretedDefinitions(t *testing.T) {
	c := loadCatalog(t, "")
	base, err := json.Marshal(c.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	var other map[string]any
	if err = json.Unmarshal(base, &other); err != nil {
		t.Fatal(err)
	}
	other["futureContract"] = true
	future, _ := json.Marshal(other)
	if CheckTransition(future, base) == nil {
		t.Fatal("newer metadata silently downgraded")
	}
	delete(other, "futureContract")
	obj := other["objects"].(map[string]any)["User"].(map[string]any)
	obj["settings"].(map[string]any)["lifecycle"] = "unknown"
	future, _ = json.Marshal(other)
	if CheckTransition(future, base) == nil {
		t.Fatal("unknown object setting silently removed")
	}
}

func TestExistingFieldSettingsChangeWithoutReinterpretingRecords(t *testing.T) {
	receipt := func(options, editability string) []byte {
		t.Helper()
		object := `{"fields":{"stage":{"type":"enum","settings":{"options":` + options + `,"editability":"` + editability + `"}}}}`
		data, err := json.Marshal(loadCatalog(t, object).Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	initial := receipt(`["open","closed"]`, "editable")
	extended := receipt(`["closed","open","pending"]`, "read_only")
	if err := CheckTransition(initial, extended); err != nil {
		t.Fatalf("adding a choice and changing editability must preserve prior values: %v", err)
	}
	if err := CheckTransition(extended, initial); err == nil {
		t.Fatal("removing a possible stored value needs an explicit conversion")
	}
}

func TestConfigureExistingFieldWithoutRewritingValues(t *testing.T) {
	receipt := func(settings string) []byte {
		t.Helper()
		data, err := json.Marshal(loadCatalog(t, `{"fields":{"note":{"type":"short_text","settings":`+settings+`}}}`).Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	empty := receipt(`{}`)
	configured := receipt(`{"presentation":{"copyable":false},"rules":{"visible":[{}],"validation":{"invalidWhen":[{}],"message":"Check note"}},"defaultValue":"hello","query":{"filter":true},"required":true,"unique":true,"maxLength":80}`)
	if err := CheckTransition(empty, configured); err != nil {
		t.Fatal(err)
	}
	if err := CheckTransition(configured, empty); err != nil {
		t.Fatal(err)
	}
}
