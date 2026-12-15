package metadata_test

import (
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
