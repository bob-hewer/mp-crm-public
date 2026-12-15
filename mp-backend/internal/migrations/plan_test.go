package migrations

import (
	"slices"
	"testing"

	"mpcrm/internal/core/schema"
)

func TestPlanAdditionsWithForwardAndSelfReferences(t *testing.T) {
	old := schema.Model{Tables: map[string]map[string]string{"people": {"label": "text"}}}
	next := schema.Model{Tables: map[string]map[string]string{"people": {"label": "text", "manager": "uuid", "office": "uuid"}, "offices": {"opened": "date"}}, References: map[string]map[string]string{"people": {"manager": "people", "office": "offices"}}}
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

func TestPlanChangesOnlyRequestedFieldConstraints(t *testing.T) {
	tables := map[string]map[string]string{"people": {"alias": "text", "name": "text", "office": "uuid"}, "offices": {}}
	refs := map[string]map[string]string{"people": {"office": "offices"}}
	old := schema.Model{Tables: tables, References: refs, Required: map[string][]string{"people": {"name"}}, Unique: map[string][][]string{"people": {{"alias", "name"}}}}
	next := schema.Model{Tables: tables, References: refs, Required: map[string][]string{"people": {"alias"}}, Unique: map[string][][]string{"people": {{"name"}}}}
	steps, err := plan(old, next)
	alter := "ALTER TABLE " + qualified("people") + " "
	want := []string{alter + `ALTER COLUMN "alias" SET NOT NULL`, alter + `ALTER COLUMN "name" DROP NOT NULL`, alter + "DROP CONSTRAINT " + indexName("people", "unique", "alias", "name"), alter + "ADD CONSTRAINT " + indexName("people", "unique", "name") + ` UNIQUE ("name")`}
	if err != nil || !slices.EqualFunc(steps, want, func(step ddlStep, sql string) bool { return step.sql == sql }) {
		t.Fatalf("expected only field constraint changes: %v, %v", steps, err)
	}
}
