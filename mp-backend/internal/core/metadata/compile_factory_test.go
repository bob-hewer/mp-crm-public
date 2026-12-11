package metadata_test

import (
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestFactoryDeclaresAvailableSettingsForItsFields(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/objects/Lead.json": {Data: []byte(`{"fields":{"title":{"type":"short_text","settings":{"maxLength":40}},"priority":{"type":"enum","settings":{"options":["medium","high"]}},"owners":{"type":"relation_many"}},"relations":{"owners":{"targets":["User"]}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	title, _ := c.AvailableSettings("Lead", "title")
	if title["maxLength"].Kind != "integer" || title["maxLength"].Minimum == nil || *title["maxLength"].Minimum != 1 || title["label"].Kind != "text" {
		t.Fatalf("text setting declarations: %#v", title)
	}
	priority, _ := c.AvailableSettings("Lead", "priority")
	if priority["options"].Kind != "optionList" || priority["required"].Kind != "boolean" {
		t.Fatalf("enum setting declarations: %#v", priority)
	}
	owners, _ := c.AvailableSettings("Lead", "owners")
	if owners["required"].Kind != "boolean" {
		t.Fatal("multiple references must declare the record requirement")
	}
}
