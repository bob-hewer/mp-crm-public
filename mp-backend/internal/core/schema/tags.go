package schema

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
)

// TagUpgrade replaces the former managed memberships. Edges precede their
// targets in Drop. The executor must verify emptiness under an exclusive lock.
type TagUpgrade struct {
	Drop    []string
	Renames []ColumnRename
}

func systemTags(f metadata.Field) bool {
	var source struct{ Kind, CatalogID string }
	return f.Type == "multi_enum" && json.Unmarshal(f.Settings["optionSource"], &source) == nil &&
		source.Kind == "catalog" && source.CatalogID == metadata.TagCatalogID
}

// Only the factory Task membership and the hidden CRM membership created by
// the old builder/importer have these shapes. A matching name is insufficient.
func legacyTagTarget(object string, o metadata.Object) string {
	field, link := o.Fields["tags"], o.Relations["tags"]
	if field.Type != "relation_many" || link.InverseOf != "" || link.CascadeDelete || len(link.Targets) != 1 {
		return ""
	}
	if object == "Task" && link.Targets[0] == "TaskTag" && len(field.Settings) == 0 {
		return "TaskTag"
	}
	if link.Targets[0] != "Tag" || len(field.Settings) != 1 {
		return ""
	}
	var flags map[string]json.RawMessage
	if json.Unmarshal(field.Settings["presentation"], &flags) != nil || len(flags) != 6 {
		return ""
	}
	for _, k := range []string{"compact", "copyable", "create", "detail", "layoutEditor", "list"} {
		if string(flags[k]) != "false" {
			return ""
		}
	}
	return "Tag"
}

func legacyTagObject(name string, o metadata.Object) bool {
	if o.Fields["name"].Type != "short_text" {
		return false
	}
	if name == "Tag" && string(o.Settings["showNavigation"]) != "false" {
		return false
	}
	if name == "TaskTag" && (string(o.Settings["titleField"]) != `"name"` || string(o.Fields["name"].Settings["required"]) != "true") {
		return false
	}
	for key, field := range o.Fields {
		switch key {
		case "name", "createdAt", "updatedAt", "createdBy", "updatedBy":
		case "tags":
			if !systemTags(field) {
				return false
			}
		case "color", "owner", "isPrivate":
			if name != "Tag" || o.Fields["color"].Type != "short_text" || o.Fields["isPrivate"].Type != "boolean" ||
				o.Fields["owner"].Type != "relation" || !slices.Equal(o.Relations["owner"].Targets, []string{"User"}) {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// PrepareTagUpgrade changes only the transaction's private baseline. The
// ordinary semantic transition and physical plan still check every other
// change. Never derive multi_enum keys from old relation IDs.
func (m *Model) PrepareTagUpgrade(prior, candidate []byte, next Model) ([]byte, TagUpgrade, error) {
	var plan TagUpgrade
	removed := func(name string) bool {
		return m.Tables[ObjectTable(name)] != nil && next.Tables[ObjectTable(name)] == nil
	}
	if !removed("TaskTag") && !removed("Tag") {
		return prior, plan, nil
	}
	before, err := metadata.DecodeDefinitions(prior)
	if err != nil {
		return nil, plan, err
	}
	after, err := metadata.DecodeDefinitions(candidate)
	if err != nil {
		return nil, plan, err
	}
	targets := map[string]bool{}
	for _, object := range sortedKeys(before.Objects) {
		o := before.Objects[object]
		target := legacyTagTarget(object, o)
		if target == "" || !removed(target) || !systemTags(after.Objects[object].Fields["tags"]) {
			continue
		}
		table, edge := ObjectTable(object), RelationTable(object, "tags")
		to := AttributeColumn("tags")
		if m.Stage != nil || m.Tables[table] == nil || m.Tables[table][to] != "" || next.Tables[table][to] != "jsonb" ||
			next.Tables[edge] != nil || (!maps.Equal(m.Tables[edge], map[string]string{"source_id": "uuid", "target_id": "uuid"}) && !maps.Equal(m.Tables[edge], edgeColumns())) ||
			!maps.Equal(m.References[edge], map[string]string{"source_id": table, "target_id": ObjectTable(target)}) {
			return nil, plan, fmt.Errorf("incompatible legacy tag storage for %s", object)
		}
		delete(o.Fields, "tags")
		delete(o.Relations, "tags")
		plan.Drop = append(plan.Drop, edge)
		targets[target] = true
		// The interim compiler installed a system multi_enum alongside the
		// old tags relation. Rename its entire column, even if it is empty.
		if temp := o.Fields["crmTags"]; systemTags(temp) {
			from := AttributeColumn("crmTags")
			if m.Tables[table][from] != "jsonb" || next.Tables[table][from] != "" {
				return nil, plan, fmt.Errorf("incompatible interim tag storage for %s", object)
			}
			delete(o.Fields, "crmTags")
			o.Fields["tags"] = temp
			delete(m.Tables[table], from)
			m.Tables[table][to] = "jsonb"
			plan.Renames = append(plan.Renames, ColumnRename{Table: table, From: from, To: to})
		}
	}
	if len(targets) == 0 {
		return prior, plan, nil
	}
	for _, target := range sortedKeys(targets) {
		if _, retained := after.Objects[target]; retained || !legacyTagObject(target, before.Objects[target]) {
			return nil, plan, fmt.Errorf("unrecognized legacy tag object %s", target)
		}
		table := ObjectTable(target)
		for col := range m.Tables[table] {
			if strings.HasPrefix(col, "archive_") {
				return nil, plan, fmt.Errorf("stored result archive remains on %s", target)
			}
		}
		delete(before.Objects, target)
		delete(before.Protection, "objects/"+target)
		plan.Drop = append(plan.Drop, table)
	}
	for _, table := range plan.Drop {
		m.removeTable(table)
	}
	if err := m.Validate(); err != nil {
		return nil, plan, err
	}
	normalized, err := json.Marshal(before)
	return normalized, plan, err
}
