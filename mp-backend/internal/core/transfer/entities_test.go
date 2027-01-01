package transfer

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func entityCatalog(t *testing.T, files fstest.MapFS) *metadata.Catalog {
	t.Helper()
	c, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func publishEntities(t *testing.T, current *metadata.Catalog, files fstest.MapFS, sections map[string][]byte) *metadata.Catalog {
	t.Helper()
	changes, err := ConvertEntities(current, sections)
	if err != nil || len(changes.Objects) == 0 {
		t.Fatal("missing entity changes", err)
	}
	next := publishDefinitions(t, current, files, changes)
	repeated, err := ConvertEntities(next, sections)
	if err != nil || !repeated.empty() {
		t.Fatal("non-idempotent conversion", repeated, err)
	}
	return next
}

func publishDefinitions(t *testing.T, current *metadata.Catalog, files fstest.MapFS, changes ImportDefinitions) *metadata.Catalog {
	t.Helper()
	if err := changes.splitCatalogs(current); err != nil {
		t.Fatal(err)
	}
	accepted, err := current.ManagerOverrides(resources.Factory(), files, changes.Objects)
	if err != nil {
		t.Fatal(err)
	}
	for name, doc := range accepted {
		files["definition/objects/"+name+".json"] = &fstest.MapFile{Data: doc}
	}
	for id, doc := range changes.Catalogs {
		files[metadata.CatalogDirectory+"/"+id+".json"] = &fstest.MapFile{Data: doc}
	}
	return entityCatalog(t, files)
}

func TestConvertEntitiesPhysicalExamplesAndAdditiveImport(t *testing.T) {
	files := fstest.MapFS{}
	c := entityCatalog(t, files)
	sections := map[string][]byte{"navigation": []byte("irrelevant")}
	for _, name := range []string{"ExampleProject", "ExampleContact", "fields/FieldsExample"} {
		raw, err := os.ReadFile("testdata/legacy-entities/" + name + ".json")
		if err != nil {
			t.Fatal(err)
		}
		sections["entity:"+strings.TrimPrefix(name, "fields/")] = raw
	}
	c = publishEntities(t, c, files, sections)
	defs := c.Definitions()
	var amount map[string]any
	if err := json.Unmarshal(defs.Objects["FieldsExample"].Fields["price"].Settings["defaultValue"], &amount); err != nil || amount["currency"] != "RUB" || amount["value"] != "0.00" {
		t.Fatal(amount, err)
	}
	if len(c.Indexes("FieldsExample").Fields) != 1 {
		t.Fatal("lost status index")
	}
	patch := map[string][]byte{"entity:ExampleProject": []byte(`{"formatVersion":2,"key":"ExampleProject","titleField":"name","persistence":"physical","fields":{"name":{"type":"short_text","required":true},"reference":{"type":"integer"}},"indexes":[{"key":"ref","fields":["reference"]},{"key":"refName","fields":["reference","name"],"unique":true}]}`)}
	next := publishEntities(t, c, files, patch)
	project := next.Definitions().Objects["ExampleProject"]
	if len(next.Indexes("ExampleProject").Groups) != 1 || len(next.Indexes("ExampleProject").Fields) != 1 {
		t.Fatal("missing indexes on added fields")
	}
	if project.Fields["priority"].Type != "integer" || project.Fields["reference"].Type != "integer" {
		t.Fatal(project)
	}
}

func TestConvertEntitiesDirectInverseAndPolymorphic(t *testing.T) {
	files := fstest.MapFS{}
	sections := map[string][]byte{}
	for _, name := range []string{"RelationProject", "RelationTag", "RelationItem", "RelationDetail", "RelationTask"} {
		raw, err := os.ReadFile("testdata/legacy-entities/relations/" + name + ".json")
		if err != nil {
			t.Fatal(err)
		}
		// The legacy example assigns object ownership independently of its
		// links. Object ACLs are published separately.
		var obj map[string]any
		if err = json.Unmarshal(raw, &obj); err != nil {
			t.Fatal(err)
		}
		delete(obj, "access")
		if name == "RelationTask" {
			// The archive order is not a semantic part of a target allowlist.
			parent := obj["relations"].(map[string]any)["parent"].(map[string]any)
			parent["allowedTargets"] = []string{"RelationTag", "RelationProject"}
		}
		sections["entity:"+name], err = json.Marshal(obj)
		if err != nil {
			t.Fatal(err)
		}
	}
	c := publishEntities(t, entityCatalog(t, files), files, sections)
	for _, want := range []struct{ object, key, owner, field string }{
		{"RelationTask", "project", "RelationTask", "project"},
		{"RelationTask", "items", "RelationItem", "task"},
		{"RelationProject", "tasks", "RelationTask", "project"},
		{"RelationTag", "tasks", "RelationTask", "labels"},
	} {
		b, ok := c.RelationBinding(want.object, want.key)
		if !ok || b.OwnerObject != want.owner || b.OwnerField != want.field {
			t.Fatal(want, b)
		}
	}
	if !c.IsUnique("RelationTask", "detail") || len(c.RelationTargets("RelationTask", "parent")) != 2 {
		t.Fatal("lost cardinality")
	}
	// Retrying either side against an already installed pair must leave
	// both endpoints untouched without selecting unrelated sections again.
	for name, payload := range sections {
		if diff, err := ConvertEntities(c, map[string][]byte{name: payload}); err != nil || !diff.empty() {
			t.Fatal("partial relation retry", name, err)
		}
	}
}

func TestConvertEntitiesNormalizesCatalogAndLocalOptions(t *testing.T) {
	files := fstest.MapFS{}
	const statusID = "11111111-1234-4123-a123-123456789012"
	const unusedID = "11111111-1234-4123-a123-123456789015"
	sections := map[string][]byte{
		"entity:Ticket": []byte(`{"formatVersion":2,"key":"Ticket","titleField":"name","fields":{"name":{"type":"short_text","required":true},"stage":{"type":"enum","config":{"optionSource":{"kind":"catalog","catalogId":"11111111-1234-4123-a123-123456789012"}}},"severity":{"type":"enum","config":{"options":["medium",{"key":"high","label":"High","active":false}]}}}}`),
		"catalogs": []byte(`[{"id":"11111111-1234-4123-a123-123456789012","key":"status","label":"Status","active":true,"items":[{"id":"11111111-1234-4123-a123-123456789013","key":"ok","label":"Accepted","order":5,"active":true,"color":"#000000"}]},
			{"id":"` + unusedID + `","key":"unused","label":"Unused","items":[]}]`),
	}
	c := publishEntities(t, entityCatalog(t, files), files, sections)
	if c.OptionSource("Ticket", "severity") != metadata.FieldCatalogID("Ticket", "severity") {
		t.Fatal("inline choices did not acquire a stable catalog")
	}
	if catalogs := c.Definitions().OptionCatalogs; catalogs[statusID].Name != "Status" || catalogs[unusedID].Name != "" {
		t.Fatal("only referenced catalogs belong to the selected definitions", catalogs)
	}
	full, err := convertEntities(c, sections, true)
	if err != nil || len(full.Objects) != 0 || len(full.Catalogs) != 1 || full.Catalogs[unusedID] == nil {
		t.Fatal("a full restore must retain independent lists without adding an object", full, err)
	}
	installed := publishDefinitions(t, c, files, full)
	if installed.Definitions().OptionCatalogs[unusedID].Name != "Unused" {
		t.Fatal("missing standalone catalog")
	}
	c = installed
	f, _, _ := c.RecordField("Ticket", "stage")
	if !strings.Contains(string(f.Settings["options"]), "Accepted") {
		t.Fatal("unresolved catalog")
	}
	f, _, _ = c.RecordField("Ticket", "severity")
	if !strings.Contains(string(f.Settings["options"]), `"label":"medium"`) || !strings.Contains(string(f.Settings["options"]), `"active":false`) {
		t.Fatal(string(f.Settings["options"]))
	}
	next := publishEntities(t, c, files, map[string][]byte{
		"entity:Ticket": []byte(`{"formatVersion":2,"key":"Ticket","titleField":"name","fields":{"name":{"type":"short_text","required":true},"priority":{"type":"enum","config":{"optionSource":{"kind":"catalog","catalogId":"11111111-1234-4123-a123-123456789014"}}}}}`),
		"catalogs":      []byte(`[{"id":"11111111-1234-4123-a123-123456789014","key":"priority","label":"Priority","items":[{"key":"high","label":"High"}]}]`),
	})
	for field, value := range map[string]string{"stage": "Accepted", "priority": "High"} {
		f, _, _ = next.RecordField("Ticket", field)
		if !strings.Contains(string(f.Settings["options"]), value) {
			t.Fatal("missing merged catalog", field)
		}
	}
	sections["catalogs"] = []byte(strings.Replace(string(sections["catalogs"]), "Accepted", "Changed", 1))
	if changes, err := ConvertEntities(next, sections); !errors.Is(err, metadata.ErrInvalidChange) || !changes.empty() {
		t.Fatal("conflicting shared options accepted", err, changes)
	}
}

func TestImportedFieldCatalogNames(t *testing.T) {
	files := fstest.MapFS{}
	current := entityCatalog(t, files)
	sections := map[string][]byte{
		"entity:Order": []byte(`{"formatVersion":2,"key":"Order","titleField":"name","fields":{"name":{"type":"short_text"},"status":{"type":"enum","config":{"options":["open","done"]}}}}`),
		"translations": []byte(`{"ru":{"entities":{"Order":{"singular":"Заказ","plural":"Заказы","fields":{"status":"Статус"}}}}}`),
	}
	changes, err := ConvertEntities(current, sections)
	if err != nil {
		t.Fatal(err)
	}
	inline := map[string]json.RawMessage{"Order": changes.Objects["Order"]}
	next := publishDefinitions(t, current, files, changes)
	list := next.Definitions().OptionCatalogs[metadata.FieldCatalogID("Order", "status")]
	if list.Key != "orderStatus" || list.Names["ru"] != "Заказ · Статус" {
		t.Fatal("field catalog needs singular translated captions", list)
	}
	const path = "definition/objects/Order.json"
	next = next.WithSourceFiles(map[string][]byte{path: files[path].Data})
	review := NativeReview{Dependencies: map[string][]string{}}
	repeated, err := review.mergeObjects(next, inline, nil, nil)
	if err != nil || len(review.Conflicts) != 0 || !repeated.empty() {
		t.Fatal("same inline options in older native packages must be idempotent", review, err)
	}
}

func TestNativeCatalogSelection(t *testing.T) {
	const existing = "11111111-1234-4123-a123-123456789012"
	const incoming = "11111111-1234-4123-a123-123456789014"
	const unused = "11111111-1234-4123-a123-123456789015"
	field := func(id string) json.RawMessage {
		return json.RawMessage(`{"fields":{"code":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + id + `"}}}}}`)
	}
	files := fstest.MapFS{
		metadata.CatalogDirectory + "/" + existing + ".json": {Data: []byte(`{"name":"Local","options":["a","b"]}`)},
		"definition/objects/Local.json":                      {Data: field(existing)},
	}
	current := entityCatalog(t, files).WithSourceFiles(map[string][]byte{"definition/objects/Local.json": field(existing)})
	selected := map[string]json.RawMessage{"Local": field(unused), "Reused": field(existing), "Added": field(incoming)}
	catalogs := map[string]json.RawMessage{
		existing: json.RawMessage(`{"options": ["a","b"], "name":"Local","names":{}}`),
		incoming: json.RawMessage(`{"name":"Incoming","options":["a"]}`),
		unused:   json.RawMessage(`{"name":"Unused","options":[]}`),
	}
	review := NativeReview{Dependencies: map[string][]string{}}
	changes, err := review.mergeObjects(current, selected, []string{"Local"}, catalogs)
	if err != nil || len(review.Conflicts) != 0 || len(review.Dependencies) != 0 || len(changes.Catalogs) != 1 || changes.Catalogs[incoming] == nil || len(changes.Objects) != 2 || changes.Objects["Local"] != nil {
		t.Fatal("only selected fields should bring in new lists", changes, review, err)
	}
	next := publishDefinitions(t, current, files, changes)
	sources := map[string][]byte{}
	for path, file := range files {
		sources[path] = file.Data
	}
	next = next.WithSourceFiles(sources)
	repeat := NativeReview{Dependencies: map[string][]string{}}
	unchanged, err := repeat.mergeObjects(next, selected, []string{"Local"}, catalogs)
	if err != nil || len(repeat.Conflicts) != 0 || !unchanged.empty() {
		t.Fatal("changed on reimport", err, repeat, unchanged)
	}
	for _, raw := range []string{
		`{"name":"Other","options":["a","b"]}`,
		`{"name":"Local","options":["b","a"]}`,
		`{"name":"Local","options":["a","c"]}`,
		`{"name":"Local","names":{"ru":"Локальный"},"options":["a","b"]}`,
	} {
		check := NativeReview{Dependencies: map[string][]string{}}
		_, err := check.mergeObjects(next, map[string]json.RawMessage{"Another": field(existing)}, nil, map[string]json.RawMessage{existing: json.RawMessage(raw)})
		if err != nil || len(check.Conflicts) != 1 || check.Conflicts[0].Code != "different_definition" {
			t.Fatal(raw, check.Conflicts, err)
		}
	}
	if next.Definitions().OptionCatalogs[unused].Name != "" {
		t.Fatal("the catalog of a skipped field was published")
	}
	for object, want := range map[string]string{"Local": `["a","b"]`, "Reused": `["a","b"]`, "Added": `["a"]`} {
		f, _, ok := next.RecordField(object, "code")
		if !ok || string(f.Settings["options"]) != want {
			t.Fatal(object, f.Settings["options"])
		}
	}
	row := records.Row{ID: records.NewID(), Values: map[string]any{"code": "a", "tags": []any{"source-only"}}}
	exported, err := portableRow(next, access.Principal{}, "Local", row)
	if err != nil || len(exported.Values) != 1 || exported.Values["code"] != "a" {
		t.Fatal("native export should exclude system tags", err, exported)
	}
	exported.Values["tags"] = row.Values["tags"]
	resolved, _, err := (NativeImport{}).resolve(next, []records.Node{exported}, &review)
	if err != nil || len(resolved[row.ID].node.Values) != 1 || resolved[row.ID].node.Values["code"] != "a" || exported.Values["tags"] == nil {
		t.Fatal("native import should ignore tags without changing the source", err, resolved)
	}
}

func TestConvertEntitiesRejectsProtectedLossyAndConflictingInput(t *testing.T) {
	files := fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"label":{"type":"integer"}}}`)}}
	c := entityCatalog(t, files)
	for _, raw := range []string{
		`{"formatVersion":2,"key":"Task","titleField":"name","fields":{"name":{"type":"short_text"}}}`,
		`{"formatVersion":2,"key":"Note","titleField":"name","fields":{"name":{"type":"short_text"},"label":{"type":"decimal"}}}`,
		`{"formatVersion":2,"key":"Note","titleField":"name","fields":{"name":{"type":"short_text","config":{"unknown":"sensitive"}}}}`,
		`{"formatVersion":2,"key":"Note","titleField":"name","persistence":"system","fields":{"name":{"type":"short_text"}}}`,
		`{"formatVersion":2,"key":"Note","titleField":"name","fields":{"name":{"type":"short_text"}},"access":{"ownerField":"private"}}`,
		`{"formatVersion":2,"key":"Note","titleField":"name","fields":{"name":{"type":"short_text"}},"ui":{"title":"sensitive"}}`,
		`{"formatVersion":2,"key":"Note","titleField":"name","fields":{"name":{"type":"short_text","type":"integer"}}}`,
	} {
		key := "Note"
		if strings.Contains(raw, `"Task"`) {
			key = "Task"
		}
		docs, err := ConvertEntities(c, map[string][]byte{"entity:" + key: []byte(raw)})
		if !docs.empty() || !errors.Is(err, metadata.ErrInvalidChange) || strings.Contains(err.Error(), "sensitive") {
			t.Fatal(docs, err)
		}
	}
}

func TestConvertEntityPresentation(t *testing.T) {
	files := fstest.MapFS{}
	next := publishEntities(t, entityCatalog(t, files), files, map[string][]byte{
		"entity:Sample": []byte(`{"formatVersion":2,"key":"Sample","titleField":"name","fields":{"name":{"type":"short_text"}},"ui":{"color":"#12ABcd","icon":"file-text","navigation":{"visible":false}}}`),
		"entity:Other":  []byte(`{"formatVersion":2,"key":"Other","titleField":"name","fields":{"name":{"type":"short_text"}},"ui":{"color":"#efB100"}}`),
	})
	settings := next.Definitions().Objects["Sample"].Settings
	if string(settings["color"]) != `"#12ABcd"` || string(settings["icon"]) != `"file-text"` || string(settings["showNavigation"]) != "false" {
		t.Fatal("presentation did not survive publication")
	}
	if got := next.Definitions().Objects["Other"].Settings["color"]; string(got) != `"yellow"` {
		t.Fatal("legacy object swatch was not converted", string(got))
	}
}

func TestNativeObjectPalette(t *testing.T) {
	const path = "definition/objects/Local.json"
	local := []byte(`{"settings":{"color":"blue"}}`)
	current := entityCatalog(t, fstest.MapFS{path: {Data: local}}).WithSourceFiles(map[string][]byte{path: local})
	input := map[string]json.RawMessage{
		"Local": json.RawMessage(`{"settings":{"color":"#2563EB"}}`),
		"Added": json.RawMessage(`{"settings":{"color":"#18181b"},"fields":{"stage":{"type":"enum","settings":{"options":[{"key":"a","color":"#2563EB"}]}}}}`),
	}
	var review NativeReview
	changes, err := review.mergeObjects(current, input, nil, nil)
	if err != nil || len(review.Conflicts) != 0 || len(changes.Objects) != 1 || changes.Objects["Local"] != nil {
		t.Fatal("reimporting the equivalent swatch should leave the existing object intact", changes, review, err)
	}
	var added metadata.Object
	if err := json.Unmarshal(changes.Objects["Added"], &added); err != nil {
		t.Fatal(err)
	}
	if string(added.Settings["color"]) != `"neutral"` || !strings.Contains(string(added.Fields["stage"].Settings["options"]), "#2563EB") {
		t.Fatal("only the object's own color should be normalized", string(changes.Objects["Added"]))
	}
}

func TestConvertEntitiesReportsIncompatibleSettingsAcrossSelection(t *testing.T) {
	c := entityCatalog(t, fstest.MapFS{})
	sections := map[string][]byte{
		"entity:Managed": []byte(`{"formatVersion":2,"key":"Managed","titleField":"name","fields":{"name":{"type":"short_text"}},"serviceManaged":true}`),
		"entity:Sample":  []byte(`{"formatVersion":2,"key":"Sample","titleField":"name","fields":{"name":{"type":"short_text"},"stage":{"type":"enum","config":{"pipelineRole":"status"}},"custom":{"type":"short_text","config":{"unknown":"sensitive"}}},"access":{"ownerField":"sensitive"},"ui":{"recordViews":{}},"feedEnabled":true}`),
		"entity:Valid":   []byte(`{"formatVersion":2,"key":"Valid","titleField":"name","fields":{"name":{"type":"short_text"}}}`),
	}
	docs, err := ConvertEntities(c, sections)
	if !docs.empty() || !errors.Is(err, metadata.ErrInvalidChange) || strings.Contains(err.Error(), "sensitive") {
		t.Fatal("unsafe or partial definition result")
	}
	got := records.ValidationIssues(err)
	want := []string{"Managed::legacy_managed", "Sample::legacy_feed", "Sample::legacy_ownership", "Sample::legacy_ui", "Sample:custom:legacy_field", "Sample:stage:legacy_pipeline"}
	if len(got) != len(want) {
		t.Fatalf("unexpected issues %v", got)
	}
	for i, issue := range got {
		if issue.Object+":"+issue.Field+":"+issue.Code != want[i] {
			t.Fatalf("unexpected issue %d: %v", i, issue)
		}
	}
	raw, err := json.Marshal(got)
	if err != nil || strings.Contains(string(raw), "sensitive") {
		t.Fatal("returned original configuration values")
	}
}

func TestConvertEntityRejectsUnmappedNavigationAndOwnedCatalog(t *testing.T) {
	c := entityCatalog(t, fstest.MapFS{})
	for _, tc := range []struct {
		section, code string
	}{
		{`{"formatVersion":2,"key":"Sample","titleField":"name","fields":{"name":{"type":"short_text"}},"ui":{"navigation":{"visible":true,"order":2}}}`, "legacy_ui"},
		{`{"formatVersion":2,"key":"Sample","titleField":"name","fields":{"name":{"type":"short_text"}},"ui":{"navigation":{"visible":"false"}}}`, "legacy_ui"},
		{`{"formatVersion":2,"key":"Sample","titleField":"name","fields":{"name":{"type":"short_text"},"status":{"type":"enum","config":{"optionSource":{"kind":"catalog","catalogId":"11111111-1234-4123-a123-123456789014"}}}}}`, "legacy_pipeline"},
		{`{"formatVersion":2,"key":"Sample","titleField":"name","fields":{"name":{"type":"short_text"},"link":{"type":"relation"}},"relations":{"link":{"kind":"many_to_one","sourceField":"link","target":"Missing"}}}`, "legacy_relation"},
		{`{"formatVersion":2,"key":"Different"}`, "legacy_definition"},
	} {
		docs, err := ConvertEntities(c, map[string][]byte{
			"entity:Sample": []byte(tc.section),
			"catalogs":      []byte(`[{"id":"11111111-1234-4123-a123-123456789014","owner":{"kind":"pipeline"},"items":[]}]`),
		})
		issues := records.ValidationIssues(err)
		if !docs.empty() || !errors.Is(err, metadata.ErrInvalidChange) || len(issues) != 1 || issues[0].Code != tc.code || issues[0].Object != "Sample" {
			t.Fatalf("expected %s, got %v", tc.code, issues)
		}
	}
}

func TestNativeRetiredCreationExceptions(t *testing.T) {
	current := entityCatalog(t, fstest.MapFS{})
	review := NativeReview{Dependencies: map[string][]string{}}
	changes, err := review.mergeObjects(current, map[string]json.RawMessage{
		"Company": json.RawMessage(`{"fields":{}}`), "Person": json.RawMessage(`{"fields":{}}`),
		"Order": json.RawMessage(`{"fields":{"contact":{"type":"parent","settings":{"allowCreate":true,"disabledCreateTargets":["Company"]}}},"relations":{"contact":{"targets":["Person","Company"]}}}`),
	}, nil, nil)
	if err != nil || len(review.Conflicts) != 0 || strings.Contains(string(changes.Objects["Order"]), "disabledCreateTargets") {
		t.Fatal(err, changes)
	}
	raw, _ := json.Marshal(review)
	if !strings.Contains(string(raw), `"creationChanges":[{"object":"Order","field":"contact","targets":["Company"]}]`) {
		t.Fatal(string(raw))
	}
}

func (out *NativeReview) mergeObjects(current *metadata.Catalog, objects map[string]json.RawMessage, keepExisting []string, packaged map[string]json.RawMessage) (ImportDefinitions, error) {
	return out.mergeSelected(current, objects, keepExisting, packaged, nil)
}

// P0: a selective package has no file store or ownership proof. Never
// export a document with unusable references, or accept a borrowed claim.
func TestPortableDocument(t *testing.T) {
	c := entityCatalog(t, fstest.MapFS{"definition/objects/Article.json": {Data: []byte(`{"fields":{"body":{"type":"rich_text"}}}`)}})
	attrs := map[string]any{"kind": "video", "src": "https://example.test/demo.mp4"}
	value := map[string]any{"schemaVersion": 1, "doc": map[string]any{"type": "doc", "content": []any{map[string]any{"type": "media", "attrs": attrs}}}}
	row := records.Row{ID: records.NewID(), Values: map[string]any{"name": "Portable", "body": value}}
	if _, ok := zipValue("rich_text", value["doc"]); !ok {
		t.Error("legacy ZIP rejected external media")
	}
	node, err := portableRow(c, access.Principal{}, "Article", row)
	if err != nil || node.Values["body"] == nil {
		t.Fatal(node, err)
	}
	var review NativeReview
	if _, _, err := (NativeImport{}).resolve(c, []records.Node{node}, &review); err != nil {
		t.Fatal(err)
	}
	delete(attrs, "src")
	attrs["fileId"] = records.NewID()
	if _, ok := zipValue("rich_text", value["doc"]); ok {
		t.Error("legacy ZIP accepted a local file without a binding")
	}
	if _, err := portableRow(c, access.Principal{}, "Article", row); err == nil {
		t.Error("selective export retained a local file")
	}
	if _, _, err := (NativeImport{}).resolve(c, []records.Node{node}, &review); err == nil {
		t.Error("selective import accepted a local file")
	}
}
