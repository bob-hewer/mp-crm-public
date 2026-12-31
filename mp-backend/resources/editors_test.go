package resources_test

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

// Every editable property returned by the real manager needs a control,
// a submitter and a runtime consumer. Test both shipped and instance objects.
// The catalog supplies allowed properties, so a new declaration fails here
// even when no object has explicitly configured the new value yet.
func TestSettingsEditorInventory(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Example.json": {Data: []byte(`{"fields":{"note":{"type":"short_text"}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	type binding struct {
		Scope, Editor, Save, Consumer string
		Properties                    []string
	}
	data, err := os.ReadFile("testdata/editor-inventory.json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []binding
	if err := json.Unmarshal(data, &rows); err != nil {
		t.Fatal(err)
	}
	inventory := map[string]binding{}
	for _, row := range rows {
		if row.Editor == "" || row.Save == "" || len(row.Properties) == 0 {
			t.Fatalf("incomplete editor: %+v", row)
		}
		if _, err := os.Stat("../internal/" + row.Consumer); err != nil {
			t.Fatal(err)
		}
		for _, key := range row.Properties {
			if !strings.HasPrefix(key, "/") {
				key = "/settings/" + key
			}
			address := row.Scope + key
			if _, exists := inventory[address]; exists {
				t.Fatalf("duplicate editor for %s", address)
			}
			inventory[address] = row
		}
	}
	check := func(scope string, properties []metadata.ManagerProperty) {
		for _, p := range properties {
			if p.Editable && inventory[scope+p.Path].Editor == "" {
				t.Errorf("missing editor for %s%s", scope, p.Path)
			}
		}
	}
	view := c.ManagerView()
	for _, obj := range view.Objects {
		check("object", obj.Properties)
		for _, field := range obj.Fields {
			check("field", field.Properties)
		}
	}
	for _, typ := range view.FieldTypes {
		check("field", typ.Properties)
	}
}
