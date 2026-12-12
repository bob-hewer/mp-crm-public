package metadata

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// UniqueSets returns independently owned logical keys in authored order.
// The compiler verifies the JSON shape before a catalog is published.
func (c *Catalog) UniqueSets(object string) [][]string {
	var sets [][]string
	if raw := c.definitions.Objects[object].Settings["uniqueSets"]; raw != nil {
		_ = json.Unmarshal(raw, &sets)
	}
	return sets
}

func (c *Catalog) visibleUniqueSets(object string) bool {
	for _, fields := range c.UniqueSets(object) {
		for _, field := range fields {
			if !c.FieldAccess(object, field).Visible || !c.FieldSetting(object, field, "/key").Visible {
				return false
			}
		}
	}
	return true
}

func validateUniqueSets(o Object, types map[string]FieldType) error {
	raw := o.Settings["uniqueSets"]
	if raw == nil {
		return nil
	}
	var sets [][]string
	if err := json.Unmarshal(raw, &sets); err != nil {
		return AtSourcePath("/settings/uniqueSets", err)
	}
	seen := map[string]bool{}
	for i, keys := range sets {
		path := fmt.Sprintf("/settings/uniqueSets/%d", i)
		columns := 0
		members := map[string]bool{}
		for j, key := range keys {
			f, ok := o.Fields[key]
			ft := types[f.Type]
			count := uniqueColumnCount(ft)
			inactive := string(f.Settings["archived"]) == "true" || string(f.Settings["deleted"]) == "true"
			if !ok || count == 0 || inactive || isAuditField(key) || f.IsCredential() || members[key] || o.Relations[key].InverseOf != "" {
				return AtSourcePath(fmt.Sprintf("%s/%d", path, j), InvalidSetting("invalid_unique_member", nil, fmt.Errorf("%w: expected a distinct active scalar or owning to-one field", ambiguousSource)))
			}
			columns += count
			members[key] = true
		}
		// PostgreSQL's index limit counts physical attributes, including both
		// currency roles. Reordering the same set does not add a new invariant.
		slices.Sort(keys)
		identity := strings.Join(keys, ",")
		if seen[identity] || columns > 32 {
			return AtSourcePath(path, InvalidSetting("invalid_unique_set", nil, fmt.Errorf("%w: repeated or oversized unique set", ambiguousSource)))
		}
		seen[identity] = true
	}
	return nil
}

func uniqueColumnCount(ft FieldType) int {
	if ft.Relation == "one" || ft.Relation == "parent" {
		return 1
	}
	if ft.Collection || ft.Relation != "" {
		return 0
	}
	for _, a := range ft.Attributes {
		if a.Storage != "column" || a.Kind == "json" {
			return 0
		}
	}
	return len(ft.Attributes)
}
