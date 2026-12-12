package schema

import (
	"encoding/json"
	"testing"

	"mpcrm/internal/core/metadata"
)

func TestSharedOptionTransitionsRetainStoredKeys(t *testing.T) {
	catalog := func(items string) map[string]json.RawMessage {
		return map[string]json.RawMessage{"optionCatalogs": json.RawMessage(`{"catalog":` + items + `}`)}
	}
	old := catalog(`["open","closed"]`)
	for _, pair := range []struct {
		list    string
		allowed bool
	}{
		{`["closed",{"key":"open","active":false},"later"]`, true},
		{`["open"]`, false},
		{`["open",{"key":"closed","id":"new"}]`, false},
	} {
		if err := stableSettings("Deal", "", old, catalog(pair.list), nil); (err == nil) != pair.allowed {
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
	catalogs := func(raw string) map[string]json.RawMessage {
		return map[string]json.RawMessage{"optionCatalogs": json.RawMessage(raw)}
	}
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
		if err := stableSettings("Deal", "", old, catalogs(tc.next), nil); (err == nil) != tc.allowed {
			t.Errorf("%s: %v", tc.next, err)
		}
	}
}
