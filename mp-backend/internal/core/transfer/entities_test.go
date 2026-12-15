package transfer

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"testing/fstest"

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
	objects, err := ConvertEntities(current, sections)
	if err != nil || len(objects) == 0 {
		t.Fatal("missing entity changes", err)
	}
	accepted, err := current.ManagerOverrides(resources.Factory(), files, objects)
	if err != nil {
		t.Fatal(err)
	}
	for name, doc := range accepted {
		files["definition/objects/"+name+".json"] = &fstest.MapFile{Data: doc}
	}
	next := entityCatalog(t, files)
	repeated, err := ConvertEntities(next, sections)
	if err != nil || len(repeated) != 0 {
		t.Fatal("non-idempotent conversion", repeated, err)
	}
	return next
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
		{"RelationTag", "tasks", "RelationTask", "tags"},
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
		if diff, err := ConvertEntities(c, map[string][]byte{name: payload}); err != nil || len(diff) > 0 {
			t.Fatal("partial relation retry", name, err)
		}
	}
}

func TestConvertEntitiesNormalizesCatalogAndLocalOptions(t *testing.T) {
	files := fstest.MapFS{}
	sections := map[string][]byte{
		"entity:Ticket": []byte(`{"formatVersion":2,"key":"Ticket","titleField":"name","fields":{"name":{"type":"short_text","required":true},"stage":{"type":"enum","config":{"optionSource":{"kind":"catalog","catalogId":"11111111-1234-4123-a123-123456789012"}}},"severity":{"type":"enum","config":{"options":["medium",{"key":"high","label":"High","active":false}]}}}}`),
		"catalogs":      []byte(`[{"id":"11111111-1234-4123-a123-123456789012","key":"status","label":"Status","active":true,"items":[{"id":"11111111-1234-4123-a123-123456789013","key":"ok","label":"Accepted","order":5,"active":true,"color":"#000000"}]}]`),
	}
	c := publishEntities(t, entityCatalog(t, files), files, sections)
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
		if len(docs) != 0 || !errors.Is(err, metadata.ErrInvalidChange) || strings.Contains(err.Error(), "sensitive") {
			t.Fatal(docs, err)
		}
	}
}

func TestConvertEntityPresentation(t *testing.T) {
	files := fstest.MapFS{}
	next := publishEntities(t, entityCatalog(t, files), files, map[string][]byte{
		"entity:Sample": []byte(`{"formatVersion":2,"key":"Sample","titleField":"name","fields":{"name":{"type":"short_text"}},"ui":{"color":"#12ABcd","icon":"file-text","navigation":{"visible":false}}}`),
	})
	settings := next.Definitions().Objects["Sample"].Settings
	if string(settings["color"]) != `"#12ABcd"` || string(settings["icon"]) != `"file-text"` || string(settings["showNavigation"]) != "false" {
		t.Fatal("presentation did not survive publication")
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
	if docs != nil || !errors.Is(err, metadata.ErrInvalidChange) || strings.Contains(err.Error(), "sensitive") {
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
		if docs != nil || !errors.Is(err, metadata.ErrInvalidChange) || len(issues) != 1 || issues[0].Code != tc.code || issues[0].Object != "Sample" {
			t.Fatalf("expected %s, got %v", tc.code, issues)
		}
	}
}
