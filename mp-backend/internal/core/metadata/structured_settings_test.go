package metadata_test

import (
	"encoding/json"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestSettingDiscoveryPreservesLegacyGroupsWithoutRunningThem(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Payment.json": {Data: []byte(`{"fields":{"stage":{"type":"enum","settings":{"options":["paid",{"key":"due","label":"Due","color":"#abcd00"}],"presentation":{"copyable":false},"rules":{"visible":[{"field":"amount","op":"gt","value":0}],"validation":{"invalidWhen":[{"field":"stage","op":"eq","value":"due"}],"message":"Review payment"}}}},"amount":{"type":"currency"}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/settings/presentation/copyable", "/settings/options/1/label", "/settings/rules/visible", "/settings/rules/validation/message"} {
		if got := c.FieldSetting("Payment", "stage", path); !got.Visible || !got.Editable {
			t.Errorf("%s: %+v", path, got)
		}
	}
	s, ok := c.AvailableTypeSettings("enum")
	if !ok || s["presentation"].Shape.Properties["copyable"].Kind != "boolean" || s["rules"].Shape.Properties["validation"].Properties["message"].Kind != "text" {
		t.Fatal("type does not expose nested settings to manager")
	}
	delete(s["presentation"].Shape.Properties, "copyable")
	again, _ := c.AvailableTypeSettings("enum")
	if again["presentation"].Shape.Properties["copyable"].Kind != "boolean" {
		t.Fatal("client changed shared setting shape")
	}
	readonly, _ := c.AvailableTypeSettings("uuid")
	if len(readonly["rules"].Shape.Properties) != 1 || readonly["rules"].Shape.Properties["visible"].Kind != "array" {
		t.Fatal("generated fields should expose only their visibility condition")
	}
	if _, ok := c.AvailableTypeSettings("absent"); ok {
		t.Fatal("unknown type")
	}
}

func TestPipelineCatalogAppendPreservesPublishedChoices(t *testing.T) {
	const id = "39b524ce-cd0e-4075-ac9e-081efc51cfd9"
	const source = `"optionSource":{"kind":"catalog","catalogId":"` + id + `"}`
	const field = `{"type":"enum","settings":{` + source + `}}`
	const original = `"new",{"key":"won","label":"Won"},"lost"`
	for _, shared := range []bool{false, true} {
		fields := `"step":` + field
		if shared {
			fields += `,"copy":` + field
		}
		c, err := metadata.Load(resources.Factory(), fstest.MapFS{
			"definition/catalogs/" + id + ".json": {Data: []byte(`{"name":"Steps","options":[` + original + `]}`)},
			"definition/objects/Proposal.json":    {Data: []byte(`{"fields":{` + fields + `}}`)},
		})
		if err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			pipeline, options string
			allowed           bool
		}{
			{`{"field":"step"}`, original + `,"later"`, !shared},
			{`{"field":"stage","selector":"step"}`, original + `,"later"`, !shared},
			{`{"field":"other"}`, original + `,"later"`, false},
			{`{"field":"step"}`, `"new","won","lost","later"`, false},
			{`{"field":"step"}`, `"new","lost"`, false},
		} {
			objects := map[string]json.RawMessage{"Proposal": json.RawMessage(`{"settings":{"pipeline":` + tc.pipeline + `},"fields":{"step":{"type":"enum","settings":{` + source + `,"options":[` + tc.options + `]}}}}`)}
			lists := map[string]json.RawMessage{}
			if err := c.SplitInlineCatalogs(objects, lists); (err == nil) != tc.allowed || (lists[id] != nil) != tc.allowed {
				t.Fatal(shared, tc, err)
			}
		}
	}
}

func TestPipelineCatalogProjectionMatchesCardCreation(t *testing.T) {
	const stage = "39b524ce-cd0e-4075-ac9e-081efc51cfd9"
	const selector = "39b524ce-cd0e-4075-ac9e-081efc51cfd8"
	const shared = "39b524ce-cd0e-4075-ac9e-081efc51cfd7"
	const single = "39b524ce-cd0e-4075-ac9e-081efc51cfd6"
	source := func(id string) string {
		return `"optionSource":{"kind":"catalog","catalogId":"` + id + `"}`
	}
	const graph = `"stages":[{"key":"new","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
		"transitions":[{"from":"new","to":"won"},{"from":"new","to":"lost"}]`
	files := fstest.MapFS{
		"definition/objects/Proposal.json": {Data: []byte(`{"settings":{"pipeline":{
			"field":"phase","selector":"flow","key":"sales",` + graph + `,
			"alternatives":[{"key":"support",` + graph + `}]
		}},"fields":{
			"phase":{"type":"enum","settings":{` + source(stage) + `}},
			"flow":{"type":"enum","settings":{"defaultValue":"sales",` + source(selector) + `}},
			"channel":{"type":"enum","settings":{` + source(shared) + `}}
		}}`)},
	}
	fields := map[string]json.RawMessage{}
	ids := map[string]string{"phaseCopy": stage, "flowCopy": selector, "channelCopy": shared, "priority": single}
	for name, id := range ids {
		options := `["new","won","lost"]`
		if id == selector {
			options = `["sales","support"]`
		}
		files["definition/catalogs/"+id+".json"] = &fstest.MapFile{Data: []byte(`{"name":"` + name + `","options":` + options + `}`)}
		fields[name] = json.RawMessage(`{"type":"multi_enum","settings":{"allowCustomOptions":true,` + source(id) + `}}`)
	}
	data, err := json.Marshal(map[string]any{"fields": fields})
	if err != nil {
		t.Fatal(err)
	}
	files["definition/objects/Invoice.json"] = &fstest.MapFile{Data: data}
	c, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	view := c.ManagerView()
	for field, id := range ids {
		bound := id == stage || id == selector
		list, ok := view.OptionCatalogs[id]
		if !ok || list.PipelineBound != bound || list.ReadOnly || list.MultiUse != (id != single) {
			t.Errorf("%s: unexpected catalog flags %+v", field, list)
		}
		want := id
		if bound {
			want = ""
		}
		if got := c.CustomOptionCatalog("Invoice", field); got != want {
			t.Errorf("%s: expected custom option catalog %q, got %q", field, want, got)
		}
	}
}

func TestMalformedStructuredMetadataIsRejected(t *testing.T) {
	for _, settings := range []string{
		`{"presentation":{"copiable":false}}`, `{"presentation":{"copyable":1}}`,
		`{"options":[{"key":"one"}]}`, `{"options":["one",{"key":"one","label":"Duplicate"}]}`,
		`{"rules":{"validation":{"invalidWhen":[{}]}}}`,
	} {
		fsys := fstest.MapFS{"definition/objects/Item.json": {Data: []byte(`{"fields":{"status":{"type":"enum","settings":` + settings + `}}}`)}}
		if _, err := metadata.Load(resources.Factory(), fsys); err == nil {
			t.Errorf("accepted malformed settings %s", settings)
		}
	}
}
