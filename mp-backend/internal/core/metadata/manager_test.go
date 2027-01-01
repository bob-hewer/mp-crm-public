package metadata

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

func TestUseOfSystemValuesAndManualRelationTargets(t *testing.T) {
	c, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	u := c.ObjectUse("User")
	if !u.Visible || u.Navigation || !u.Relatable || !u.ManualRelationTarget || !u.Filterable || !u.Calculable {
		t.Fatalf("User use %+v", u)
	}
	if got := c.FieldUse("User", "userType"); got != (UseAccess{Visible: true, Filterable: true}) {
		t.Fatalf("userType use %+v", got)
	}
	if got := c.AttributeUse("User", "userType"); got != (UseAccess{Visible: true, Filterable: true}) {
		t.Fatalf("userType attribute use %+v", got)
	}
	if c.FieldUse("User", "passwordHash") != (UseAccess{}) || c.AttributeUse("User", "passwordHash") != (UseAccess{}) {
		t.Fatal("password hash permits use")
	}
	if c.ObjectUse("Missing") != (ObjectUseAccess{}) || c.FieldUse("User", "missing") != (UseAccess{}) || c.AttributeUse("User", "missing") != (UseAccess{}) {
		t.Fatal("unknown metadata gained capabilities")
	}
	// Ordinary object references remain available even though User is absent from navigation.
	if got := c.Definitions().Objects["User"].Relations["createdBy"].Targets; len(got) != 1 || got[0] != "User" {
		t.Fatal(got)
	}
}

