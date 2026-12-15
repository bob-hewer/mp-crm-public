package schema

import (
	"encoding/json"
	"reflect"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestFactoryCatalogUpgradePreservesStorage(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	// Reconstruct the previously published inline choice settings. The
	// original field keys, types, defaults and ACLs are unchanged.
	previous := c.Definitions()
	for object, doc := range previous.Objects {
		for field, f := range doc.Fields {
			id := c.OptionSource(object, field)
			if !c.IsFactoryCatalog(id) {
				continue
			}
			f.Settings["options"] = previous.OptionCatalogs[id].Options
			delete(f.Settings, "optionSource")
			delete(previous.OptionCatalogs, id)
		}
	}
	before, err := json.Marshal(previous)
	if err != nil {
		t.Fatal(err)
	}
	current := c.Definitions()
	after, err := json.Marshal(current)
	if err != nil {
		t.Fatal(err)
	}
	if reflect.DeepEqual(previous, current) {
		t.Fatal("missing factory choice fields")
	}
	if err = CheckTransition(before, after); err != nil {
		t.Fatal(err)
	}
	oldModel, err := project(c, previous)
	if err != nil {
		t.Fatal(err)
	}
	model, err := Project(c)
	if err != nil || !reflect.DeepEqual(model, oldModel) {
		t.Fatal("moving factory lists changed physical storage", err)
	}
	id := c.OptionSource("Task", "status")
	list := current.OptionCatalogs[id]
	list.Options = json.RawMessage(`["open"]`)
	current.OptionCatalogs[id] = list
	invalid, err := json.Marshal(current)
	if err != nil || CheckTransition(before, invalid) == nil {
		t.Fatal("lost task statuses accepted", err)
	}
}
