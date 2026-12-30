// Package schema maps compiled CRM values onto the PostgreSQL migration model.
package schema

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
)

const IdentityTable = "record_identity"

// TrashColumn is private to the record lifecycle. A NULL marks an active
// record and makes ordinary inserts eligible for unique indexes by default.
const TrashColumn = "in_trash"

// HasTrashMarker excludes IAM objects whose identifiers remain reserved
// across their whole lifetime, including references in external ACL files.
func HasTrashMarker(object string) bool {
	return usesTrashColumn(ObjectTable(object))
}

func usesTrashColumn(table string) bool {
	return strings.HasPrefix(table, "obj_") && table != ObjectTable("Role") && table != ObjectTable("User")
}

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
func InversePositionColumn(key string) string   { return physical("position_", key) }
func SnapshotColumn(key string) string          { return physical("snapshot_", key) }
func RelationTable(object, field string) string { return physical("rel_", object, field) }

var sqlTypes = map[string]string{"text": "text", "uuid": "uuid", "decimal": "numeric", "integer": "bigint", "boolean": "boolean", "date": "date", "datetime": "timestamptz", "json": "jsonb"}

// FoldedDuplicateText is shared by the schema projector and duplicate matcher.
func FoldedDuplicateText(kind string) bool { return kind == "short_text" || kind == "long_text" }

// Project emits columns only for stored values. A polymorphic target's
// identity row owns its type, so the record does not store a second type value.
func Project(c *metadata.Catalog) (Model, error) { return project(c, c.Definitions()) }

func project(c *metadata.Catalog, d metadata.Definitions) (Model, error) {
	m := Model{
		Version:    RelationOrderVersion,
		Folded:     map[string][][]string{},
		Tables:     map[string]map[string]string{IdentityTable: {"object_key": "text"}},
		Required:   map[string][]string{IdentityTable: {"object_key"}},
		References: map[string]map[string]string{},
		Unique:     map[string][][]string{},
		Indexes:    map[string][][]string{},
	}
	for _, key := range slices.Sorted(maps.Keys(d.Objects)) {
		table := ObjectTable(key)
		if _, exists := m.Tables[table]; exists {
			return m, fmt.Errorf("table binding collision for %s", key)
		}
		m.Tables[table] = map[string]string{}
		if usesTrashColumn(table) {
			m.Tables[table][TrashColumn] = "boolean"
		}
		m.References[table] = map[string]string{"id": IdentityTable}
		fields := map[string][]metadata.Attribute{}
		for _, a := range c.Attributes(key) {
			fields[a.Field] = append(fields[a.Field], a)
		}
		o := d.Objects[key]
		for _, name := range slices.Sorted(maps.Keys(o.Fields)) {
			f := o.Fields[name]
			ft := d.FieldTypes[f.Type]
			if b, ok := c.RelationBinding(key, name); ok {
				if b.Reversed {
					continue
				}
				if ft.Relation == "one" || ft.Relation == "parent" {
					for _, target := range o.Relations[name].Targets {
						if b.InverseFor(target) != "" {
							m.Tables[table][InversePositionColumn(name)] = "bigint"
							break
						}
					}
				}
			}
			if calc, ok := c.Computation(key, name); ok && calc.Stored && calc.SettingKind != metadata.FieldFormula {
				col := AttributeColumn(name)
				typ := sqlTypes[calc.Program.Result]
				if typ == "" || m.Tables[table][col] != "" {
					return m, fmt.Errorf("invalid computed column binding for %s.%s", key, name)
				}
				m.Tables[table][col] = typ
				if calc.Mode != "sync" {
					m.Tables[table][SnapshotColumn(name)] = "jsonb"
				}
			}
			if err := bindField(&m, key, name, ft, fields[name], o.Relations[name], c.IsUnique(key, name)); err != nil {
				return m, fmt.Errorf("%s.%s: %w", key, name, err)
			}
		}
		for _, group := range CompositeKeys(c, key) {
			m.Unique[table] = append(m.Unique[table], group.Columns)
		}
		m.Required[table] = append(m.Required[table], AttributeColumn("createdAt"), AttributeColumn("createdById"), AttributeColumn("updatedAt"), AttributeColumn("updatedById"))
		slices.Sort(m.Required[table])
		m.Required[table] = slices.Compact(m.Required[table])
	}
	// A partial unique index excludes deleted rows. The FK still needs
	// complete coverage for reverse reads and permanent deletion.
	// The primary key already covers identity references. The edge pair covers
	// source-first reads; its reverse index also covers target-only lookups.
	for table, refs := range m.References {
		for _, col := range slices.Sorted(maps.Keys(refs)) {
			if col == "id" || (!m.ActiveKeys(table) && coversColumn(m.Unique[table], col)) || coversColumn(m.Indexes[table], col) {
				continue
			}
			m.Indexes[table] = append(m.Indexes[table], []string{col})
		}
	}
	// Bind configured lookups last so the primary, unique and FK indexes
	// can satisfy a compatible prefix without maintaining a redundant tree.
	for _, object := range sortedKeys(d.Objects) {
		table := ObjectTable(object)
		for _, idx := range c.Indexes(object).Fields {
			cols := ComparisonKey(c, object, []string{idx.Field}).Columns
			if len(cols) == 0 {
				return m, fmt.Errorf("missing column for index %s.%s", object, idx.Field)
			}
			if idx.Dedup && FoldedDuplicateText(d.Objects[object].Fields[idx.Field].Type) {
				m.Folded[table] = append(m.Folded[table], cols)
			} else if !idx.Unique && !coversKey(m.Unique[table], cols) && !coversKey(m.Indexes[table], cols) {
				m.Indexes[table] = append(m.Indexes[table], cols)
			}
		}
	}
	return m, nil
}

