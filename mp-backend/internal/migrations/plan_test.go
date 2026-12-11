package migrations

import (
	"slices"
	"strings"
	"testing"
)

func TestPlanAdditionsWithForwardAndSelfReferences(t *testing.T) {
	old := Model{Tables: map[string]map[string]string{"people": {"label": "text"}}}
	next := Model{Tables: map[string]map[string]string{"people": {"label": "text", "manager": "uuid", "office": "uuid"}, "offices": {"opened": "date"}}, References: map[string]map[string]string{"people": {"manager": "people", "office": "offices"}}}
	steps, err := plan(old, next)
	if err != nil {
		t.Fatal(err)
	}
	if len(steps) != 5 {
		t.Fatalf("want 1 table, 2 columns and 2 foreign keys, got %v", steps)
	}
	noop, err := plan(next, next)
	if err != nil || len(noop) != 0 {
		t.Fatalf("replay: %v, %v", noop, err)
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
			if _, err := plan(old, next); err == nil {
				t.Fatal("accepted unsafe migration")
			}
		})
	}
	if _, err := plan(Model{Tables: old.Tables}, old); err == nil {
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
			if _, err := plan(empty, next); err == nil {
				t.Fatal("invalid model accepted")
			}
		})
	}
}

func TestPlanIdentityAndEdgeConstraints(t *testing.T) {
	tables := map[string]map[string]string{"identities": {"kind": "text"}, "people": {}, "edges": {"source": "uuid", "target": "uuid"}}
	m := Model{Tables: tables, References: map[string]map[string]string{"people": {"id": "identities"}, "edges": {"source": "people", "target": "identities"}}, Required: map[string][]string{"edges": {"source", "target"}, "identities": {"kind"}}, Unique: map[string][][]string{"edges": {{"source", "target"}}}}
	if _, err := plan(Model{Tables: map[string]map[string]string{}}, m); err != nil {
		t.Fatal(err)
	}
	if steps, err := plan(m, m); err != nil || len(steps) != 0 {
		t.Fatal("replaying an edge modified its constraints", steps, err)
	}
	identity := Model{Tables: tables, References: map[string]map[string]string{"people": {"id": "identities"}}}
	plain := Model{Tables: tables}
	if _, err := plan(plain, identity); err == nil {
		t.Fatal("replaced a plain primary key with an identity reference")
	}
	if _, err := plan(identity, plain); err == nil {
		t.Fatal("removed an identity reference")
	}
}

func TestPlanChangesOnlyRequestedFieldConstraints(t *testing.T) {
	tables := map[string]map[string]string{"people": {"alias": "text", "name": "text", "office": "uuid"}, "offices": {}}
	refs := map[string]map[string]string{"people": {"office": "offices"}}
	old := Model{Tables: tables, References: refs, Required: map[string][]string{"people": {"name"}}, Unique: map[string][][]string{"people": {{"alias", "name"}}}}
	next := Model{Tables: tables, References: refs, Required: map[string][]string{"people": {"alias"}}, Unique: map[string][][]string{"people": {{"name"}}}}
	steps, err := plan(old, next)
	alter := "ALTER TABLE " + qualified("people") + " "
	want := []string{alter + `ALTER COLUMN "alias" SET NOT NULL`, alter + `ALTER COLUMN "name" DROP NOT NULL`, alter + "DROP CONSTRAINT " + indexName("people", "unique", "alias", "name"), alter + "ADD CONSTRAINT " + indexName("people", "unique", "name") + ` UNIQUE ("name")`}
	if err != nil || !slices.Equal(steps, want) {
		t.Fatalf("expected only field constraint changes: %v, %v", steps, err)
	}
}
