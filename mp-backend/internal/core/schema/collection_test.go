package schema

import (
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
	"testing"
	"testing/fstest"
)

func TestCompoundCollectionUsesOneColumnAndLinkValuesStayOnEdges(t *testing.T) {
	f := fstest.MapFS{
		"definition/field-types/pair.json":  {Data: []byte(`{"collection":true,"attributes":[{"role":"a","suffix":"A","kind":"text","storage":"column"},{"role":"b","suffix":"B","kind":"text","storage":"column"}]}`)},
		"definition/field-types/links.json": {Data: []byte(`{"relation":"many","attributes":[{"role":"id","suffix":"Ids","kind":"json","storage":"reference"},{"role":"name","suffix":"Names","kind":"json","storage":"derived"},{"role":"label","suffix":"Labels","kind":"text","storage":"column"}]}`)},
		"definition/objects/Batch.json":     {Data: []byte(`{"fields":{"pairs":{"type":"pair"},"users":{"type":"links"}},"relations":{"users":{"targets":["User"]}}}`)},
	}
	c, err := metadata.Load(resources.Factory(), f)
	if err != nil {
		t.Fatal(err)
	}
	model, err := Project(c)
	if err != nil {
		t.Fatal(err)
	}
	table := model.Tables[ObjectTable("Batch")]
	edge := model.Tables[RelationTable("Batch", "users")]
	if table[AttributeColumn("pairs")] != "jsonb" || table[AttributeColumn("pairsA")] != "" || table[AttributeColumn("usersLabels")] != "" || edge[AttributeColumn("usersLabels")] != "text" {
		t.Fatalf("incorrect bindings: record %v, edge %v", table, edge)
	}
}
