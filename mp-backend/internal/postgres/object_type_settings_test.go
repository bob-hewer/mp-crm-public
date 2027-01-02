package postgres

import (
	"encoding/json"
	"errors"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

func TestObjectTypeCategoryStorage(t *testing.T) {
	f := schemaPlanFixture(t)
	ctx := t.Context()
	const catalog = `{"settings":{"objectType":"catalog"}}`
	f.saveArchive(t, catalog)
	source := f.catalog.Snapshot().OptionSource("Memo", "category")
	if source == "" {
		t.Fatal("missing category option source")
	}
	row, err := f.repo.Create(ctx, f.actor, "Memo", records.Change{Values: map[string]any{"name": "Message", "category": "office"}})
	if err != nil {
		t.Fatal(err)
	}
	view, err := f.repo.CreateView(ctx, f.actor, "Memo", records.ViewSpec{
		Name: "By category", Scope: records.PersonalView, Filter: json.RawMessage(`{"field":"category","op":"eq","value":"office"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	const basic = `{"settings":{"objectType":"basic"}}`
	_, err = f.catalog.SubmitAs(ctx, f.actor, f.catalog.Snapshot().Digest(), map[string]json.RawMessage{"Memo": json.RawMessage(basic)})
	if !errors.Is(err, metadata.ErrInvalidChange) || f.catalog.Snapshot().ObjectType("Memo") != metadata.CatalogObject {
		t.Fatal("active reference must block the switch", err)
	}
	if err := f.repo.DeleteView(ctx, f.actor, "Memo", view.ID, view.Version); err != nil {
		t.Fatal(err)
	}
	f.saveArchive(t, basic)
	f.launch(t)
	if f.catalog.Snapshot().ObjectType("Memo") != metadata.BasicObject {
		t.Fatal("basic type lost on restart")
	}
	f.saveArchive(t, catalog)
	got, err := f.repo.Get(ctx, f.actor, "Memo", row.ID)
	if err != nil || got.Values["category"] != "office" || source != f.catalog.Snapshot().OptionSource("Memo", "category") {
		t.Fatal("category changed after reactivation", got, err)
	}
}

func TestObjectTypeContactKeepsRelations(t *testing.T) {
	f := schemaPlanFixture(t)
	ctx := t.Context()
	const initial = `{"fields":{"email":{"type":"email"}}}`
	f.saveArchive(t, initial)
	_, err := f.catalog.Submit(ctx, f.catalog.Snapshot().Digest(), map[string]json.RawMessage{
		"Review": json.RawMessage(`{"fields":{"memo":{"type":"relation"}},"relations":{"memo":{"targets":["Memo"]}}}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, f.repo, f.actor, "Memo", map[string]any{"name": "Team", "email": "team@example.org"})
	link := fCreate(t, f.repo, f.actor, "Review", map[string]any{"name": "Reply", "memoId": row.ID})
	for _, kind := range []string{"contact", "basic", "contact"} {
		f.saveArchive(t, `{"settings":{"objectType":"`+kind+`"},"fields":{"email":{"type":"email"}}}`)
		cat := f.catalog.Snapshot()
		if cat.ObjectType("Memo") != metadata.ObjectType(kind) || !cat.ObjectUse("Memo").Filterable {
			t.Fatal("unexpected object type or filter access")
		}
		got, err := f.repo.Get(ctx, f.actor, "Memo", row.ID)
		if err != nil || got.Values["email"] != "team@example.org" {
			t.Fatal("contact value changed", got, err)
		}
		got, err = f.repo.Get(ctx, f.actor, "Review", link.ID)
		if err != nil || got.Values["memoId"] != row.ID {
			t.Fatal("contact link changed", got, err)
		}
	}
}

func TestSystemObjectViewScope(t *testing.T) {
	ctx := t.Context()
	repo, _, actor := aclRecordFixture(t, nil)
	for _, key := range []string{"Booking", "TaskBoard", "Task", "User"} {
		_, err := repo.CreateView(ctx, actor, key, records.ViewSpec{Name: "Custom", Scope: records.PersonalView})
		if !errors.Is(err, records.ErrInvalid) {
			t.Errorf("%s accepted a standalone view: %v", key, err)
		}
	}
}
