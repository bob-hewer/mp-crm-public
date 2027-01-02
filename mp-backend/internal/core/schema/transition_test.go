package schema

import (
	"encoding/json"
	"strconv"
	"testing"

	"mpcrm/internal/core/metadata"
)

func TestTransitionKeepsDeletedObjectKeysReserved(t *testing.T) {
	receipt := func(doc string) []byte {
		t.Helper()
		data, err := json.Marshal(loadCatalog(t, doc).Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	deleted := receipt(`{"settings":{"deleted":true}}`)
	for _, previous := range [][]byte{receipt(`{}`), receipt(`{"settings":{"archived":true}}`)} {
		if err := CheckTransition(previous, deleted); err != nil {
			t.Fatalf("logical deletion requires no storage migration: %v", err)
		}
		if issue, ok := metadata.ObjectChangeIssue(CheckTransition(deleted, previous)); !ok || issue.Object != "Payment" || issue.Code != "reserved_name" {
			t.Fatalf("restored a deleted object: %v", issue)
		}
	}
}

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

func TestMigrationRequiredIdentifiesAffectedProperty(t *testing.T) {
	receipt := func(doc string) []byte {
		t.Helper()
		data, err := json.Marshal(loadCatalog(t, doc).Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	const amount = `{"fields":{"amount":{"type":"integer"}}}`
	const links = `{"fields":{"links":{"type":"relation_many"},"items":{"type":"relation_many"}},"relations":{"links":{"targets":["Payment"]},"items":{"targets":["Payment"]}}}`
	for _, tc := range []struct{ before, after, field, path string }{
		{amount, `{"fields":{"amount":{"type":"decimal"}}}`, "amount", "/fields/amount/type"},
		{amount, `{}`, "amount", "/fields/amount"},
		{amount, `{"settings":{"color":"emerald"},"fields":{"amount":{"type":"decimal"}}}`, "amount", "/fields/amount/type"},
		{`{}`, `{"settings":{"color":"red","implicitName":true}}`, "", "/settings/implicitName"},
		{`{"settings":{"legacy/key~name":1}}`, `{}`, "", "/settings/legacy~1key~0name"},
		{`{"fields":{"stage":{"type":"enum","settings":{"options":["a","b"]}}}}`, `{"fields":{"stage":{"type":"enum","settings":{"options":["a"]}}}}`, "stage", "/fields/stage/settings/options"},
		{`{"fields":{"item":{"type":"parent"}},"relations":{"item":{"targets":["User","Payment"]}}}`, `{"fields":{"item":{"type":"parent"}},"relations":{"item":{"targets":["User"]}}}`, "item", "/relations/item/targets"},
		{links, `{"fields":{"links":{"type":"relation_many"},"items":{"type":"relation_many"}},"relations":{"links":{"targets":["Payment"]},"items":{"targets":["Payment"],"inverseOf":"links"}}}`, "items", "/relations/items/inverseOf"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			err := CheckTransition(receipt(tc.before), receipt(tc.after))
			issue, ok := metadata.ObjectChangeIssue(err)
			if !ok || issue.Object != "Payment" || issue.Field != tc.field || issue.Path != tc.path || issue.Code != "migration_required" {
				t.Fatalf("issue %+v, error %v", issue, err)
			}
		})
	}
}

func TestExistingObjectSettingsChangeWithoutRewritingValues(t *testing.T) {
	receipt := func(settings string) []byte {
		t.Helper()
		object := `{"settings":` + settings + `,"fields":{
			"stage":{"type":"enum","settings":{"options":["a","b"]}},
			"rank":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + metadata.FieldCatalogID("Task", "priority") + `"}}},
			"from":{"type":"datetime"},"until":{"type":"datetime"},"due":{"type":"date"},
			"seconds":{"type":"duration"},"allDay":{"type":"boolean"}
		}}`
		data, err := json.Marshal(loadCatalog(t, object).Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	initial := receipt(`{}`)
	for _, tc := range []struct{ name, settings string }{
		{"appearance", `{"color":"#12Ab4C","icon":"shopping-cart","label":"Payment","pluralLabel":"Payments",
			"description":"Customer payments","showNavigation":false,"translations":{"ru":{"label":"Платёж"}}}`},
		{"manual creation", `{"allowCreateManual":false}`},
		{"priority and history", `{"priorityEnabled":true,"priorityField":"rank","historyEnabled":false}`},
		{"column directions", `{"kanbanColumns":[{"field":"stage","key":"a","disabledTargets":["b"]}]}`},
		{"board", `{"kanbanEnabled":true,"kanbanField":"stage","kanbanColorColumns":true,
			"kanbanCreateInOptions":["a"],"kanbanTotalField":"stage","kanbanTotalOperation":"count"}`},
		{"calendar and tasks", `{"calendarEnabled":true,"tasksEnabled":true,"bookingEnabled":true,
			"scheduleStartField":"from","scheduleEndField":"until","scheduleDurationField":"seconds",
			"scheduleAllDayField":"allDay","taskDeadlineField":"due"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			configured := receipt(tc.settings)
			if err := CheckTransition(initial, configured); err != nil {
				t.Fatal(err)
			}
			if err := CheckTransition(configured, initial); err != nil {
				t.Fatal(err)
			}
		})
	}
	if err := CheckTransition(receipt(`{"color":"#12Ab4C"}`), receipt(`{"color":"emerald"}`)); err != nil {
		t.Fatal(err)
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
	receipt := func(settings string, unique bool) []byte {
		t.Helper()
		data, err := json.Marshal(loadCatalog(t, `{"settings":{"indexes":{"fields":[{"field":"note","unique":`+strconv.FormatBool(unique)+`}]}},"fields":{"note":{"type":"short_text","settings":`+settings+`}}}`).Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	empty := receipt(`{}`, false)
	configured := receipt(`{"presentation":{"copyable":false},"rules":{"visible":[{}],"validation":{"invalidWhen":[{}],"message":"Check note"}},"defaultValue":"hello","query":{"filter":true},"required":true,"maxLength":80}`, true)
	if err := CheckTransition(empty, configured); err != nil {
		t.Fatal(err)
	}
	if err := CheckTransition(configured, empty); err != nil {
		t.Fatal(err)
	}
}

func TestMembershipUpgradeRefusesToAdoptBusinessObjects(t *testing.T) {
	current := loadCatalog(t, "")
	next, err := json.Marshal(current.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	for _, collision := range []string{"", "Role", "Group"} {
		t.Run("previous-"+collision, func(t *testing.T) {
			old := current.Definitions()
			user := old.Objects["User"]
			for _, field := range []string{"roles", "groups"} {
				delete(user.Fields, field)
				delete(user.Relations, field)
				delete(old.Protection["objects/User"].Fields, field)
			}
			for _, object := range []string{"Role", "Group"} {
				if object == collision {
					// Even a prior business object containing only a name and a users
					// relation can be physically compatible with these factory tables.
					for _, field := range []string{"roles", "groups"} {
						delete(old.Objects[object].Fields, field)
						delete(old.Objects[object].Relations, field)
					}
				} else {
					delete(old.Objects, object)
				}
				delete(old.Protection, "objects/"+object)
			}
			previous, err := json.Marshal(old)
			if err != nil {
				t.Fatal(err)
			}
			err = CheckTransition(previous, next)
			if collision == "" && err != nil || collision != "" && err == nil {
				t.Fatalf("previous object %q: %v", collision, err)
			}
		})
	}
}

func TestTransitionRetiresOnlyCreationLockChoice(t *testing.T) {
	next := loadCatalog(t, `{"fields":{"cost":{"type":"currency","settings":{"editability":"read_only_after_create"}}}}`).Definitions()
	after, _ := json.Marshal(next)
	for _, typ := range []string{"currency", "relation"} {
		settings := next.FieldTypes[typ].Settings
		old := settings["editability"]
		old.Choices = append(old.Choices, "read_only_after_create")
		settings["editability"] = old
	}
	for _, pair := range [][2]string{{"Role", "key"}, {"Payment", "cost"}} {
		settings := next.Objects[pair[0]].Fields[pair[1]].Settings
		delete(settings, "rules")
		settings["editability"] = json.RawMessage(`"read_only_after_create"`)
	}
	before, _ := json.Marshal(next)
	if err := CheckTransition(before, after); err != nil {
		t.Fatal(err)
	}
	if err := CheckTransition(after, before); err == nil {
		t.Fatal("restoring a retired declaration is not a migration")
	}
	bad := next.FieldTypes["currency"].Settings["editability"]
	bad.Choices[0] = "unexpected"
	next.FieldTypes["currency"].Settings["editability"] = bad
	before, _ = json.Marshal(next)
	if err := CheckTransition(before, after); err == nil {
		t.Fatal("unrelated choice change accepted")
	}
}

func TestTransitionMigratesCreationSwitches(t *testing.T) {
	current := loadCatalog(t, `{"settings":{"allowCreateManual":false},"fields":{"party":{"type":"parent","settings":{"allowCreateRelation":true}}},"relations":{"party":{"targets":["User","Payment"]}}}`).Definitions()
	next, err := json.Marshal(current)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"relation", "relation_many", "parent", "parent_many"} {
		settings := current.FieldTypes[key].Settings
		settings["allowCreate"] = settings["allowCreateRelation"]
		delete(settings, "allowCreateRelation")
		if key == "parent" || key == "parent_many" {
			settings["disabledCreateTargets"] = metadata.SettingDefinition{Kind: "textList"}
		}
	}
	obj := current.Objects["Payment"]
	obj.Settings["allowManualCreate"] = obj.Settings["allowCreateManual"]
	delete(obj.Settings, "allowCreateManual")
	props := obj.Fields["party"].Settings
	props["allowCreate"] = props["allowCreateRelation"]
	delete(props, "allowCreateRelation")
	props["disabledCreateTargets"] = json.RawMessage(`["User"]`)
	check := func() error {
		t.Helper()
		before, err := json.Marshal(current)
		if err != nil {
			t.Fatal(err)
		}
		return CheckTransition(before, next)
	}
	if err := check(); err != nil {
		t.Fatal(err)
	}
	current.FieldTypes["parent"].Settings["disabledCreateTargets"] = metadata.SettingDefinition{Kind: "text"}
	if check() == nil {
		t.Fatal("accepted an unknown exclusion declaration")
	}
}

func TestTransitionProtectsGeneratedLinks(t *testing.T) {
	receipt := func(settings string) []byte {
		t.Helper()
		data, err := json.Marshal(loadCatalog(t, `{"settings":{`+settings+`},"fields":{"team":{"type":"relation_many"}},"relations":{"team":{"targets":["User"]}}}`).Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	manual, generated := receipt(""), receipt(`"teamEnabled":true`)
	if CheckTransition(manual, generated) == nil || CheckTransition(generated, manual) == nil {
		t.Fatal("import reinterpreted an existing field")
	}
}
