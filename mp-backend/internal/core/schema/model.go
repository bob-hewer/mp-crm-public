// Package schema maps compiled CRM values onto the PostgreSQL migration model.
package schema

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/migrations"
)

const IdentityTable = "record_identity"

// A double underscore separates two logical identifiers. CRM identifiers have
// no underscores. Long names carry a digest to avoid PostgreSQL truncation.
func physical(prefix string, keys ...string) string {
	var b strings.Builder
	b.WriteString(prefix)
	for i, key := range keys {
		if i > 0 {
			b.WriteString("__")
		}
		for j, r := range key {
			if r >= 'A' && r <= 'Z' {
				if j > 0 {
					b.WriteByte('_')
				}
				r += 'a' - 'A'
			}
			b.WriteRune(r)
		}
	}
	s := b.String()
	if len(s) > 63 {
		sum := sha256.Sum256([]byte(s))
		return s[:38] + "_" + hex.EncodeToString(sum[:12])
	}
	return s
}
func ObjectTable(key string) string             { return physical("obj_", key) }
func AttributeColumn(key string) string         { return physical("a_", key) }
func RelationTable(object, field string) string { return physical("rel_", object, field) }

var sqlTypes = map[string]string{"text": "text", "uuid": "uuid", "decimal": "numeric", "integer": "bigint", "boolean": "boolean", "date": "date", "datetime": "timestamptz", "json": "jsonb"}

func flag(settings map[string]json.RawMessage, key string) (bool, error) {
	raw, ok := settings[key]
	if !ok {
		return false, nil
	}
	switch string(raw) {
	case "true":
		return true, nil
	case "false":
		return false, nil
	}
	return false, fmt.Errorf("%s must be a boolean", key)
}

// Project emits columns only for stored values. A polymorphic target's
// identity row owns its type, so the record does not store a second type value.
func Project(c *metadata.Catalog) (migrations.Model, error) {
	m := migrations.Model{Tables: map[string]map[string]string{IdentityTable: {"object_key": "text"}}, References: map[string]map[string]string{}, Required: map[string][]string{IdentityTable: {"object_key"}}, Unique: map[string][][]string{}}
	d := c.Definitions()
	for _, key := range slices.Sorted(maps.Keys(d.Objects)) {
		table := ObjectTable(key)
		if _, exists := m.Tables[table]; exists {
			return m, fmt.Errorf("table binding collision for %s", key)
		}
		m.Tables[table] = map[string]string{}
		m.References[table] = map[string]string{"id": IdentityTable}
		fields := map[string][]metadata.Attribute{}
		for _, a := range c.Attributes(key) {
			fields[a.Field] = append(fields[a.Field], a)
		}
		o := d.Objects[key]
		for _, name := range slices.Sorted(maps.Keys(o.Fields)) {
			f := o.Fields[name]
			ft := d.FieldTypes[f.Type]
			if b, ok := c.RelationBinding(key, name); ok && b.Reversed {
				continue
			}
			if err := bindField(&m, key, name, ft, fields[name], o.Relations[name], f.Settings); err != nil {
				return m, fmt.Errorf("%s.%s: %w", key, name, err)
			}
		}
		m.Required[table] = append(m.Required[table], AttributeColumn("createdAt"), AttributeColumn("createdById"), AttributeColumn("updatedAt"), AttributeColumn("updatedById"))
		slices.Sort(m.Required[table])
		m.Required[table] = slices.Compact(m.Required[table])
	}
	return m, nil
}

func bindField(m *migrations.Model, object, key string, ft metadata.FieldType, attrs []metadata.Attribute, r metadata.Relation, settings map[string]json.RawMessage) error {
	table := ObjectTable(object)
	target := IdentityTable
	if ft.Relation == "one" || ft.Relation == "many" {
		target = ObjectTable(r.Targets[0])
	}
	many := ft.Relation == "many" || ft.Relation == "parents"
	if many {
		// Extra stored roles of this kind belong to one member of the relation.
		edge := RelationTable(object, key)
		if _, exists := m.Tables[edge]; exists {
			return fmt.Errorf("edge table binding collision")
		}
		m.Tables[edge] = map[string]string{"source_id": "uuid", "target_id": "uuid"}
		m.References[edge] = map[string]string{"source_id": table, "target_id": target}
		m.Required[edge] = []string{"source_id", "target_id"}
		m.Unique[edge] = [][]string{{"source_id", "target_id"}}
		table = edge
	}
	var members []string
	for _, a := range attrs {
		if a.Storage == "derived" || (a.Storage == "reference" && (a.Role != "id" || many)) {
			continue
		}
		col, typ := AttributeColumn(a.Key), sqlTypes[a.Kind]
		if ft.Collection {
			// One array preserves all materialized roles of each item together.
			if len(members) != 0 {
				continue
			}
			col, typ = AttributeColumn(key), "jsonb"
		}
		if typ == "" {
			return fmt.Errorf("no SQL type for %s", a.Key)
		}
		if _, ok := m.Tables[table][col]; ok {
			return fmt.Errorf("column binding collision for %s", a.Key)
		}
		m.Tables[table][col] = typ
		members = append(members, col)
		if a.Storage == "reference" {
			m.References[table][col] = target
		}
	}
	required, err := flag(settings, "required")
	if err != nil {
		return err
	}
	// A required relation collection constrains membership across rows. The
	// edge's source and target remain mandatory, independent of this setting.
	if many {
		required = false
	} else if rules, exists := settings["rules"]; required && exists && ft.Settings["rules"].Kind == "fieldRules" {
		// A conditional required flag is a record-level decision. An SQL NOT NULL
		// constraint would apply even to records for which the rule allows null.
		var declarations map[string]json.RawMessage
		if err := json.Unmarshal(rules, &declarations); err != nil {
			return fmt.Errorf("decode field rules: %w", err)
		}
		_, conditional := declarations["required"]
		required = !conditional
	}
	unique, err := flag(settings, "unique")
	if err != nil {
		return err
	}
	if (required || unique) && (len(members) == 0 || many) {
		return fmt.Errorf("constraint on a relation collection or derived value requires an explicit migration")
	}
	if required {
		m.Required[table] = append(m.Required[table], members...)
	}
	if unique {
		m.Unique[table] = append(m.Unique[table], members)
	}
	return nil
}
