package schema

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func testGroups(sets [][]string) []metadata.IndexGroup {
	groups := make([]metadata.IndexGroup, len(sets))
	for i, fields := range sets {
		groups[i] = metadata.IndexGroup{ID: fmt.Sprintf("g%d", i), Fields: fields, Unique: true}
	}
	return groups
}

func TestCompositeConstraintsFromSettings(t *testing.T) {
	doc := func(sets string) string {
		var keys [][]string
		if err := json.Unmarshal([]byte(sets), &keys); err != nil {
			t.Fatal(err)
		}
		groups, _ := json.Marshal(testGroups(keys))
		return `{"settings":{"indexes":{"groups":` + string(groups) + `}},"fields":{"code":{"type":"short_text"},"parent":{"type":"relation"},"peers":{"type":"relation_many"},"fee":{"type":"currency"},"derived":{"type":"expression"}},"relations":{"parent":{"targets":["Item"]},"peers":{"targets":["Item"]}}}`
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

func TestReorderingIndexGroupsLeavesSQLKeysIntact(t *testing.T) {
	const a = `{"id":"nameRegion","fields":["name","region"],"unique":true}`
	const b = `{"id":"regionCode","fields":["region","code"],"unique":true}`
	projectGroups := func(first, second string) Model {
		t.Helper()
		spec := `{"settings":{"indexes":{"groups":[` + first + "," + second + `]}},"fields":{"region":{"type":"integer"},"code":{"type":"integer"}}}`
		cat := loadObjects(t, map[string]string{"Item": spec})
		model, err := Project(cat)
		if err != nil {
			t.Fatal(err)
		}
		return model
	}
	changes, err := Plan(projectGroups(a, b), projectGroups(b, a))
	if err != nil || len(changes) != 0 {
		t.Fatal(changes, err)
	}
}

func TestUniqueSetLimits(t *testing.T) {
	fields := map[string]any{}
	var groups [][]string
	for i := range 9 {
		field := fmt.Sprintf("field%d", i)
		fields[field] = map[string]any{"type": "currency"}
		groups = append(groups, []string{"name", field})
	}
	for _, tc := range []struct {
		n, width int
		ok       bool
	}{{8, 8, true}, {9, 2, false}, {1, 9, false}} {
		sets := slices.Clone(groups[:tc.n])
		sets[0] = nil
		for i := range tc.width {
			sets[0] = append(sets[0], fmt.Sprintf("field%d", i))
		}
		raw, _ := json.Marshal(map[string]any{"fields": fields, "settings": map[string]any{"indexes": map[string]any{"groups": testGroups(sets)}}})
		_, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Invoice.json": {Data: raw}})
		if (err == nil) != tc.ok {
			t.Errorf("%+v: %v", tc, err)
		}
	}
}
