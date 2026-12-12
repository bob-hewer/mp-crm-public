package schema

import (
	"slices"
	"testing"
)

func TestBusinessIndexesReuseCompatibleKeys(t *testing.T) {
	cat := loadObjects(t, map[string]string{"Customer": `{
 "settings":{"indexes":{"fields":[
 {"field":"name","unique":true,"dedup":true},
 {"field":"email","unique":true,"dedup":true},
 {"field":"phone","dedup":true},
 {"field":"status"},
 {"field":"parent","dedup":true}],
 "groups":[{"id":"parentStatus","fields":["parent","status"],"unique":true}
 ]}},
 "fields":{"email":{"type":"email"},"phone":{"type":"phone"},"status":{"type":"integer"},"parent":{"type":"relation"}},
 "relations":{"parent":{"targets":["Customer"]}}}`})
	m, err := Project(cat)
	if err != nil {
		t.Fatal(err)
	}
	table := ObjectTable("Customer")
	if err = m.Validate(); err != nil {
		t.Fatal(err)
	}
	if len(m.Folded[table]) != 1 || !slices.Equal(m.Folded[table][0], []string{"a_name"}) || len(m.Unique[table]) != 3 {
		t.Fatal(m.Folded[table], m.Unique[table])
	}
	indexes := m.Indexes[table]
	for _, col := range []string{"a_status", "a_phone", "a_parent_id"} {
		if !coversColumn(indexes, col) {
			t.Fatal(col, indexes)
		}
	}
	if len(indexes) != 5 || coversColumn(indexes, "a_email") || coversColumn(indexes, "a_name") {
		t.Fatal("redundant index", indexes)
	}
	bad := m
	bad.Folded = map[string][][]string{table: {{"a_status"}}}
	if bad.Validate() == nil {
		t.Fatal("folded a nontext key")
	}
}
