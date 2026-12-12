package schema

import (
	"encoding/json"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestCompositeConstraintsFromSettings(t *testing.T) {
	doc := func(sets string) string {
		return `{"settings":{"uniqueSets":` + sets + `},"fields":{"code":{"type":"short_text"},"parent":{"type":"relation"},"peers":{"type":"relation_many"},"fee":{"type":"currency"},"derived":{"type":"expression"}},"relations":{"parent":{"targets":["Item"]},"peers":{"targets":["Item"]}}}`
	}
	for _, sets := range []string{`[["code"]]`, `[["missing","code"]]`, `[["code","code"]]`, `[["code","name"],["name","code"]]`, `[["peers","code"]]`, `[["code","createdAt"]]`, `[["code","derived"]]`} {
		_, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Item.json": {Data: []byte(doc(sets))}})
		if err == nil {
			t.Errorf("accepted %s", sets)
		}
	}
	before := loadObjects(t, map[string]string{"Item": doc(`[]`)})
	after := loadObjects(t, map[string]string{"Item": doc(`[["parent","fee","code"]]`)})
	old, _ := json.Marshal(before.Definitions())
	next, _ := json.Marshal(after.Definitions())
	if err := CheckTransition(old, next); err != nil {
		t.Fatal(err)
	}
	model, err := Project(after)
	if err != nil {
		t.Fatal(err)
	}
	groups := model.Unique[ObjectTable("Item")]
	if len(groups) != 1 || !slices.Equal(groups[0], []string{AttributeColumn("parentId"), AttributeColumn("feeValue"), AttributeColumn("feeCurrency"), AttributeColumn("code")}) {
		t.Fatalf("unique sets: %v", groups)
	}
}
