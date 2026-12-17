package postgres

import (
	"encoding/json"
	"reflect"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
	"mpcrm/resources"
)

func TestObjectCatalogServiceOnly(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Deal.json": {Data: []byte(`{"settings":{"showNavigation":false}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	tx := &recordTx{recordModel: newRecordModel(catalog), membership: &access.Membership{Administrator: true}, decisions: map[string]metadata.RecordAccess{}}
	result, err := tx.objectCatalog(true)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"Booking", "Occupancy", "PlanningResource", "ResourceSection", "ResourceWorkingHours", "Task", "TaskBoard", "TaskFolder", "TaskList", "TaskStage", "TaskType"}
	var got []string
	for _, item := range result.Items {
		if !item.ServiceOnly {
			continue
		}
		got = append(got, item.Object)
		if item.Navigation || !slices.Contains(item.Actions, "read") || catalog.ObjectUse(item.Object).ManualRelationTarget {
			t.Errorf("unexpected service object permissions for %s", item.Object)
		}
	}
	if !slices.Equal(got, want) {
		t.Fatalf("unexpected service objects in record catalog: %v", got)
	}
	// Service-only objects must remain reachable through both directions
	// of the task hierarchy and dependency graph.
	for _, path := range []struct {
		key        string
		collection bool
	}{
		{"list.name", false},
		{"board.name", false},
		{"stage.name", false},
		{"parentTask.stage.name", false},
		{"subtasks.board.name", true},
		{"predecessors.stage.name", true},
		{"successors.board.name", true},
	} {
		if _, err := catalog.QueryPath("Task", path.key, path.collection); err != nil {
			t.Errorf("Task.%s: %v", path.key, err)
		}
	}
	if _, err := catalog.CalculationPath("Task", "list.name"); err != nil {
		t.Fatal(err)
	}
}