func coversKey(groups [][]string, cols []string) bool {
	return slices.ContainsFunc(groups, func(group []string) bool { return len(group) >= len(cols) && slices.Equal(group[:len(cols)], cols) })
}

func coversColumn(groups [][]string, col string) bool {
	return slices.ContainsFunc(groups, func(group []string) bool { return group[0] == col })
}

type storageColumn struct {
	name      string
	typ       string
	reference bool
}

func storageColumns(key string, ft metadata.FieldType, attrs []metadata.Attribute) []storageColumn {
	var out []storageColumn
	many := ft.Relation == "many" || ft.Relation == "parents"
	for _, a := range attrs {
		if a.Field != key || a.Storage == "derived" || (a.Storage == "reference" && (a.Role != "id" || many)) {
			continue
		}
		if ft.Collection {
			// One array preserves all materialized roles of each item together.
			return []storageColumn{{name: AttributeColumn(key), typ: "jsonb"}}
		}
		out = append(out, storageColumn{name: AttributeColumn(a.Key), typ: sqlTypes[a.Kind], reference: a.Storage == "reference"})
	}
	return out
}

// UniqueFieldConstraint identifies the physical constraint used to reject a
// duplicate logical field, including composite fields with several columns.
func UniqueFieldConstraint(c *metadata.Catalog, object, field string) (string, bool) {
	key, ok := UniqueFieldKey(c, object, field)
	return key.Constraint, ok
}

// UniqueFieldKey follows the actual storage projection. In particular a
// polymorphic reference stores only the UUID, never its wire discriminator.
func UniqueFieldKey(c *metadata.Catalog, object, field string) (CompositeKey, bool) {
	_, ft, ok := c.RecordField(object, field)
	if !ok || !c.IsUnique(object, field) {
		return CompositeKey{}, false
	}
	if b, ok := c.RelationBinding(object, field); ok && b.Reversed {
		return CompositeKey{}, false
	}
	key := CompositeKey{Fields: []string{field}}
	for _, col := range storageColumns(field, ft, c.Attributes(object)) {
		key.Columns = append(key.Columns, col.name)
	}
	if len(key.Columns) == 0 {
		return CompositeKey{}, false
	}
	key.Constraint = IndexName(ObjectTable(object), "unique", key.Columns...)
	return key, true
}

func edgeColumns() map[string]string {
	return map[string]string{"source_id": "uuid", "target_id": "uuid", "source_position": "bigint", "target_position": "bigint"}
}

func bindField(m *Model, object, key string, ft metadata.FieldType, attrs []metadata.Attribute, r metadata.Relation, unique bool) error {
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
		m.Tables[edge] = edgeColumns()
		m.References[edge] = map[string]string{"source_id": table, "target_id": target}
		m.Required[edge] = []string{"source_id", "target_id"}
		m.Unique[edge] = [][]string{{"source_id", "target_id"}}
		m.Indexes[edge] = [][]string{{"target_id", "source_id"}}
		table = edge
	}
	var members []string
	for _, col := range storageColumns(key, ft, attrs) {
		if col.typ == "" {
			return fmt.Errorf("no SQL type for %s", col.name)
		}
		if _, ok := m.Tables[table][col.name]; ok {
			return fmt.Errorf("column binding collision for %s", col.name)
		}
		m.Tables[table][col.name] = col.typ
		members = append(members, col.name)
		if col.reference {
			m.References[table][col.name] = target
		}
	}
	// The account discriminator is a physical invariant of IAM independently
	// of UI requiredness. Product fields can contain legacy empty values.
	if object == "User" && key == "userType" {
		m.Required[table] = append(m.Required[table], members...)
	}
	if unique && (len(members) == 0 || many) {
		return fmt.Errorf("constraint on a relation collection or derived value requires an explicit migration")
	}
	if unique {
		m.Unique[table] = append(m.Unique[table], members)
	}
	return nil
}
