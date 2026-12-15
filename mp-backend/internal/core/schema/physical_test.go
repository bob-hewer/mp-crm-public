package schema

import (
	"reflect"
	"strings"
	"testing"
)

func TestPhysicalPlanDescribesChangesWithoutSQL(t *testing.T) {
	before := Model{Version: 1, Tables: map[string]map[string]string{"people": {"alias": "text", "name": "text"}}, Required: map[string][]string{"people": {"name"}}, Unique: map[string][][]string{"people": {{"name"}}}}
	after := Model{Version: 1, Tables: map[string]map[string]string{"people": {"alias": "text", "name": "text", "owner": "uuid"}}, References: map[string]map[string]string{"people": {"owner": "people"}}, Required: map[string][]string{"people": {"alias"}}, Indexes: map[string][][]string{"people": {{"owner"}}}}
	changes, err := Plan(before, after)
	want := []TableChange{{Name: "people", Columns: []ColumnChange{{Name: "alias", Required: true}, {Name: "name"}, {Name: "owner", AddType: "uuid"}}, References: []Reference{{Column: "owner", Target: "people"}}, Unique: KeyChanges{Drop: [][]string{{"name"}}}, Indexes: KeyChanges{Add: [][]string{{"owner"}}}}}
	if err != nil || !reflect.DeepEqual(changes, want) {
		t.Fatalf("physical changes = %#v, %v; want %#v", changes, err, want)
	}
}

func TestPlanRefusesDestructiveOrAmbiguousChanges(t *testing.T) {
	old := Model{Tables: map[string]map[string]string{"people": {"boss": "uuid"}, "offices": {}}, References: map[string]map[string]string{"people": {"boss": "people"}}}
	tests := map[string]Model{
		"missing table":     {Tables: map[string]map[string]string{"offices": {}}},
		"removed column":    {Tables: map[string]map[string]string{"people": {}, "offices": {}}},
		"changed type":      {Tables: map[string]map[string]string{"people": {"boss": "text"}, "offices": {}}},
		"removed reference": {Tables: old.Tables},
		"rebound reference": {Tables: old.Tables, References: map[string]map[string]string{"people": {"boss": "offices"}}},
	}
	for name, next := range tests {
		t.Run(name, func(t *testing.T) {
			if _, err := Plan(old, next); err == nil {
				t.Fatal("accepted unsafe migration")
			}
		})
	}
	if _, err := Plan(Model{Tables: old.Tables}, old); err == nil {
		t.Fatal("automatically constrained an existing data column")
	}
}

func TestPlanRejectsInvalidStorageNamesAndTypes(t *testing.T) {
	empty := Model{Tables: map[string]map[string]string{}}
	tests := map[string]Model{
		"outside schema":              {Tables: map[string]map[string]string{"public.people": {}}},
		"publication state collision": {Tables: map[string]map[string]string{"publication_state": {}}},
		"truncated name":              {Tables: map[string]map[string]string{strings.Repeat("x", 64): {}}},
		"id collision":                {Tables: map[string]map[string]string{"people": {"id": "text"}}},
		"system column":               {Tables: map[string]map[string]string{"people": {"ctid": "uuid"}}},
		"bad type":                    {Tables: map[string]map[string]string{"people": {"value": "varchar(10)"}}},
		"reference target missing":    {Tables: map[string]map[string]string{"people": {"boss": "uuid"}}, References: map[string]map[string]string{"people": {"boss": "missing"}}},
		"reference field not uuid":    {Tables: map[string]map[string]string{"people": {"boss": "text"}}, References: map[string]map[string]string{"people": {"boss": "people"}}},
	}
	for name, next := range tests {
		t.Run(name, func(t *testing.T) {
			if _, err := Plan(empty, next); err == nil {
				t.Fatal("invalid model accepted")
			}
		})
	}
}

func TestPlanKeepsIAMIdentityKeys(t *testing.T) {
	for object, field := range map[string]string{"User": "login", "Role": "key"} {
		table, col := ObjectTable(object), AttributeColumn(field)
		prior := Model{Version: RelationIndexVersion, Tables: map[string]map[string]string{table: {col: "text"}}, Unique: map[string][][]string{table: {{col}}}}
		next := prior
		next.Version = ActiveUniqueVersion
		if d, err := Plan(prior, next); err != nil || len(d) != 0 {
			t.Fatal(d, err)
		}
		next.Unique = nil
		if _, err := Plan(prior, next); err == nil {
			t.Fatal("removed protected key", object)
		}
		next.Tables = map[string]map[string]string{table: {col: "text", TrashColumn: "boolean"}}
		if err := next.Validate(); err == nil {
			t.Fatal("activated trash marker on IAM key", object)
		}
	}
}

func TestPlanIdentityAndEdgeConstraints(t *testing.T) {
	tables := map[string]map[string]string{"identities": {"kind": "text"}, "people": {}, "edges": {"source": "uuid", "target": "uuid"}}
	m := Model{Tables: tables, References: map[string]map[string]string{"people": {"id": "identities"}, "edges": {"source": "people", "target": "identities"}}, Required: map[string][]string{"edges": {"source", "target"}, "identities": {"kind"}}, Unique: map[string][][]string{"edges": {{"source", "target"}}}}
	if _, err := Plan(Model{Tables: map[string]map[string]string{}}, m); err != nil {
		t.Fatal(err)
	}
	if steps, err := Plan(m, m); err != nil || len(steps) != 0 {
		t.Fatal("replaying an edge modified its constraints", steps, err)
	}
	identity := Model{Tables: tables, References: map[string]map[string]string{"people": {"id": "identities"}}}
	plain := Model{Tables: tables}
	if _, err := Plan(plain, identity); err == nil {
		t.Fatal("replaced a plain primary key with an identity reference")
	}
	if _, err := Plan(identity, plain); err == nil {
		t.Fatal("removed an identity reference")
	}
}
