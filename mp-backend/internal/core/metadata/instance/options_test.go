package instance

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/resources"
)

func TestSharedPriorityPublication(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	actor := access.Principal{SubjectID: records.NewID()}
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, base string, p access.Principal, _ ...metadata.RetypeConfirmation) error {
		if base != f.accepted || p.SubjectID != actor.SubjectID {
			t.Fatal("wrong publication authority")
		}
		old, _ := json.Marshal(f.service.Snapshot().Definitions())
		after, _ := json.Marshal(next.Definitions())
		if err := schema.CheckTransition(old, after); err != nil {
			return err
		}
		f.accepted = next.Digest()
		return nil
	}
	id := metadata.FieldCatalogID("Task", "priority")
	list := f.service.Snapshot().ManagerView().OptionCatalogs[id]
	if list.ReadOnly || list.FactoryObject != "Task" || list.FactoryField != "priority" || !list.HasActiveOption("normal") {
		t.Fatal("missing editable factory priority", list)
	}
	objects := map[string]json.RawMessage{"Deal": json.RawMessage(`{"settings":{"priorityEnabled":true,"priorityField":"rank"},"fields":{
		"rank":{"type":"enum","settings":{"defaultValue":"normal","optionSource":{"kind":"catalog","catalogId":"` + id + `"}}}}}`)}
	revision, err := f.service.SubmitAs(ctx, actor, f.base, objects)
	if err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{`[]`, `["high"]`, `[{"key":"normal","label":"Normal","active":false}]`} {
		if _, err := f.service.PreviewObjectCatalogs(ctx, revision, objects, map[string]json.RawMessage{id: json.RawMessage(invalid)}); err == nil {
			t.Fatal("accepted missing or disabled default")
		}
	}
	options := map[string]json.RawMessage{id: json.RawMessage(`["normal",{"key":"soon","label":"Soon","icon":"flag-filled","color":"amber"}]`)}
	next, err := f.service.PreviewObjectCatalogs(ctx, revision, objects, options)
	if err != nil || f.service.Snapshot().Digest() != revision || !next.ManagerView().OptionCatalogs[id].MultiUse {
		t.Fatal("priority preview", err)
	}
	revision, err = f.service.SubmitObjectCatalogsAs(ctx, actor, revision, objects, options)
	if err != nil || revision != next.Digest() {
		t.Fatal("priority submission", err)
	}
	changed := list.OptionCatalog
	changed.Name = "Changed"
	raw, _ := json.Marshal(changed)
	if _, err := f.service.SubmitCatalogAs(ctx, actor, revision, id, raw); !errors.Is(err, metadata.ErrChangeForbidden) {
		t.Fatal("renaming the priority catalog accepted", err)
	}
	changed = list.OptionCatalog
	changed.Options = json.RawMessage(`["normal","later"]`)
	raw, _ = json.Marshal(changed)
	revision, err = f.service.SubmitCatalogAs(ctx, actor, revision, id, raw)
	if err != nil {
		t.Fatal(err)
	}
	current, err := metadata.Load(resources.Factory(), os.DirFS(f.files.directory))
	if err != nil || current.Digest() != revision || current.PriorityField("Deal") != "rank" {
		t.Fatal("priority settings did not survive reload", err)
	}
	defaults, err := records.CompileDefaults(current)
	if err != nil {
		t.Fatal(err)
	}
	for object, field := range map[string]string{"Task": "priority", "Deal": "rank"} {
		f, _, ok := current.RecordField(object, field)
		if !ok || current.OptionSource(object, field) != id || string(f.Settings["options"]) != `["normal","later"]` {
			t.Fatal("missing priority options", object, field)
		}
		if !slices.ContainsFunc(defaults[object], func(item records.FieldDefault) bool { return item.Columns[field] == "normal" }) {
			t.Fatal("missing default", object, field)
		}
	}
}

