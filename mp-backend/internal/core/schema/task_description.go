package schema

import (
	"encoding/json"
	"errors"

	"mpcrm/internal/core/metadata"
)

// PrepareTaskDescriptionUpgrade recognizes only the protected factory field.
// Normalize that one binding on the private baseline so all other semantic
// and physical changes still pass through the usual publication checks.
func (m *Model) PrepareTaskDescriptionUpgrade(prior, candidate []byte, next Model) ([]byte, bool, error) {
	table, column := ObjectTable("Task"), AttributeColumn("description")
	if m.Tables[table][column] != "text" || next.Tables[table][column] != "jsonb" {
		return prior, false, nil
	}
	before, err := metadata.DecodeDefinitions(prior)
	if err != nil {
		return nil, false, err
	}
	after, err := metadata.DecodeDefinitions(candidate)
	if err != nil {
		return nil, false, err
	}
	factory := func(d metadata.Definitions, kind string) bool {
		field := d.Objects["Task"].Fields["description"]
		policy := d.Protection["objects/Task"]
		access, exists := policy.Fields["description"]
		return exists && !access.Open && !policy.Open && policy.ObjectUse != nil &&
			policy.ObjectUse.ServiceOnly && field.Type == kind && len(field.Settings) == 0
	}
	if !factory(before, "long_text") || !factory(after, "rich_text") {
		return prior, false, nil
	}
	if m.Stage != nil {
		return nil, false, errors.New("finish the active schema stage before converting task descriptions")
	}
	before.Objects["Task"].Fields["description"] = after.Objects["Task"].Fields["description"]
	normalized, err := json.Marshal(before)
	if err != nil {
		return nil, false, err
	}
	m.Tables[table][column] = "jsonb"
	return normalized, true, nil
}
