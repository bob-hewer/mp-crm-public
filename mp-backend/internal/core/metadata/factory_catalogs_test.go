package metadata

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

func TestFactoryOptionCatalogs(t *testing.T) {
	factory := resources.Factory()
	base, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	id := FieldCatalogID("Task", "status")
	if base.OptionSource("Task", "status") != id || !base.IsFactoryCatalog(id) {
		t.Fatal("missing fixed task catalog")
	}
	list := base.ManagerView().OptionCatalogs[id]
	if !list.ReadOnly || list.FactoryObject != "Task" || list.FactoryField != "status" || list.Key != "taskStatus" {
		t.Fatal("unprotected task status list", list)
	}
	f, _, ok := base.RecordField("Task", "status")
	var options []string
	if !ok || json.Unmarshal(f.Settings["options"], &options) != nil || !slices.Equal(options, []string{"open", "in_progress", "completed", "cancelled"}) {
		t.Fatal("changed the task status contract", string(f.Settings["options"]))
	}
	userType := base.OptionSource("User", "userType")
	if list := base.ManagerView().OptionCatalogs[userType]; !list.ReadOnly || list.FactoryField != "userType" {
		t.Fatal("missing factory user type list", list)
	}
	raw := json.RawMessage(`{"name":"Replacement","options":[]}`)
	if err = base.ValidateCatalogEdit(id, raw); !errors.Is(err, ErrChangeForbidden) {
		t.Fatal(err)
	}
	if _, err = LoadPublication(factory, nil, nil, nil, nil, nil, nil, nil, map[string]json.RawMessage{id: raw}); !errors.Is(err, ErrChangeForbidden) {
		t.Fatal(err)
	}
	if _, err = Load(factory, fstest.MapFS{CatalogDirectory + "/" + id + ".json": {Data: raw}}); !errors.Is(err, ErrChangeForbidden) {
		t.Fatal(err)
	}
	// Older installations may already have used a generated key. Preview and
	// restart must assign the identical suffix while retaining the factory UUID.
	const other = "11111111-1234-4123-a123-123456789012"
	conflict := json.RawMessage(`{"key":"taskStatus","name":"Existing","options":[]}`)
	proposed, err := LoadPublication(factory, nil, nil, nil, nil, nil, nil, nil, map[string]json.RawMessage{other: conflict})
	if err != nil {
		t.Fatal(err)
	}
	next, err := Load(factory, fstest.MapFS{CatalogDirectory + "/" + other + ".json": {Data: conflict}})
	if err != nil || next.Digest() != proposed.Digest() || next.ManagerView().OptionCatalogs[id].Key != "taskStatus2" {
		t.Fatal("unstable catalog key or digest", err)
	}
}

func TestHiddenFactoryCatalog(t *testing.T) {
	factory := factorySnapshot(t)
	factory["protection/objects/User.json"].Data = []byte(`{"visible":true,"objectUse":{"visible":true,"relatable":true},"fields":{"userType":{"visible":true,"settings":{"/key":{"visible":false}}}}}`)
	base, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	hidden := base.OptionSource("User", "userType")
	if _, shown := base.ManagerView().OptionCatalogs[hidden]; hidden == "" || shown {
		t.Fatal("hidden factory field disclosed")
	}
	alias := json.RawMessage(`{"fields":{"kind":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + hidden + `"}}}}}`)
	if _, err = LoadChanges(factory, nil, map[string]json.RawMessage{"Test": alias}, nil); !errors.Is(err, ErrChangeForbidden) {
		t.Fatal("hidden list exposed through a new field", err)
	}
}

func TestFactoryCatalogProtectionChanges(t *testing.T) {
	factory := factorySnapshot(t)
	base, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	id := base.OptionSource("Task", "priority")
	list := base.Definitions().OptionCatalogs[id]
	list.Options = json.RawMessage(`["normal","local"]`)
	raw, _ := json.Marshal(list)
	files := fstest.MapFS{CatalogDirectory + "/" + id + ".json": {Data: raw}}
	current, err := Load(factory, files)
	if err != nil || !current.Definitions().OptionCatalogs[id].HasActiveOption("local") {
		t.Fatal(err)
	}
	p := factory["protection/objects/Task.json"]
	var policy map[string]any
	if err := json.Unmarshal(p.Data, &policy); err != nil {
		t.Fatal(err)
	}
	fields := policy["fields"].(map[string]any)
	delete(fields["priority"].(map[string]any), "catalogEditable")
	fields["status"].(map[string]any)["catalogEditable"] = true
	p.Data, _ = json.Marshal(policy)
	next, err := Load(factory, files)
	if err != nil {
		t.Fatal(err)
	}
	if !next.ManagerView().OptionCatalogs[id].ReadOnly || next.Definitions().OptionCatalogs[id].HasActiveOption("local") || !errors.Is(next.ValidateCatalogEdit(id, raw), ErrChangeForbidden) {
		t.Fatal("ignored tightened policy")
	}
	status := base.OptionSource("Task", "status")
	raw, _ = json.Marshal(base.Definitions().OptionCatalogs[status])
	if next.ManagerView().OptionCatalogs[status].ReadOnly || next.ValidateCatalogEdit(status, raw) != nil {
		t.Fatal("catalog remained protected after opening")
	}
}