func TestCardOptionAndFieldPublication(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	ctx := t.Context()
	actor := access.Principal{SubjectID: records.NewID()}
	denied := false
	accept := func(next *metadata.Catalog) error {
		if denied {
			return records.ErrForbidden
		}
		old, err := json.Marshal(f.service.Snapshot().Definitions())
		if err != nil {
			return err
		}
		after, err := json.Marshal(next.Definitions())
		if err != nil {
			return err
		}
		if err = schema.CheckTransition(old, after); err != nil {
			return err
		}
		f.accepted = next.Digest()
		return nil
	}
	f.db.PublishObjectDefinitions = func(_ context.Context, next *metadata.Catalog, base string, p access.Principal, _ ...metadata.RetypeConfirmation) error {
		if base != f.accepted || p.SubjectID != actor.SubjectID {
			t.Fatal("wrong publication authority")
		}
		return accept(next)
	}
	f.db.PublishFieldOption = func(_ context.Context, next *metadata.Catalog, base string, p access.Principal, input records.OptionRequest) error {
		prior := f.service.Snapshot()
		addition, err := records.PrepareOption(prior, input)
		if base != prior.Digest() || p.SubjectID != actor.SubjectID || err != nil || !next.OnlyCatalogOptionsChanged(prior, addition.CatalogID, addition.Options) {
			t.Fatal("more than one edit published", err)
		}
		return accept(next)
	}
	const object = "Inquiry"
	const field = "source"
	doc := json.RawMessage(`{"fields":{"source":{"type":"enum","settings":{"label":"Source","allowCustomOptions":true,"options":["web",{"key":"pochta","label":"Legacy","active":false}]}},"other":{"type":"multi_enum","settings":{"options":["a"]}}}}`)
	base, err := f.service.SubmitAs(ctx, actor, f.base, map[string]json.RawMessage{object: doc})
	if err != nil {
		t.Fatal(err)
	}
	input := records.OptionRequest{Source: records.QuerySource{Object: object, ID: records.NewID()}, Field: field, Label: " Почта ", Locale: "ru"}
	id := metadata.FieldCatalogID(object, field)
	denied = true
	if _, err = f.service.CreateOption(ctx, actor, base, input); !errors.Is(err, records.ErrForbidden) || f.service.Snapshot().Digest() != base {
		t.Fatal(err)
	}
	f.checkJournal(t, false)
	denied = false
	added, err := f.service.CreateOption(ctx, actor, base, input)
	if err != nil || added.CatalogID != id || added.Key != "pochta_2" || added.Revision == base || added.Revision != f.accepted {
		t.Fatal(added, err)
	}
	var items []json.RawMessage
	var item records.TagOption
	if json.Unmarshal(added.Options, &items) != nil || len(items) != 3 || json.Unmarshal(items[2], &item) != nil || item.Labels["ru"] != "Почта" || len(item.Labels) != 1 || item.Label != "Почта" || !item.Active {
		t.Fatal(string(added.Options))
	}
	if _, err = f.service.CreateOption(ctx, actor, base, input); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal(err)
	}
	denied = true
	reused, err := f.service.CreateOption(ctx, actor, added.Revision, input)
	if err != nil || reused.Key != added.Key || reused.Revision != added.Revision {
		t.Fatal("repeated label published again", err)
	}
	inactive := input
	inactive.Label = "Legacy"
	if _, err = f.service.CreateOption(ctx, actor, added.Revision, inactive); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("inactive label reused", err)
	}
	for _, field := range []string{"tags", "other", "unknown"} {
		blocked := input
		blocked.Field = field
		if _, err = f.service.CreateOption(ctx, actor, added.Revision, blocked); !errors.Is(err, records.ErrForbidden) {
			t.Fatal(field, err)
		}
	}
	edits := map[string]json.RawMessage{id: json.RawMessage(`["web","OtherChoice"]`)}
	otherID := metadata.FieldCatalogID(object, "other")
	objects := map[string]json.RawMessage{object: json.RawMessage(`{"fields":{
  "source":{"type":"enum","settings":{"label":"Lead channel","allowCustomOptions":true,"optionSource":{"kind":"catalog","catalogId":"` + id + `"}}},
  "other":{"type":"multi_enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + otherID + `"}}}
 }}`)}
	next, err := f.service.PreviewObjectCatalogs(ctx, added.Revision, objects, edits)
	if err != nil {
		t.Fatal(err)
	}
	list := next.Definitions().OptionCatalogs[id]
	if list.Name != "Inquiry · Source" || list.Key != "inquirySource" || string(list.Options) != string(edits[id]) || f.service.Snapshot().Digest() != added.Revision {
		t.Fatal(list)
	}
	if next.OnlyCatalogOptionsChanged(f.service.Snapshot(), id, list.Options) {
		t.Fatal("field edits admitted under card authority")
	}
	if _, err = f.service.SubmitObjectCatalogsAs(ctx, actor, added.Revision, objects, edits); !errors.Is(err, records.ErrForbidden) || f.service.Snapshot().Digest() != added.Revision {
		t.Fatal("field change survived rejected list write", err)
	}
	f.checkJournal(t, false)
	unrelated := map[string]json.RawMessage{metadata.FieldCatalogID(object, "other"): edits[id]}
	if _, err = f.service.PreviewObjectCatalogs(ctx, added.Revision, map[string]json.RawMessage{"Lead": f.documents["Lead"]}, unrelated); !errors.Is(err, metadata.ErrChangeForbidden) {
		t.Fatal("unrelated list", err)
	}
	denied = false
	revision, err := f.service.SubmitObjectCatalogsAs(ctx, actor, added.Revision, objects, edits)
	if err != nil || revision != next.Digest() || revision != f.accepted || f.service.Snapshot().OptionSource(object, field) != id {
		t.Fatal("split publication", err)
	}
	f.checkJournal(t, false)
}
