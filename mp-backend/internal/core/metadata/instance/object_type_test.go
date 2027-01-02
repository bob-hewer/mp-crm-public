package instance

import (
	"encoding/json"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

func TestCatalogObjectType(t *testing.T) {
	f := calendarFixture(t)
	change := func(kind string) *metadata.Catalog {
		t.Helper()
		docs := map[string]json.RawMessage{"Product": json.RawMessage(`{"settings":{"objectType":"` + kind + `","tasksEnabled":true}}`)}
		candidate, err := f.service.PreviewObjects(t.Context(), f.accepted, docs)
		if err != nil {
			t.Fatal(err)
		}
		rev, err := f.service.SubmitAs(t.Context(), access.Principal{}, f.accepted, docs)
		if err != nil || rev != candidate.Digest() {
			t.Fatal("publication differs from preview", err)
		}
		return f.service.Snapshot()
	}
	on := change("catalog")
	field, _, ok := on.RecordField("Product", "category")
	if !ok || field.Type != "enum" || on.ObjectType("Product") != metadata.CatalogObject || on.FieldSetting("Product", "category", "/type").Editable {
		t.Fatal("missing protected category", field)
	}
	off := change("basic")
	if field, _, ok := off.RecordField("Product", "category"); !ok || !field.Inactive() || off.CanPurge(metadata.PurgeTarget{Object: "Product", Field: "category"}) {
		t.Fatal("category must be retained")
	}
	if !off.TasksEnabled("Product") || off.TaskSchedule("Product") != on.TaskSchedule("Product") {
		t.Fatal("type changed task settings")
	}
	if change("catalog").Digest() != on.Digest() {
		t.Fatal("repeated switch changed the category definition")
	}
}

func TestCatalogCategoryCollision(t *testing.T) {
	f := calendarFixture(t)
	const doc = `{"fields":{"category":{"type":"enum","settings":{"options":["item"]}}}}`
	if _, err := f.service.Submit(t.Context(), f.accepted, map[string]json.RawMessage{"Product": json.RawMessage(doc)}); err != nil {
		t.Fatal(err)
	}
	_, err := f.service.PreviewObjects(t.Context(), f.accepted, map[string]json.RawMessage{"Product": json.RawMessage(`{"settings":{"objectType":"catalog"}}`)})
	if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Code != "reserved_name" || issue.Field != "category" {
		t.Fatalf("category collision: %+v (%v)", issue, err)
	}
}

func TestObjectTypeContactDoesNotCreateChannels(t *testing.T) {
	f := calendarFixture(t)
	doc := json.RawMessage(`{"settings":{"objectType":"contact"}}`)
	_, err := f.service.SubmitAs(t.Context(), access.Principal{}, f.accepted, map[string]json.RawMessage{"Company": doc, "Person": doc})
	if err != nil {
		t.Fatal(err)
	}
	c := f.service.Snapshot()
	for _, name := range []string{"Company", "Person"} {
		if c.ObjectType(name) != metadata.ContactObject || !c.ObjectUse(name).ManualRelationTarget {
			t.Fatalf("unexpected contact type or relation policy for %s", name)
		}
		for key, field := range c.Definitions().Objects[name].Fields {
			switch field.Type {
			case "contact", "multi_contact", "phone", "email", "url":
				t.Errorf("unexpected communication field %s.%s", name, key)
			}
		}
	}
}
