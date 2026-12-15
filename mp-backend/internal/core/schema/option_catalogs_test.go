package schema

import (
	"encoding/json"
	"testing"

	"mpcrm/internal/core/metadata"
)

func catalogsWithOptions(t *testing.T, data string) metadata.Definitions {
	t.Helper()
	var lists map[string]json.RawMessage
	if err := json.Unmarshal([]byte(data), &lists); err != nil {
		t.Fatal(err)
	}
	d := metadata.Definitions{OptionCatalogs: map[string]metadata.OptionCatalog{}}
	for id, options := range lists {
		d.OptionCatalogs[id] = metadata.OptionCatalog{Name: id, Options: options}
	}
	return d
}

func TestSharedOptionTransitionsRetainStoredKeys(t *testing.T) {
	catalog := func(items string) metadata.Definitions { return catalogsWithOptions(t, `{"catalog":`+items+`}`) }
	old := catalog(`["open","closed"]`)
	for _, pair := range []struct {
		list    string
		allowed bool
	}{
		{`["closed",{"key":"open","active":false},"later"]`, true},
		{`["open"]`, false},
		{`["open",{"key":"closed","id":"new"}]`, false},
	} {
		if err := checkCatalogTransition(old, catalog(pair.list)); (err == nil) != pair.allowed {
			t.Errorf("%s: %v", pair.list, err)
		}
	}
	field := &metadata.FieldType{Settings: map[string]metadata.SettingDefinition{"optionSource": {Kind: "optionSource"}}}
	source := func(id string) map[string]json.RawMessage {
		return map[string]json.RawMessage{"optionSource": json.RawMessage(`{"kind":"catalog","catalogId":"` + id + `"}`)}
	}
	for _, next := range []map[string]json.RawMessage{source("other"), nil} {
		if err := stableSettings("Deal", "status", source("original"), next, field); err == nil {
			t.Error("allowed change of shared options")
		}
	}
}

func TestEmptySharedCatalogTransitions(t *testing.T) {
	catalogs := func(raw string) metadata.Definitions { return catalogsWithOptions(t, raw) }
	old := catalogs(`{"stage":[],"color":["red"]}`)
	for _, tc := range []struct {
		next    string
		allowed bool
	}{
		{`{"stage":["won"],"color":["red"]}`, true},
		{`{"stage":[],"color":["red"],"extra":[]}`, true},
		{`{"stage":[],"color":["red","blue"]}`, true},
		{`{"color":["red"]}`, false},
		{`{"stage":["won"],"color":[]}`, false},
	} {
		if err := checkCatalogTransition(old, catalogs(tc.next)); (err == nil) != tc.allowed {
			t.Errorf("%s: %v", tc.next, err)
		}
	}
}
