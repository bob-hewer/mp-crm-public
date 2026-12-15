package postgres

import (
	"encoding/json"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestObjectViewDefaultsMatchReadableFields(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Deal.json": {Data: []byte(`{"fields":{
			"phase":{"type":"enum","settings":{"options":["a","b"]}},
			"cost":{"type":"integer"},"from":{"type":"datetime"},"until":{"type":"datetime"}
		},"settings":{"tasksEnabled":true,"calendarEnabled":false,"scheduleStartField":"from","scheduleEndField":"until",
			"kanbanEnabled":false,"kanbanField":"phase","kanbanColorColumns":false,"kanbanCreateInOptions":["b"],
			"kanbanTotalField":"cost","kanbanTotalOperation":"sum"}}`)},
		"definition/objects/Legacy.json": {Data: []byte(`{}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	tx := &recordTx{recordModel: newRecordModel(catalog)}
	legacy := records.RecordSchema{Object: "Legacy"}
	tx.describeObjectViews(&legacy)
	if legacy.Views != nil {
		t.Fatal("automatic discovery changed for objects without view settings")
	}
	partial := records.RecordSchema{Object: "Deal", Fields: map[string]records.FieldDescription{"from": {}}}
	tx.describeObjectViews(&partial)
	p := partial.Views
	if p == nil || p.CalendarEnabled == nil || !*p.CalendarEnabled || p.ScheduleStartField != "from" || p.ScheduleEndField != "" ||
		p.KanbanEnabled == nil || *p.KanbanEnabled || p.KanbanField != "" || p.KanbanTotalField != "" || p.KanbanTotalOperation != "" || len(p.KanbanCreateInOptions) != 0 {
		t.Fatalf("unexpected restricted defaults: %+v", p)
	}
	full := records.RecordSchema{Object: "Deal", Fields: map[string]records.FieldDescription{
		"phase": {Settings: map[string]json.RawMessage{"options": json.RawMessage(`["a","b"]`)}}, "cost": {}, "from": {}, "until": {},
	}}
	tx.describeObjectViews(&full)
	v := full.Views
	if v == nil || v.ScheduleEndField != "until" || v.KanbanColorColumns == nil || *v.KanbanColorColumns ||
		v.KanbanTotalField != "cost" || v.KanbanTotalOperation != "sum" || !slices.Equal(v.KanbanCreateInOptions, []string{"b"}) {
		t.Fatalf("unexpected object defaults: %+v", v)
	}
	full.Fields["status"] = records.FieldDescription{Settings: map[string]json.RawMessage{"options": json.RawMessage(`["open"]`)}}
	full.Pipelines = []records.PipelineDescription{{Field: "status"}}
	tx.describeObjectViews(&full)
	v = full.Views
	if v.KanbanEnabled == nil || !*v.KanbanEnabled || v.KanbanField != "status" || len(v.KanbanCreateInOptions) != 0 {
		t.Fatalf("pipeline did not override the board: %+v", v)
	}
}