func TestHiddenFieldRemainsConfigurableAndCalculable(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Ticket.json": `{"fields":{"stage":{"type":"enum","settings":{"options":["ready"],"hidden":true}}}}`,
		"definition/objects/User.json":   `{"fields":{"userType":{"settings":{"hidden":true}}}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	for key, typ := range d.FieldTypes {
		switch key {
		case "createdAt", "createdBy", "updatedAt", "updatedBy":
			continue
		}
		if typ.Settings["hidden"].Kind != "boolean" {
			t.Errorf("%s lacks a boolean hidden setting", key)
		}
	}
	if got := c.FieldSetting("Ticket", "stage", "/settings/hidden"); !got.Visible || !got.Editable || string(d.Objects["Ticket"].Fields["stage"].Settings["hidden"]) != "true" {
		t.Fatalf("cannot configure a hidden enum: %+v", got)
	}
	if got := c.FieldUse("Ticket", "stage"); got.Visible || !got.Calculable || got != c.AttributeUse("Ticket", "stage") {
		t.Fatalf("field or attribute visibility affected calculation use: %+v", got)
	}
	if got := c.FieldSetting("User", "userType", "/settings/hidden"); got.Visible || got.Editable || !c.FieldUse("User", "userType").Visible {
		t.Fatalf("factory user type is no longer protected: %+v", got)
	}
}

func TestUseIntersectsObjectTypeFieldAndAttributeRole(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Note.json": `{"fields":{"owner":{"type":"relation"}},"relations":{"owner":{"targets":["User"]}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	p := d.Protection["objects/Note"]
	p.ObjectUse.Visible = false
	f := p.Fields["owner"]
	f.Use = &UseAccess{Visible: true, Filterable: true, Calculable: true}
	f.Attributes = map[string]AttributeProtection{"id": {Use: &UseAccess{Visible: true, Filterable: true}}}
	p.Fields["owner"] = f
	d.Protection["objects/Note"] = p
	typ := d.Protection["field-types/relation"]
	typ.Attributes = map[string]AttributeProtection{"id": {Use: &UseAccess{Visible: true, Calculable: true}}}
	d.Protection["field-types/relation"] = typ
	c, err = Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	if got := c.FieldUse("Note", "owner"); got != (UseAccess{Filterable: true, Calculable: true}) {
		t.Fatalf("field rights: %+v", got)
	}
	if got := c.AttributeUse("Note", "ownerId"); got != (UseAccess{}) {
		t.Fatalf("ID rights: %+v", got)
	}
	if got := c.AttributeUse("Note", "ownerName"); got != (UseAccess{Filterable: true, Calculable: true}) {
		t.Fatalf("name rights: %+v", got)
	}
	if !c.FieldAccess("Note", "owner").Open {
		t.Fatal("usage restrictions closed field settings")
	}
	*d.Protection["field-types/relation"].Attributes["id"].Use = UseAccess{Visible: true, Filterable: true, Calculable: true}
	if c.AttributeUse("Note", "ownerId") != (UseAccess{}) {
		t.Fatal("mutable snapshot changed attribute use")
	}
}

func TestComponentRestrictionSurvivesWiderFieldAndAttributePolicy(t *testing.T) {
	catalog, err := Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	d := catalog.Definitions()
	fields := d.Protection["objects/Task"].Fields
	f := fields["duration"]
	full := UseAccess{Visible: true, Filterable: true, Calculable: true}
	f.Use = &full
	f.Attributes = map[string]AttributeProtection{"value": {Use: &full}}
	fields["duration"] = f
	d.Protection["field-types/integer"].Use.ComponentOnly = true
	catalog, err = Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	want := full
	want.ComponentOnly = true
	if catalog.FieldUse("Task", "duration") != want || catalog.AttributeUse("Task", "duration") != want {
		t.Fatal("field or attribute policy relaxed the type restriction")
	}
}

func TestFieldTypeCanRestrictSettingsOnCustomFields(t *testing.T) {
	f := sourceFactory()
	f["protection/field-types/text.json"] = &fstest.MapFile{Data: []byte(`{"composition":{},"field":{"visible":true,"open":true},"settings":{"default":{"visible":true,"editable":true},"properties":{"/settings/label":{"visible":true,"editable":false}}}}`)}
	for _, test := range []struct{ path, data string }{
		{"definition/objects/Note.json", `{"fields":{"title":{"type":"text","settings":{"label":"New"}}}}`},
		{"definition/objects/User.json", `{"fields":{"email":{"settings":{"label":"New"}}}}`},
		{"definition/objects/User.json", `{"fields":{"alias":{"type":"text","settings":{"label":"New"}}}}`},
	} {
		d, err := readDefinitions(f, sourceFiles(map[string]string{test.path: test.data}))
		if err != nil {
			t.Fatal(err)
		}
		for _, field := range d.Objects[definitionName(test.path)].Fields {
			if string(field.Settings["label"]) == `"New"` {
				t.Fatal("closed field type label was overridden")
			}
		}
	}
}

func TestClosedUserAndTypedProtectionRejectSourceChanges(t *testing.T) {
	cases := []struct{ file, source string }{
		{"definition/objects/User.json", `{"fields":{"nickname":{"type":"short_text"}}}`},
		{"definition/objects/User.json", `{"settings":{"titleField":"login"}}`},
		{"definition/objects/Ticket.json", `{"fields":{"status":{"type":"enum","settings":{"systemManaged":true}}}}`},
		{"definition/objects/Ticket.json", `{"objectUse":{"navigation":true}}`},
		{"definition/field-types/short_text.json", `{"use":{"filterable":false}}`},
		{"protection/objects/Ticket.json", `{"visible":true}`},
	}
	for _, tc := range cases {
		c, err := Load(resources.Factory(), sourceFiles(map[string]string{tc.file: tc.source}))
		if strings.Contains(tc.source, "objectUse") || !strings.HasPrefix(tc.file, "definition/objects/") {
			if err == nil {
				t.Fatalf("invalid source accepted %s", tc.source)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if _, _, ok := c.RecordField("User", "nickname"); ok || string(c.Definitions().Objects["User"].Settings["titleField"]) != `"name"` {
			t.Fatal("protected User override applied")
		}
		if field, _, ok := c.RecordField("Ticket", "status"); ok && field.Settings["systemManaged"] != nil {
			t.Fatal("protected type setting applied")
		}
	}
	f := sourceFactory()
	f["protection/objects/User.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"objectUse":{"manualRelationTargt":true}}`)}
	if _, err := readDefinitions(f, nil); err == nil {
		t.Fatal("unknown object-use flag accepted")
	}
}

func TestIndividualNestedPropertiesCannotBeReplacedThroughParent(t *testing.T) {
	f := sourceFactory()
	f["definition/objects/Map.json"] = &fstest.MapFile{Data: []byte(`{"settings":{"display":{"color":"red","private":"value"}}}`)}
	f["protection/objects/Map.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"settings":{"/settings/display":{"visible":true,"editable":true},"/settings/display/private":{"visible":false,"editable":false}}}`)}
	const filename = "definition/objects/Map.json"
	for _, s := range []string{`{"settings":{"display":"replace"}}`, `{"settings":{"display":{"private":"x"}}}`, `{"settings":{"display":[]}}`} {
		got, err := readDefinitions(f, sourceFiles(map[string]string{filename: s}))
		if err != nil || string(got.Objects["Map"].Settings["display"]) != `{"color":"red","private":"value"}` {
			t.Fatalf("protected display changed: %s, %v", s, err)
		}
	}
	d, err := readDefinitions(f, sourceFiles(map[string]string{filename: `{"settings":{"display":{"color":"blue"}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(d.Objects["Map"].Settings["display"]); got != `{"color":"blue","private":"value"}` {
		t.Fatal(got)
	}
	p := d.Protection["objects/Map"]
	if nodeSetting(p, "/settings/display").Visible || !nodeSetting(p, "/settings/display/color").Editable {
		t.Fatal("nested protection did not distinguish aggregate and leaf")
	}
}

func TestSettingVisibilityAndEditabilityAreIndependent(t *testing.T) {
	f := sourceFactory()
	f["definition/objects/Example.json"] = &fstest.MapFile{Data: []byte(`{"settings":{"a":1,"b":2,"c":3,"d":4}}`)}
	f["protection/objects/Example.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"settings":{"/settings/a":{"visible":true,"editable":true},"/settings/b":{"visible":false,"editable":true},"/settings/c":{"visible":true,"editable":false},"/settings/d":{"visible":false,"editable":false}}}`)}
	for _, test := range []struct {
		name string
		want SettingAccess
	}{{"a", SettingAccess{true, true}}, {"b", SettingAccess{false, true}}, {"c", SettingAccess{true, false}}, {"d", SettingAccess{false, false}}} {
		t.Run(test.name, func(t *testing.T) {
			d, err := readDefinitions(f, nil)
			if err != nil {
				t.Fatal(err)
			}
			if got := nodeSetting(d.Protection["objects/Example"], "/settings/"+test.name); got != test.want {
				t.Fatalf("setting access: %+v", got)
			}
			d, err = readDefinitions(f, sourceFiles(map[string]string{"definition/objects/Example.json": `{"settings":{"` + test.name + `":42}}`}))
			if err != nil || (string(d.Objects["Example"].Settings[test.name]) == "42") != test.want.Editable {
				t.Fatalf("write: %v", err)
			}
		})
	}
}

func TestEmptyFactoryPolicyDoesNotPreventIndependentCustomDefinition(t *testing.T) {
	d, err := readDefinitions(fstest.MapFS{}, sourceFiles(map[string]string{"definition/objects/Example.json": `{}`}))
	if err != nil {
		t.Fatal(err)
	}
	if !d.Protection["objects/Example"].Open {
		t.Fatal("missing custom policy defaults")
	}
}

func TestTypeRestrictionOnOneListElementPreservesPermittedSiblings(t *testing.T) {
	f := sourceFiles(map[string]string{
		"definition/field-types/choice.json": `{"settings":{"options":{"kind":"textList"}},"attributes":[{"role":"value","kind":"text","storage":"column","suffix":""}]}`,
		"protection/field-types/choice.json": `{"composition":{},"field":{"visible":true,"open":true},"settings":{"default":{"visible":true,"editable":true},"properties":{"/settings/options/0":{"visible":true,"editable":false}}}}`,
		"definition/objects/Example.json":    `{"fields":{"status":{"type":"choice","settings":{"options":["fixed","old"]}}}}`,
		"protection/objects/Example.json":    `{"visible":true,"open":true,"fields":{"status":{"visible":true,"open":true,"settings":{"/settings/options":{"visible":true,"editable":true}}}}}`,
	})
	patch := func(values string) fstest.MapFS {
		return sourceFiles(map[string]string{"definition/objects/Example.json": `{"fields":{"status":{"settings":{"options":` + values + `}}}}`})
	}
	d, err := readDefinitions(f, patch(`["fixed","new"]`))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(d.Objects["Example"].Fields["status"].Settings["options"]); got != `["fixed","new"]` {
		t.Fatal(got)
	}
	if d, err := readDefinitions(f, patch(`["changed","new"]`)); err != nil || string(d.Objects["Example"].Fields["status"].Settings["options"]) != `["fixed","new"]` {
		t.Fatal("changed the fixed entry")
	}
}

func TestClosedFactoryDefinitionRejectsEvenAnUnchangedUpload(t *testing.T) {
	f := sourceFactory()
	for _, s := range []string{`{}`, `{"attributes":[{"kind":"text","role":"value","storage":"column","suffix":""}]}`} {
		if _, err := readDefinitions(f, sourceFiles(map[string]string{"definition/field-types/text.json": s})); err == nil {
			t.Fatal("closed type accepted an uploaded override")
		}
	}
}

func TestRelationTargetSetHasNoPositionBasedPolicy(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Note.json": `{"fields":{"owner":{"type":"parent"}},"relations":{"owner":{"targets":["User","Note"]}}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	if got := c.FieldSetting("Note", "owner", "/relation/targets"); got != (SettingAccess{Visible: true, Editable: true}) {
		t.Fatalf("complete target set should be configurable: %+v", got)
	}
	for _, pointer := range []string{"/relation/targets/0", "/relation/targets/1"} {
		if got := c.FieldSetting("Note", "owner", pointer); got != (SettingAccess{}) {
			t.Errorf("position %s has rights %+v", pointer, got)
		}
		d := c.Definitions()
		d.Protection["objects/Note"].Fields["owner"].Settings[pointer] = SettingAccess{Visible: true, Editable: true}
		if _, err := Compile(d); err == nil {
			t.Errorf("accepted a policy for target position %s", pointer)
		}
	}
}

func TestClosedFieldTypeCannotBeOpenedOrChangedByLocalPolicy(t *testing.T) {
	f := sourceFactory()
	f["protection/field-types/text.json"] = &fstest.MapFile{Data: []byte(`{"composition":{},"field":{"visible":true,"open":false},"settings":{"default":{"visible":true,"editable":true}}}`)}
	d, err := readDefinitions(f, nil)
	if err != nil {
		t.Fatal(err)
	}
	c := Catalog{definitions: d.Definitions}
	if got := c.FieldAccess("User", "email"); got != (ManagerAccess{Visible: true}) {
		t.Fatalf("closed field type opened: %+v", got)
	}
	if got := c.FieldSetting("User", "email", "/settings/label"); got != (SettingAccess{}) {
		t.Fatalf("closed setting: %+v", got)
	}
	for _, tc := range []struct{ file, source string }{
		{"definition/objects/User.json", `{"fields":{"email":{"settings":{"label":"New"}}}}`},
		{"definition/objects/User.json", `{"fields":{"email":{"type":"custom"}}}`},
		{"definition/objects/Contact.json", `{"fields":{"title":{"type":"text"}}}`},
		{"definition/field-types/text.json", `{}`},
	} {
		fs := sourceFiles(map[string]string{tc.file: tc.source, "definition/field-types/custom.json": `{"attributes":[{"role":"value","kind":"text","storage":"column","suffix":""}]}`})
		applied, err := readDefinitions(f, fs)
		if strings.HasPrefix(tc.file, "definition/field-types/") {
			if err == nil {
				t.Fatal("factory type replaced")
			}
			continue
		}
		if err != nil || !reflect.DeepEqual(applied.Objects["User"], d.Objects["User"]) {
			t.Fatalf("modified protected field: %v", err)
		}
		if _, used := applied.Objects["Contact"].Fields["title"]; used {
			t.Fatal("closed field type used for a new field")
		}
	}
}

func TestTypePropertyRestrictionAlsoAppliesToSeparateRelationsAndRetyping(t *testing.T) {
	f := sourceFactory()
	f["definition/field-types/link.json"] = &fstest.MapFile{Data: []byte(`{"relation":"parent","attributes":[]}`)}
	f["protection/field-types/link.json"] = &fstest.MapFile{Data: []byte(`{"composition":{},"field":{"visible":true,"open":true},"settings":{"default":{"visible":true,"editable":true},"properties":{"/relation":{"visible":true,"editable":false},"/type":{"visible":true,"editable":false}}}}`)}
	f["definition/objects/Note.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"owner":{"type":"link"}},"relations":{"owner":{"targets":["User"]}}}`)}
	f["protection/objects/Note.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"fields":{"owner":{"visible":true,"open":true,"settings":{"/type":{"visible":true,"editable":true},"/relation":{"visible":true,"editable":true}}}}}`)}
	d, err := readDefinitions(f, nil)
	if err != nil {
		t.Fatal(err)
	}
	c := Catalog{definitions: d.Definitions}
	for _, path := range []string{"/type", "/relation", "/relation/targets"} {
		if got := c.FieldSetting("Note", "owner", path); got != (SettingAccess{Visible: true}) {
			t.Fatalf("%s: %+v", path, got)
		}
	}
	for _, src := range []string{`{"fields":{"owner":{"type":"text"}}}`, `{"relations":{"owner":{"targets":["Note"]}}}`} {
		if v, err := readDefinitions(f, sourceFiles(map[string]string{"definition/objects/Note.json": src})); err != nil || v.Objects["Note"].Fields["owner"].Type != "link" || !slices.Equal(v.Objects["Note"].Relations["owner"].Targets, []string{"User"}) {
			t.Fatal("type limits bypassed", src)
		}
	}
}

func TestCredentialMarkerBlocksEveryUseEvenForOrdinaryFieldType(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Note.json": `{"fields":{"token":{"type":"short_text"}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	f := d.Objects["Note"].Fields["token"]
	f.Settings = map[string]json.RawMessage{"access": json.RawMessage(`"credential"`)}
	d.Objects["Note"].Fields["token"] = f
	c, err = Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	if c.FieldUse("Note", "token") != (UseAccess{}) || c.AttributeUse("Note", "token") != (UseAccess{}) {
		t.Fatal("credential can be read, filtered or calculated")
	}
}

func TestTypeDefaultsAllowSpecificExceptionsWithoutOverridingAnExplicitParent(t *testing.T) {
	f := sourceFactory()
	f["definition/field-types/text.json"] = &fstest.MapFile{Data: []byte(`{"settings":{"label":{"kind":"text"},"options":{"kind":"textList"},"exportable":{"kind":"boolean"}},"attributes":[{"role":"value","kind":"text","storage":"column","suffix":""}]}`)}
	f["definition/objects/User.json"] = &fstest.MapFile{Data: []byte(`{"fields":{"email":{"type":"text","settings":{"label":"Email","options":["fixed","old"],"exportable":false}}}}`)}
	f["protection/objects/User.json"] = &fstest.MapFile{Data: []byte(`{"visible":true,"open":true,"fields":{"email":{"visible":true,"open":true,"settings":{"/settings/label":{"visible":true,"editable":true},"/settings/options":{"visible":true,"editable":true},"/settings/exportable":{"visible":true,"editable":true}}}}}`)}
	policy := func(parent string) {
		f["protection/field-types/text.json"] = &fstest.MapFile{Data: []byte(`{"composition":{},"field":{"visible":true,"open":true},"settings":{"default":{"visible":false,"editable":false},"properties":{` + parent + `"/settings/label":{"visible":true,"editable":true},"/settings/options/1":{"visible":true,"editable":true}}}}`)}
	}
	patch := func(settings string) fstest.MapFS {
		return sourceFiles(map[string]string{"definition/objects/User.json": `{"fields":{"email":{"settings":` + settings + `}}}`})
	}
	policy("")
	d, err := readDefinitions(f, patch(`{"label":"Mail","options":["fixed","new"]}`))
	if err != nil {
		t.Fatal(err)
	}
	c := Catalog{definitions: d.Definitions}
	for _, path := range []string{"/settings/label", "/settings/options/1"} {
		if got := c.FieldSetting("User", "email", path); got != (SettingAccess{true, true}) {
			t.Fatalf("%s: %+v", path, got)
		}
	}
	if got := c.FieldSetting("User", "email", "/settings/exportable"); got != (SettingAccess{}) {
		t.Fatal("unlisted property allowed", got)
	}
	if d, err := readDefinitions(f, patch(`{"exportable":true}`)); err != nil || string(d.Objects["User"].Fields["email"].Settings["exportable"]) == "true" {
		t.Fatal("unlisted setting overwritten")
	}
	policy(`"/settings/options":{"visible":true,"editable":false},`)
	if d, err := readDefinitions(f, patch(`{"options":["fixed","new"]}`)); err != nil || string(d.Objects["User"].Fields["email"].Settings["options"]) == `["fixed","new"]` {
		t.Fatal("exception broadened an explicit parent's restriction")
	}
}

func TestCompositionFieldAndAttributeMetadataAccessAreIndependent(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Payment.json": `{"fields":{"amount":{"type":"currency"}}}`}))
	if err != nil {
		t.Fatal(err)
	}
	d := c.Definitions()
	p := d.Protection["field-types/currency"]
	p.Composition = &SettingAccess{Visible: true, Editable: false}
	p.Attributes = map[string]AttributeProtection{"value": {Visible: true, Open: true}, "currency": {Visible: true, Open: false}}
	d.Protection["field-types/currency"] = p
	obj := d.Protection["objects/Payment"]
	f := obj.Fields["amount"]
	f.Attributes = map[string]AttributeProtection{"value": {Visible: true, Open: false}, "currency": {Visible: true, Open: true}}
	obj.Fields["amount"] = f
	d.Protection["objects/Payment"] = obj
	c, err = Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	if got := c.TypeCompositionAccess("currency"); got != (SettingAccess{Visible: true}) {
		t.Fatalf("composition %+v", got)
	}
	if !c.FieldAccess("Payment", "amount").Open {
		t.Fatal("field manager was closed by attribute restriction")
	}
	for _, key := range []string{"amountValue", "amountCurrency"} {
		if got := c.AttributeAccess("Payment", key); got != (ManagerAccess{Visible: true}) {
			t.Fatalf("%s metadata access %+v", key, got)
		}
		if got := c.AttributeUse("Payment", key); !got.Visible || !got.Filterable || !got.Calculable {
			t.Fatalf("metadata access changed data use %+v", got)
		}
	}
	if c.TypeCompositionAccess("missing") != (SettingAccess{}) || c.AttributeAccess("Payment", "missing") != (ManagerAccess{}) {
		t.Fatal("unknown metadata gained access")
	}
	// A type can expose its composition independently of access to the field.
	p = d.Protection["field-types/currency"]
	p.Open = false
	p.Visible = false
	p.Attributes = nil
	d.Protection["field-types/currency"] = p
	c, err = Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	if !c.TypeCompositionAccess("currency").Visible || c.FieldAccess("Payment", "amount").Visible || c.AttributeAccess("Payment", "amountValue").Visible {
		t.Fatal("composition access leaked to field or attribute manager")
	}
}

func TestSparseFactoryFieldOverrideFollowsRelease(t *testing.T) {
	factory := aclFactoryFiles(t)
	const source = `{"fields":{"name":{"settings":{"description":"Override","required":false}}}}`
	const want = `{"fields":{"name":{"settings":{"description":"Override"}}}}`
	input := map[string]json.RawMessage{"Task": json.RawMessage(source)}
	check := func(enabled bool) {
		t.Helper()
		current, err := Load(factory, nil)
		if err != nil {
			t.Fatal(err)
		}
		if current.FieldSetting("Task", "name", "/settings/description").Editable != enabled {
			t.Fatal("wrong editor access")
		}
		checked, err := current.ManagerOverrides(factory, nil, input)
		if err != nil {
			t.Fatal(err)
		}
		imported, err := ObjectOverrides(factory, nil, input)
		if err != nil || !reflect.DeepEqual(checked, imported) {
			t.Fatalf("import protection differs: %v %s", err, imported)
		}
		if enabled && string(checked["Task"]) != want || !enabled && checked["Task"] != nil {
			t.Fatalf("unexpected override: %s", checked["Task"])
		}
		updated, err := LoadObjects(factory, nil, checked)
		if err != nil {
			t.Fatal(err)
		}
		name := updated.Definitions().Objects["Task"].Fields["name"]
		if string(name.Settings["required"]) != "true" || (name.Settings["description"] != nil) != enabled {
			t.Fatalf("wrong effective definition: %s", name.Settings)
		}
		cleared, err := updated.ManagerOverrides(factory, nil, map[string]json.RawMessage{"Task": json.RawMessage(`{}`)})
		if err != nil || cleared["Task"] != nil {
			t.Fatal("override did not reset", err)
		}
	}
	check(false)
	policy := factory["protection/objects/Task.json"]
	var doc map[string]any
	if err := json.Unmarshal(policy.Data, &doc); err != nil {
		t.Fatal(err)
	}
	doc["fields"].(map[string]any)["name"] = map[string]any{"visible": true, "open": true, "settings": map[string]any{
		"/settings/description": map[string]bool{"visible": true, "editable": true},
	}}
	policy.Data, _ = json.Marshal(doc)
	check(true)
}
