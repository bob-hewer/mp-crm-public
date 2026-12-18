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
			if object == "Task" && field == "priority" {
				// Pre-catalog tasks used four choices and had no default.
				f.Settings["options"] = json.RawMessage(`["low","normal","high","urgent"]`)
				delete(f.Settings, "defaultValue")
			}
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

func TestSystemFieldVisibilityPreservesStorage(t *testing.T) {
	c := loadCatalog(t, payment)
	previous := c.Definitions()
	priority := c.OptionSource("Task", "priority")
	list := previous.OptionCatalogs[priority]
	list.Options = json.RawMessage(`["low","normal","high","urgent"]`)
	previous.OptionCatalogs[priority] = list
	delete(previous.Objects["Task"].Fields["priority"].Settings, "defaultValue")
	for object, keys := range map[string][]string{
		"User": {"userType"},
		"Task": {"importedCompletedAt", "importedCrmRoot", "importedWorkflowStatus", "importedRollUpDueDate", "importedLocation", "importedLocationObject"},
	} {
		for _, key := range keys {
			previous.Objects[object].Fields[key].Settings["hidden"] = json.RawMessage("true")
			previous.Protection["objects/"+object].Fields[key] = metadata.ManagerProtection{}
		}
	}
	for _, key := range []string{"createdAt", "updatedAt", "createdBy", "updatedBy"} {
		delete(previous.Protection["field-types/"+key].Settings, "/key")
	}
	// Prior to the compound schedule these were individually displayed.
	fields := previous.Protection["objects/Task"].Fields
	for _, key := range []string{"start", "end", "allDay", "duration", "deadline"} {
		policy := fields[key]
		policy.Use = nil
		fields[key] = policy
	}
	for _, obj := range previous.Objects {
		obj.Fields["tags"].Settings["presentation"] = json.RawMessage(`{"list":false,"layoutEditor":false,"copyable":false}`)
	}
	before, err := json.Marshal(previous)
	if err != nil {
		t.Fatal(err)
	}
	after, err := json.Marshal(c.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	if err = CheckTransition(before, after); err != nil {
		t.Fatal(err)
	}
	old, err := project(c, previous)
	if err != nil {
		t.Fatal(err)
	}
	current, err := Project(c)
	if err != nil || !reflect.DeepEqual(old, current) {
		t.Fatal("field visibility changed physical storage", err)
	}
}
