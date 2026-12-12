package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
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

// Individual fields have a natural key. Groups have a separate identity so a
// client can reorder groups and change their members without losing references.
type ObjectIndexes struct {
	Fields []FieldIndex `json:"fields"`
	Groups []IndexGroup `json:"groups"`
}

type FieldIndex struct {
	Field  string `json:"field"`
	Unique bool   `json:"unique"`
	Dedup  bool   `json:"dedup"`
}

type IndexGroup struct {
	ID     string   `json:"id"`
	Fields []string `json:"fields"`
	Unique bool     `json:"unique"`
	Dedup  bool     `json:"dedup"`
}

var indexGroupID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func (c *Catalog) Indexes(object string) ObjectIndexes {
	out := c.indexes[object]
	out.Fields = slices.Clone(out.Fields)
	out.Groups = slices.Clone(out.Groups)
	for i := range out.Groups {
		out.Groups[i].Fields = slices.Clone(out.Groups[i].Fields)
	}
	return out
}

func (c *Catalog) IsUnique(object, field string) bool {
	return c.uniqueFields[relationKey{object, field}]
}

// JSON Pointers address positions in the submitted document, even though
// the group ID remains stable when those positions change.
func (c *Catalog) IndexPath(object string, fields []string) string {
	indexes := c.indexes[object]
	if len(fields) == 1 {
		for i, index := range indexes.Fields {
			if index.Field == fields[0] {
				return fmt.Sprintf("/settings/indexes/fields/%d", i)
			}
		}
	} else {
		for i, group := range indexes.Groups {
			if slices.Equal(group.Fields, fields) {
				return fmt.Sprintf("/settings/indexes/groups/%d", i)
			}
		}
	}
	return "/settings/indexes"
}

func defaultIndexes(o Object, types map[string]FieldType) []FieldIndex {
	out := []FieldIndex{}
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

func compileFieldIndexes(o *Object, types map[string]FieldType) (ObjectIndexes, error) {
	raw, explicit := o.Settings["indexes"]
	indexes := ObjectIndexes{Fields: []FieldIndex{}, Groups: []IndexGroup{}}
	if !explicit {
		indexes.Fields = defaultIndexes(*o, types)
		return indexes, nil
	}
	if err := json.Unmarshal(raw, &indexes); err != nil {
		return ObjectIndexes{}, AtSourcePath("/settings/indexes", err)
	}
	singles := map[string]bool{}
	dedup, lookup := 0, 0
	for i, index := range indexes.Fields {
		path := fmt.Sprintf("/settings/indexes/fields/%d", i)
		if uniqueMemberColumns(*o, types, index.Field) == 0 || singles[index.Field] {
			return ObjectIndexes{}, AtSourcePath(path+"/field", InvalidSetting("invalid_index_field", nil, fmt.Errorf("%w: expected a distinct active scalar or owning to-one field", ambiguousSource)))
		}
		singles[index.Field] = true
		if index.Dedup {
			dedup++
			if dedup > MaxDuplicateFields {
				return ObjectIndexes{}, indexLimit(path+"/dedup", "too_many_dedup_indexes", MaxDuplicateFields)
			}
		} else if !index.Unique {
			lookup++
			if lookup > MaxLookupIndexes {
				return ObjectIndexes{}, indexLimit(path, "too_many_lookup_indexes", MaxLookupIndexes)
			}
		}
	}
	ids, groups := map[string]bool{}, map[string]bool{}
	for i, group := range indexes.Groups {
		path := fmt.Sprintf("/settings/indexes/groups/%d", i)
		if !indexGroupID.MatchString(group.ID) {
			return ObjectIndexes{}, AtSourcePath(path+"/id", InvalidSetting("invalid_index_group_id", nil, fmt.Errorf("%w: invalid index group ID", ambiguousSource)))
		}
		if ids[group.ID] {
			return ObjectIndexes{}, AtSourcePath(path+"/id", InvalidSetting("duplicate_index_group_id", nil, fmt.Errorf("%w: repeated index group ID", ambiguousSource)))
		}
		ids[group.ID] = true
		if err := validateIndexGroup(*o, types, group, path, groups); err != nil {
			return ObjectIndexes{}, err
		}
	}
	// Explicit false and omitted optional flags describe the same catalog.
	canonical, err := json.Marshal(indexes)
	if err != nil {
		return ObjectIndexes{}, err
	}
	o.Settings["indexes"] = canonical
	return indexes, nil
}

func indexLimit(path, code string, max int) error {
	return AtSourcePath(path, InvalidSetting(code, map[string]any{"max": max}, fmt.Errorf("%w: index count limit exceeded", ambiguousSource)))
}

func validateIndexGroup(o Object, types map[string]FieldType, index IndexGroup, path string, groups map[string]bool) error {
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