func TestDescriptionFieldFollowsEditorProjection(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Deal.json": {Data: []byte(`{"settings":{"description":"Object help"},"fields":{
			"description":{"type":"rich_text","settings":{"label":"Description","presentation":{"layoutEditor":false}}},
			"notes":{"type":"rich_text"}}}`)},
		"definition/objects/Legacy.json": {Data: []byte(`{"fields":{"description":{"type":"long_text"}}}`)},
		"definition/objects/Hidden.json": {Data: []byte(`{"fields":{"description":{"type":"rich_text","settings":{"hidden":true}}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	tx := &recordTx{recordModel: newRecordModel(catalog), decisions: map[string]metadata.RecordAccess{
		"Deal": {Admin: true}, "Legacy": {Admin: true}, "Hidden": {Admin: true}, "Task": {Admin: true},
	}}
	project := func(object, key string) records.RecordSchema {
		t.Helper()
		view, err := tx.projectSchema(object, false, []string{key})
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	view := project("Deal", "description")
	if view.DescriptionField != "description" || view.Fields["description"].Document == nil || view.Fields["description"].Update {
		t.Fatal("expected a readable, read-only rich description")
	}
	if task := project("Task", "description"); task.DescriptionField != "description" || task.Fields["description"].Document == nil {
		t.Error("the factory Task must expose its rich description by default")
	}
	for _, v := range []records.RecordSchema{project("Deal", "notes"), project("Legacy", "description"), project("Hidden", "description")} {
		if v.DescriptionField != "" {
			t.Errorf("unexpected description marker on %s", v.Object)
		}
	}
	tx.actor.KeyID = "api"
	if v := project("Deal", "description"); v.DescriptionField != "" || v.Fields["description"].Type != "rich_text" {
		t.Error("public schema must retain the ordinary field descriptor without the browser marker")
	}
	tx.actor.KeyID = ""
	delete(tx.decisions, "Deal")
	if v := project("Deal", "description"); v.DescriptionField != "" || len(v.Fields) != 0 {
		t.Error("description escaped the field read policy")
	}
}

func TestObjectViewDefaultsMatchReadableFields(t *testing.T) {
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Deal.json": {Data: []byte(`{"fields":{
			"phase":{"type":"enum","settings":{"options":["a","b"]}},
			"cost":{"type":"integer"},"from":{"type":"datetime"},"until":{"type":"datetime"}
		},"settings":{"historyEnabled":false,"tasksEnabled":true,"calendarEnabled":false,"scheduleStartField":"from","scheduleEndField":"until",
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
	if p == nil || p.HistoryEnabled == nil || *p.HistoryEnabled || p.CalendarEnabled == nil || !*p.CalendarEnabled || p.ScheduleStartField != "from" || p.ScheduleEndField != "" ||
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
	if v.KanbanEnabled == nil || *v.KanbanEnabled || v.KanbanField != "phase" || !slices.Equal(v.KanbanCreateInOptions, []string{"b"}) {
		t.Fatalf("pipeline overwrote the saved board: %+v", v)
	}
}

func TestPriorityViewDefaultsAndTaskChoices(t *testing.T) {
	id := metadata.FieldCatalogID("Task", "priority")
	doc := func(enabled string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(`{"settings":{"priorityEnabled":` + enabled + `,"priorityField":"rank"},"fields":{
			"rank":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + id + `"}}}}}`)}
	}
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Deal.json":                 doc("true"),
		"definition/objects/Lead.json":                 doc("false"),
		metadata.CatalogDirectory + "/" + id + ".json": {Data: []byte(`{"key":"taskPriority","name":"Task · priority","options":["normal","later"]}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	tx := &recordTx{recordModel: newRecordModel(c), decisions: map[string]metadata.RecordAccess{"Task": {Admin: true}, "Deal": {Admin: true}}}
	for object, enabled := range map[string]bool{"Deal": true, "Lead": false} {
		view := records.RecordSchema{Object: object}
		tx.describeObjectViews(&view)
		if v := view.Views; v == nil || v.PriorityEnabled == nil || *v.PriorityEnabled != enabled || v.PriorityField != "" {
			t.Fatalf("restricted priority field exposed: %+v", v)
		}
		view.Fields = map[string]records.FieldDescription{"rank": {Type: "enum"}}
		tx.describeObjectViews(&view)
		if v := view.Views; v.PriorityField != "rank" || *v.PriorityEnabled != enabled {
			t.Fatalf("missing priority binding: %+v", v)
		}
	}
	for object, field := range map[string]string{"Task": "priority", "Deal": "rank"} {
		out, err := tx.describeRecordField(object, field, tx.editorFields[object][field], true)
		if err != nil || string(out.Settings["options"]) != `["normal","later"]` {
			t.Fatal("priority picker did not receive shared choices", object, out.Settings, err)
		}
		delete(tx.decisions, object)
		out, err = tx.describeRecordField(object, field, tx.editorFields[object][field], false)
		if err != nil || len(out.Settings) > 0 {
			t.Fatal("unauthorized priority choices", object, out.Settings, err)
		}
	}
}

func TestTaskRepeatPriority(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	tx := &recordTx{recordModel: newRecordModel(c)}
	// All columns are supplied, so the template needs no query for masked values.
	row := records.Row{Values: map[string]any{"tags": []any{}}}
	for _, field := range c.Attributes("Task") {
		if field.Field != "tags" {
			row.Values[field.Key] = "present"
		}
	}
	description, err := jsonutil.ParseObject([]byte(`{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Each week"}]}]}}`))
	if err != nil {
		t.Fatal(err)
	}
	row.Values["description"] = description
	for _, key := range []string{"normal", "medium", "high", "urgent", "low"} {
		row.Values["priority"] = key
		template, err := tx.repeatTemplate(row)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(template["description"], description) {
			t.Fatal("repeat lost the task description document")
		}
		if key == "urgent" || key == "low" {
			if _, assigned := template["priority"]; assigned {
				t.Fatal("retired key overrode the successor's default", key)
			}
		} else if template["priority"] != key {
			t.Fatal("active priority did not carry over", key)
		}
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

func TestTaskStateControlsReceiveChoices(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for object, field := range map[string]string{"Task": "status", "TaskStage": "outcome"} {
		tx := &recordTx{recordModel: newRecordModel(c), decisions: map[string]metadata.RecordAccess{object: {Admin: true}}}
		out, err := tx.describeRecordField(object, field, tx.editorFields[object][field], true)
		var options []string
		if err != nil || !out.Update || json.Unmarshal(out.Settings["options"], &options) != nil ||
			!slices.Contains(options, "completed") || !slices.Contains(options, "open") || !slices.Contains(options, "cancelled") {
			t.Errorf("%s.%s: editable=%v, choices=%s, error=%v", object, field, out.Update, out.Settings["options"], err)
		}
		delete(tx.decisions, object)
		if out, err := tx.describeRecordField(object, field, tx.editorFields[object][field], false); err != nil || out.Settings["options"] != nil {
			t.Fatal("unauthorized choices", err)
		}
	}
}
