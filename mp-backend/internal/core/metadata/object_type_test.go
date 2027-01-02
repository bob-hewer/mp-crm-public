package metadata

import (
	"testing"

	"mpcrm/resources"
)

func TestObjectTypeOrigin(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Contact.json":  `{}`,
		"definition/objects/Contacts.json": `{"settings":{"objectType":"basic"}}`,
		"definition/objects/Lead.json":     `{"settings":{"label":"Контакт","tasksEnabled":true,"calendarEnabled":true}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]ObjectType{
		"Task": SystemObject, "PlanningResource": SystemObject, "User": SystemObject,
		"Contact": ContactObject, "Contacts": BasicObject, "Lead": BasicObject, "Unknown": "",
	} {
		if got := c.ObjectType(key); got != want {
			t.Errorf("%s type = %q, want %q", key, got, want)
		}
	}
}

func TestObjectTypeChoices(t *testing.T) {
	for _, value := range []string{"system", "event", "Contact"} {
		if _, err := Load(resources.Factory(), sourceFiles(map[string]string{
			"definition/objects/Lead.json": `{"settings":{"objectType":"` + value + `"}}`,
		})); err == nil {
			t.Errorf("accepted %q", value)
		}
	}
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Lead.json": "{}"}))
	if err != nil {
		t.Fatal(err)
	}
	for _, obj := range c.ManagerView().Objects {
		if obj.Key != "Lead" && obj.Key != "Task" {
			continue
		}
		found := false
		for _, p := range obj.Properties {
			if p.Path != "/settings/objectType" {
				continue
			}
			found = true
			if obj.Key == "Task" && (p.Editable || string(p.Value) != `"system"`) {
				t.Errorf("factory type: %+v", p)
			}
			if obj.Key == "Lead" && (!p.Editable || string(p.Value) != `"basic"` || p.Declaration == nil || len(p.Declaration.Choices) != 3) {
				t.Errorf("instance type: %+v", p)
			}
		}
		if !found {
			t.Errorf("missing type for %s", obj.Key)
		}
	}
}

func TestObjectTypeRejectsBrokenBindings(t *testing.T) {
	for _, doc := range []string{
		`{"settings":{"objectType":"catalog"}}`,
		`{"settings":{"catalogCategoryField":"category"},"fields":{"category":{"type":"enum","settings":{"archived":true}}}}`,
		`{"settings":{"objectType":"catalog","catalogCategoryField":"other"},"fields":{"category":{"type":"enum"}}}`,
		`{"settings":{"objectType":"catalog","catalogCategoryField":"category"},"fields":{"category":{"type":"short_text"}}}`,
		`{"settings":{"objectType":"basic","catalogCategoryField":"category"},"fields":{"category":{"type":"enum"}}}`,
	} {
		if _, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Lead.json": doc})); err == nil {
			t.Errorf("accepted inconsistent binding %s", doc)
		}
	}
}

func TestObjectTypeFactoryContact(t *testing.T) {
	factory := factorySnapshot(t)
	for path, file := range sourceFiles(map[string]string{
		"definition/objects/Contact.json": `{}`,
		"protection/objects/Contact.json": `{"visible":true,"open":true}`,
	}) {
		factory[path] = file
	}
	c, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.ObjectType("Contact") != ContactObject {
		t.Fatal("factory Contact lost its identity")
	}
}

func TestStandardLinkImports(t *testing.T) {
	for _, doc := range []string{
		`{"settings":{"contactTargets":["User"]}}`,
		`{"settings":{"contactEnabled":true,"contactTargets":["Person"]},"fields":{"contact":{"type":"parent"}},"relations":{"contact":{"targets":["Contact"]}}}`,
		`{"settings":{"teamEnabled":true},"fields":{"team":{"type":"relation_many"}},"relations":{"team":{"targets":["Group"]}}}`,
		`{"settings":{"teamEnabled":false},"fields":{"team":{"type":"relation_many"}},"relations":{"team":{"targets":["User"]}}}`,
	} {
		_, err := Load(resources.Factory(), sourceFiles(map[string]string{
			"definition/objects/Contact.json": `{}`,
			"definition/objects/Person.json":  `{"settings":{"objectType":"contact"}}`,
			"definition/objects/Deal.json":    doc,
		}))
		if err == nil {
			t.Errorf("accepted invalid standard link: %s", doc)
		}
	}
}
