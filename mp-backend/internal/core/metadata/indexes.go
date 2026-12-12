package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
)

const (
	MaxDuplicateFields = 8
	MaxLookupIndexes   = 8
	MaxUniqueSets      = 8
	MaxUniqueFields    = 8
	MaxUniqueColumns   = 16
)

// A single field can enforce uniqueness, suggest duplicates, do both or
// provide a plain lookup index. Compound indexes enforce a complete key.
type FieldIndex struct {
	Field  string   `json:"field,omitempty"`
	Fields []string `json:"fields,omitempty"`
	Unique bool     `json:"unique"`
	Dedup  bool     `json:"dedup"`
}

// Indexes returns effective indexes in authored order, including defaults
// when the object has no explicit index configuration.
func (c *Catalog) Indexes(object string) []FieldIndex {
	out := slices.Clone(c.indexes[object])
	for i := range out {
		out[i].Fields = slices.Clone(out[i].Fields)
	}
	return out
}

func (c *Catalog) IsUnique(object, field string) bool {
	return c.uniqueFields[relationKey{object, field}]
}

func (c *Catalog) UniqueSets(object string) [][]string {
	var sets [][]string
	for _, index := range c.indexes[object] {
		if len(index.Fields) > 0 {
			sets = append(sets, slices.Clone(index.Fields))
		}
	}
	return sets
}

// IndexPath addresses the original mixed list, not the filtered UniqueSets.
func (c *Catalog) IndexPath(object string, fields []string) string {
	for i, index := range c.indexes[object] {
		if len(fields) == 1 && index.Field == fields[0] || len(fields) > 1 && slices.Equal(index.Fields, fields) {
			return fmt.Sprintf("/settings/indexes/%d", i)
		}
	}
	return "/settings/indexes"
}

func defaultIndexes(o Object, types map[string]FieldType) []FieldIndex {
	var out []FieldIndex
	for _, key := range slices.Sorted(maps.Keys(o.Fields)) {
		f := o.Fields[key]
		if (f.Type == "email" || f.Type == "phone") && uniqueMemberColumns(o, types, key) > 0 {
			out = append(out, FieldIndex{Field: key, Dedup: true})
			if len(out) == MaxDuplicateFields {
				break
			}
		}
	}
	return out
}

func compileFieldIndexes(o *Object, types map[string]FieldType) ([]FieldIndex, error) {
	if _, err := upgradeIndexes(o, types); err != nil {
		return nil, err
	}
	raw, explicit := o.Settings["indexes"]
	if !explicit {
		return defaultIndexes(*o, types), nil
	}
	var indexes []FieldIndex
	if err := json.Unmarshal(raw, &indexes); err != nil {
		return nil, AtSourcePath("/settings/indexes", err)
	}
	singles, groups := map[string]bool{}, map[string]bool{}
	dedup, lookup := 0, 0
	for i, index := range indexes {
		path := fmt.Sprintf("/settings/indexes/%d", i)
		if len(index.Fields) > 0 {
			if err := validateIndexGroup(*o, types, index, path, groups); err != nil {
				return nil, err
			}
			continue
		}
		if uniqueMemberColumns(*o, types, index.Field) == 0 || singles[index.Field] {
			return nil, AtSourcePath(path+"/field", InvalidSetting("invalid_index_field", nil, fmt.Errorf("%w: expected a distinct active scalar or owning to-one field", ambiguousSource)))
		}
		singles[index.Field] = true
		if index.Dedup {
			dedup++
			if dedup > MaxDuplicateFields {
				return nil, indexLimit(path+"/dedup", "too_many_dedup_indexes", MaxDuplicateFields)
			}
		} else if !index.Unique {
			lookup++
			if lookup > MaxLookupIndexes {
				return nil, indexLimit(path, "too_many_lookup_indexes", MaxLookupIndexes)
			}
		}
	}
	// Explicit false and omitted optional flags describe the same catalog.
	canonical, err := json.Marshal(indexes)
	if err != nil {
		return nil, err
	}
	o.Settings["indexes"] = canonical
	return indexes, nil
}

func indexLimit(path, code string, max int) error {
	return AtSourcePath(path, InvalidSetting(code, map[string]any{"max": max}, fmt.Errorf("%w: index count limit exceeded", ambiguousSource)))
}

func validateIndexGroup(o Object, types map[string]FieldType, index FieldIndex, path string, groups map[string]bool) error {
	if !index.Unique {
		return AtSourcePath(path+"/unique", InvalidSetting("invalid_choice", nil, fmt.Errorf("%w: compound indexes must be unique", ambiguousSource)))
	}
	if index.Dedup {
		return AtSourcePath(path+"/dedup", InvalidSetting("invalid_choice", nil, fmt.Errorf("%w: duplicate hints require a single field", ambiguousSource)))
	}
	if len(groups) >= MaxUniqueSets {
		return indexLimit(path, "too_many_unique_sets", MaxUniqueSets)
	}
	columns := 0
	for j, key := range index.Fields {
		n := uniqueMemberColumns(o, types, key)
		if n == 0 || slices.Contains(index.Fields[:j], key) {
			return AtSourcePath(fmt.Sprintf("%s/fields/%d", path, j), InvalidSetting("invalid_unique_member", nil, fmt.Errorf("%w: invalid compound index member", ambiguousSource)))
		}
		columns += n
	}
	keys := slices.Clone(index.Fields)
	slices.Sort(keys)
	identity := strings.Join(keys, ",")
	if groups[identity] || columns > MaxUniqueColumns {
		return AtSourcePath(path+"/fields", InvalidSetting("invalid_unique_set", nil, fmt.Errorf("%w: repeated or oversized unique set", ambiguousSource)))
	}
	groups[identity] = true
	return nil
}

func uniqueMemberColumns(o Object, types map[string]FieldType, key string) int {
	f, ok := o.Fields[key]
	if !ok || string(f.Settings["systemManaged"]) == "true" || isAuditField(key) || f.IsCredential() || o.Relations[key].InverseOf != "" || string(f.Settings["archived"]) == "true" || string(f.Settings["deleted"]) == "true" {
		return 0
	}
	ft := types[f.Type]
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
