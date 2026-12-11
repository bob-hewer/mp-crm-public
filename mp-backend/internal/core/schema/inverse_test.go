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
	if m.Tables[ObjectTable("Team")][AttributeColumn("name")] != "text" || !slices.Contains(m.Required[ObjectTable("Team")], AttributeColumn("name")) || !slices.Contains(m.Required[ObjectTable("Named")], AttributeColumn("name")) || slices.Contains(m.Required[ObjectTable("Optional")], AttributeColumn("name")) {
		t.Fatal("name must default to required and permit an explicit optional setting")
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
