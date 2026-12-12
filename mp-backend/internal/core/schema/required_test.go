package schema

import (
	"slices"
	"testing"
)

func TestProjectRequiredRelationMembership(t *testing.T) {
	c := loadCatalog(t, `{"fields":{"owners":{"type":"relation_many","settings":{"required":true}},"links":{"type":"parent_many","settings":{"required":true}}},"relations":{"owners":{"targets":["User"]},"links":{"targets":["User","Payment"]}}}`)
	model, err := Project(c)
	if err != nil {
		t.Fatal(err)
	}
	object := ObjectTable("Payment")
	for _, field := range []string{"owners", "links"} {
		edge := RelationTable("Payment", field)
		if !slices.Equal(model.Required[edge], []string{"source_id", "target_id"}) {
			t.Fatalf("%s endpoints lost their own NOT NULL constraints: %v", field, model.Required[edge])
		}
		if _, exists := model.Tables[object][AttributeColumn(field+"Ids")]; exists {
			t.Fatalf("relation membership introduced owner storage: %v", model.Tables[object])
		}
	}
}

func TestProjectConditionalRequirednessLeavesColumnNullable(t *testing.T) {
	c := loadCatalog(t, `{"settings":{"indexes":{"fields":[{"field":"conditional","unique":true}]}},"fields":{
  "condition":{"type":"boolean"},
  "conditional":{"type":"short_text","settings":{"required":true,"rules":{"required":[{"field":"condition","op":"eq","value":true}]}}},
  "fixed":{"type":"short_text","settings":{"required":true,"rules":{"visible":[{"field":"condition","op":"eq","value":true}]}}},
  "owner":{"type":"relation","settings":{"required":true,"rules":{"required":[{"field":"condition","op":"eq","value":true}]}}}
 },"relations":{"owner":{"targets":["User"]}}}`)
	model, err := Project(c)
	if err != nil {
		t.Fatal(err)
	}
	table := ObjectTable("Payment")
	for _, key := range []string{"conditional", "fixed", "name", "ownerId"} {
		if slices.Contains(model.Required[table], AttributeColumn(key)) {
			t.Errorf("%s unexpectedly NOT NULL", key)
		}
	}
	for _, key := range []string{"createdAt", "updatedAt", "createdById", "updatedById"} {
		if !slices.Contains(model.Required[table], AttributeColumn(key)) {
			t.Errorf("%s lost NOT NULL", key)
		}
	}
	if !slices.ContainsFunc(model.Unique[table], func(cols []string) bool { return slices.Equal(cols, []string{AttributeColumn("conditional")}) }) {
		t.Fatal("conditional requiredness suppressed uniqueness")
	}
}
