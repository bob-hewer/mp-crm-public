package schema

import (
	"encoding/json"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func loadObjects(t *testing.T, objects map[string]string) *metadata.Catalog {
	t.Helper()
	files := fstest.MapFS{}
	for k, v := range objects {
		files["definition/objects/"+k+".json"] = &fstest.MapFile{Data: []byte(v)}
	}
	c, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestInverseStorageHasOneOwner(t *testing.T) {
	c := loadObjects(t, map[string]string{
		"Team":   `{"fields":{"members":{"type":"relation_many"}},"relations":{"members":{"targets":["Member"],"inverseOf":"team"}}}`,
		"Member": `{"fields":{"team":{"type":"relation"},"skills":{"type":"relation_many"}},"relations":{"team":{"targets":["Team"]},"skills":{"targets":["Skill"]}}}`,
		"Skill":  `{"fields":{"members":{"type":"relation_many"}},"relations":{"members":{"targets":["Member"],"inverseOf":"skills"}}}`,
	})
	m, err := Project(c)
	if err != nil {
		t.Fatal(err)
	}
	if m.References[ObjectTable("Member")][AttributeColumn("teamId")] != ObjectTable("Team") || m.References[RelationTable("Member", "skills")]["target_id"] != ObjectTable("Skill") {
		t.Fatal("missing owning storage")
	}
	for _, table := range []string{RelationTable("Team", "members"), RelationTable("Skill", "members")} {
		if _, exists := m.Tables[table]; exists {
			t.Fatal("duplicated inverse storage", table)
		}
	}
}
func TestDefaultTitleAndOptionalUpgrade(t *testing.T) {
	c := loadObjects(t, map[string]string{"Team": "{}", "Optional": `{"fields":{"name":{"type":"short_text","settings":{"required":false}}}}`, "Named": `{"fields":{"name":{"type":"short_text"}}}`, "Other": `{"fields":{"name":{"type":"integer"}}}`})
	d := c.Definitions()
	obj := d.Objects["Team"]
	if obj.Fields["name"].Type != "short_text" || string(obj.Settings["titleField"]) != "\"name\"" || !c.FieldAccess("Team", "name").Open {
		t.Fatal("new object lacks a configurable title field", obj)
	}
	m, err := Project(c)
	if err != nil {
		t.Fatal(err)
	}
	if string(d.Objects["Team"].Fields["name"].Settings["required"]) != "true" || string(d.Objects["Named"].Fields["name"].Settings["required"]) != "true" || string(d.Objects["Optional"].Fields["name"].Settings["required"]) != "false" {
		t.Fatal("name must default to required and permit an explicit optional setting")
	}
	if m.Tables[ObjectTable("Team")][AttributeColumn("name")] != "text" || slices.Contains(m.Required[ObjectTable("Team")], AttributeColumn("name")) || slices.Contains(m.Required[ObjectTable("Named")], AttributeColumn("name")) || slices.Contains(m.Required[ObjectTable("Optional")], AttributeColumn("name")) {
		t.Fatal("title must remain nullable in storage")
	}
	if got := d.Objects["Other"]; got.Fields["name"].Type != "integer" || got.Settings["titleField"] != nil {
		t.Fatal("overwrote incompatible existing name")
	}
	now, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	legacy := d.Objects["Optional"]
	delete(legacy.Fields, "name")
	delete(legacy.Settings, "titleField")
	old, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckTransition(old, now); err != nil {
		t.Fatal(err)
	}
}

func TestInverseCanBeAddedButCannotBeRedirected(t *testing.T) {
	receipt := func(relation string) []byte {
		t.Helper()
		team := "{}"
		if relation != "" {
			team = `{"fields":{"members":{"type":"relation_many"}},"relations":{"members":{"targets":["Member"],"inverseOf":"` + relation + `"}}}`
		}
		c := loadObjects(t, map[string]string{
			"Team":   team,
			"Member": `{"fields":{"home":{"type":"relation"},"away":{"type":"relation"}},"relations":{"home":{"targets":["Team"]},"away":{"targets":["Team"]}}}`,
		})
		data, err := json.Marshal(c.Definitions())
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	empty, home, away := receipt(""), receipt("home"), receipt("away")
	if err := CheckTransition(empty, home); err != nil {
		t.Fatal(err)
	}
	if err := CheckTransition(home, away); err == nil {
		t.Fatal("inverse binding silently moved to another set of records")
	}
}

func TestRelationLookupIndexesAndUniqueFieldNames(t *testing.T) {
	c := loadObjects(t, map[string]string{
		"Team":   `{"fields":{"members":{"type":"relation_many"}},"relations":{"members":{"targets":["Member"],"inverseOf":"team"}}}`,
		"Member": `{"settings":{"indexes":{"fields":[{"field":"leader","unique":true},{"field":"cost","unique":true}]}},"fields":{"team":{"type":"relation"},"payer":{"type":"parent"},"leader":{"type":"relation"},"cost":{"type":"currency"},"skills":{"type":"relation_many"}},"relations":{"team":{"targets":["Team"]},"payer":{"targets":["Team","Member"]},"leader":{"targets":["Team"]},"skills":{"targets":["Team"]}}}`,
	})
	m, err := Project(c)
	if err != nil {
		t.Fatal(err)
	}
	member := ObjectTable("Member")
	if m.Tables[member]["in_trash"] != "boolean" || m.Tables[ObjectTable("Role")]["in_trash"] != "" || m.Tables[ObjectTable("User")]["in_trash"] != "" {
		t.Fatal("unexpected active record markers")
	}
	want := [][]string{{AttributeColumn("createdById")}, {AttributeColumn("leaderId")}, {AttributeColumn("payerId")}, {AttributeColumn("teamId")}, {AttributeColumn("updatedById")}}
	if !slices.EqualFunc(m.Indexes[member], want, slices.Equal) {
		t.Fatalf("ordinary FK indexes on Member: %v", m.Indexes[member])
	}
	for _, edge := range []string{RelationTable("Member", "skills"), RelationTable("Group", "users"), RelationTable("Role", "users")} {
		if !slices.EqualFunc(m.Unique[edge], [][]string{{"source_id", "target_id"}}, slices.Equal) || !slices.EqualFunc(m.Indexes[edge], [][]string{{"target_id", "source_id"}}, slices.Equal) {
			t.Fatalf("wrong edge indexes on %s", edge)
		}
	}
	for i, field := range []string{"cost", "leader"} {
		got, ok := UniqueFieldConstraint(c, "Member", field)
		if !ok || got != IndexName(member, "unique", m.Unique[member][i]...) {
			t.Fatalf("unknown constraint %s, %q", field, got)
		}
	}
	if name, ok := UniqueFieldConstraint(c, "Member", "team"); ok {
		t.Fatal("non-unique reference has a unique constraint", name)
	}
}
