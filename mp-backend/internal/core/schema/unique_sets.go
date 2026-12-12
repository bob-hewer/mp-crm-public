package schema

import "mpcrm/internal/core/metadata"

// CompositeKey maps a logical set to one physical index. Keep the metadata
// order so diagnostics can point to the exact definition after a failed DDL.
type CompositeKey struct {
	Fields, Attributes, Columns []string
	Constraint                  string
}

func CompositeKeys(c *metadata.Catalog, object string) []CompositeKey {
	var result []CompositeKey
	for _, fields := range c.UniqueSets(object) {
		group := ComparisonKey(c, object, fields)
		group.Constraint = IndexName(ObjectTable(object), "unique", group.Columns...)
		result = append(result, group)
	}
	return result
}

// ComparisonKey expands validated logical fields to their stored attributes.
// An advisory comparison uses the same columns without requiring an index.
func ComparisonKey(c *metadata.Catalog, object string, fields []string) CompositeKey {
	group := CompositeKey{Fields: fields}
	for _, field := range fields {
		_, ft, _ := c.RecordField(object, field)
		for _, a := range ft.Attributes {
			if ft.Relation == "" && a.Storage == "column" || ft.Relation != "" && a.Role == "id" {
				key := field + a.Suffix
				group.Attributes = append(group.Attributes, key)
				group.Columns = append(group.Columns, AttributeColumn(key))
			}
		}
	}
	return group
}