func TestRecordManagerCreationFromFactory(t *testing.T) {
	ctx := t.Context()
	f := publishedFactoryFixture(t)
	view, err := f.catalog.View(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"short_text", "enum", "image", "attachments"} {
		found := false
		for _, kind := range view.FieldTypes {
			if kind.Key == key && kind.InstanceOpen {
				found = true
			}
		}
		if !found {
			t.Fatalf("missing field type in manager: %s", key)
		}
	}
	// Match the browser's authored document. Generated title and audit
	// attributes must be usable immediately after the first publication.
	doc := map[string]json.RawMessage{"Deal": json.RawMessage(`{
		"settings":{"label":"Deal","pluralLabel":"Deals","icon":"shopping-cart","color":"#12AB34","translations":{"ru":{"label":"Сделка","pluralLabel":"Сделки","fields":{"approved":"Одобрено"}}},"pipeline":{"field":"phase",
			"stages":[{"key":"new","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
			"transitions":[{"from":"new","to":"won"},{"from":"new","to":"lost"},{"from":"won","to":"new"},{"from":"lost","to":"new"}]}},
		"fields":{
			"photo":{"type":"image","settings":{"label":"Photo","mode":"avatar"}},
			"files":{"type":"attachments","settings":{"label":"Files"}},
			"approved":{"type":"boolean","settings":{"label":"Approved","displayMode":"switch","presentation":{"list":false}}},
			"code":{"type":"short_text","settings":{"label":"Code","rules":{"required":[{"field":"approved","op":"eq","value":true}]}}},
			"phase":{"type":"enum","settings":{"label":"Stage","options":[{"key":"new","label":"New"},{"key":"won","label":"Won"},{"key":"lost","label":"Lost"}]}}
		}} `)}
	if _, err := f.catalog.PreviewObjects(ctx, view.Revision, doc); err != nil {
		t.Fatal(err)
	}
	revision, err := f.catalog.SubmitAs(ctx, f.actor, view.Revision, doc)
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := f.repo.ObjectCatalog(ctx, f.actor)
	if err != nil || catalog.Revision != revision {
		t.Fatal("catalog after publication", catalog.Revision, err)
	}
	idx := slices.IndexFunc(catalog.Items, func(item records.ObjectActions) bool { return item.Object == "Deal" })
	if idx < 0 || !catalog.Items[idx].Navigation || catalog.Items[idx].Label != "Deal" || catalog.Items[idx].PluralLabel != "Deals" ||
		catalog.Items[idx].Translations["ru"].PluralLabel != "Сделки" || catalog.Items[idx].Icon != "shopping-cart" || catalog.Items[idx].Color != "#12AB34" || !slices.Contains(catalog.Items[idx].Actions, "create") {
		t.Fatalf("new object not available in menu: %+v", catalog.Items)
	}
	schema, err := f.repo.RecordSchema(ctx, f.actor, "Deal")
	if err != nil || schema.TitleField != "name" || schema.Fields["phase"].Update {
		t.Fatal("unexpected record schema", schema.TitleField, err)
	}
	var source struct{ Kind, CatalogID string }
	settings := schema.Fields["phase"].Settings
	if json.Unmarshal(settings["optionSource"], &source) != nil || source.Kind != "catalog" ||
		source.CatalogID != metadata.FieldCatalogID("Deal", "phase") || settings["options"] == nil {
		t.Fatal("pipeline choices were not published with their shared source", settings)
	}
	if got := schema.Fields["approved"].Settings; string(got["translations"]) != `{"ru":"Одобрено"}` || string(got["displayMode"]) != `"switch"` || string(got["presentation"]) != `{"list":false}` {
		t.Fatalf("display settings not projected: %s", got)
	}
	row := fCreate(t, f.repo, f.actor, "Deal", map[string]any{"name": "First deal"})
	state, err := f.repo.Pipeline(ctx, f.actor, records.Ref{Object: "Deal", ID: row.ID}, 0)
	if err != nil || state.Stage != "new" || len(state.Transitions) != 2 {
		t.Fatal("new pipeline record", state, err)
	}
}

func TestRecordImageSchema(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Contact.json": {Data: []byte(`{"fields":{"portrait":{"type":"image","settings":{"mode":"avatar"}}}}`)},
		"definition/objects/Project.json": {Data: []byte(`{"fields":{"portrait":{"type":"image","settings":{"mode":"cover"}}}}`)},
		"definition/objects/Asset.json":   {Data: []byte(`{"fields":{"portrait":{"type":"image","settings":{"mode":"none"}}}}`)},
		"definition/objects/Legacy.json":  {Data: []byte(`{"fields":{"portrait":{"type":"image"}}}`)},
	})
	for object, want := range map[string]string{"Contact": `"avatar"`, "Project": `"cover"`, "Asset": `"none"`, "Legacy": ""} {
		view, err := repo.RecordSchema(ctx, admin, object)
		if err != nil {
			t.Fatal(err)
		}
		f := view.Fields["portrait"]
		if f.Type != "image" || string(f.Settings["mode"]) != want {
			t.Errorf("%s image settings: %+v, want mode %q", object, f, want)
		}
	}
	actor, role := costActor(t, repo, admin)
	acl := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role, Action: "read", Scope: "all", Fields: []string{"name"}}}}
	if err := repo.publishACL(ctx, admin, "Contact", acl); err != nil {
		t.Fatal(err)
	}
	view, err := repo.RecordSchema(ctx, actor, "Contact")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := view.Fields["portrait"]; ok {
		t.Error("unreadable image in record schema")
	}
}
