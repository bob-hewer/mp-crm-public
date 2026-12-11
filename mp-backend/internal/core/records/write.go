package records

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/iam"
)

type Ref struct{ Object, ID string }
type Input struct {
	Columns   map[string]any
	Relations map[string][]Ref
}

func flag(f metadata.Field, key string) bool { return string(f.Settings[key]) == "true" }
func UnconditionallyRequired(f metadata.Field) bool {
	if !flag(f, "required") {
		return false
	}
	var rules map[string]json.RawMessage
	_ = json.Unmarshal(f.Settings["rules"], &rules)
	return rules["required"] == nil
}
func apiAllows(f metadata.Field, key string) bool {
	var api map[string]bool
	_ = json.Unmarshal(f.Settings["api"], &api)
	b, set := api[key]
	return !set || b
}

// hasValueCodec reports whether the repository can read and write every stored
// role of this shape. It must not drop an auxiliary value on a nested draft.
func hasValueCodec(t metadata.FieldType) bool {
	for _, a := range t.Attributes {
		if t.Relation == "" {
			if a.Storage != "column" {
				return false
			}
			continue
		}
		switch a.Role {
		case "id", "type":
			if a.Storage != "reference" {
				return false
			}
		case "name":
			if a.Storage != "derived" {
				return false
			}
		default:
			return false
		}
	}
	return true
}
func readable(c *metadata.Catalog, p iam.Principal, object, key string, f metadata.Field, t metadata.FieldType) bool {
	if !hasValueCodec(t) || !c.FieldUse(object, key).Visible || f.IsCredential() || flag(f, "hidden") || flag(f, "archived") || flag(f, "deleted") || p.KeyID != "" && !apiAllows(f, "read") {
		return false
	}
	for _, a := range t.Attributes {
		if a.Kind != "result" && c.AttributeUse(object, key+a.Suffix).Visible {
			return true
		}
	}
	return false
}
func ReadableField(c *metadata.Catalog, p iam.Principal, object, key string) bool {
	f, t, ok := c.RecordField(object, key)
	return ok && readable(c, p, object, key, f, t)
}
func WritableField(c *metadata.Catalog, p iam.Principal, object, key string, create bool) bool {
	f, t, ok := c.RecordField(object, key)
	if !ok {
		return false
	}
	return writable(c, p, object, key, f, t, create)
}
func writable(c *metadata.Catalog, p iam.Principal, object, key string, f metadata.Field, t metadata.FieldType, create bool) bool {
	if !hasValueCodec(t) || !c.FieldUse(object, key).Visible || f.IsCredential() || flag(f, "hidden") || flag(f, "archived") || flag(f, "deleted") || flag(f, "systemManaged") || p.KeyID != "" && !apiAllows(f, "write") {
		return false
	}
	switch f.Type {
	case "createdAt", "createdBy", "updatedAt", "updatedBy", "uuid", "auto_number", "lookup", "expression", "rollup":
		return false
	}
	switch string(f.Settings["editability"]) {
	case `"read_only"`:
		return false
	case `"api_only"`:
		if p.KeyID == "" {
			return false
		}
	case `"read_only_after_create"`:
		if !create {
			return false
		}
	}
	for _, a := range t.Attributes {
		if a.Storage != "derived" && !c.AttributeUse(object, key+a.Suffix).Visible {
			return false
		}
	}
	return true
}
func invalid(key, why string) error { return &FieldError{Field: key, Reason: why} }

// DecodeValues translates logical JSON keys to the materialized attributes and relation endpoints.
// Derived labels and audit values are server-owned. Omission on PATCH preserves existing data.
func DecodeValues(c *metadata.Catalog, p iam.Principal, object string, values map[string]any, create bool) (Input, error) {
	out := Input{Columns: map[string]any{}, Relations: map[string][]Ref{}}
	used := map[string]bool{}
	fields, ok := c.RecordFields(object)
	if !ok {
		return out, ErrNotFound
	}
	for _, k := range fields {
		f, ft, _ := c.RecordField(object, k)
		keys := []string{}
		multiple := ft.Collection || ft.Relation == "many" || ft.Relation == "parents"
		if multiple {
			keys = append(keys, k)
		} else {
			for _, a := range ft.Attributes {
				if a.Storage != "derived" {
					keys = append(keys, k+a.Suffix)
				}
			}
		}
		supplied := false
		for _, key := range keys {
			if _, ok := values[key]; ok {
				supplied = true
				used[key] = true
			}
		}
		can := writable(c, p, object, k, f, ft, create)
		if !supplied {
			if create && can && UnconditionallyRequired(f) && ft.Relation == "" {
				return out, invalid(k, "required")
			}
			continue
		}
		if !hasValueCodec(ft) {
			return out, invalid(k, "no record codec for this attribute composition")
		}
		if !can {
			return out, fmt.Errorf("%w: %s", ErrForbidden, k)
		}
		if ft.Relation != "" {
			refs, err := decodeRelation(k, ft, c.RelationTargets(object, k), values)
			if err != nil {
				return out, err
			}
			if len(refs) == 0 && UnconditionallyRequired(f) {
				return out, invalid(k, "required")
			}
			out.Relations[k] = refs
			continue
		}
		if ft.Collection {
			list, ok := values[k].([]any)
			if values[k] != nil && !ok || len(list) > 2048 {
				return out, invalid(k, "expected an array with at most 2048 items")
			}
			if len(list) == 0 && UnconditionallyRequired(f) {
				return out, invalid(k, "required")
			}
			collection := make([]any, 0, len(list))
			for _, item := range list {
				v, err := decodeItem(ft, item)
				if err != nil {
					return out, invalid(k, err.Error())
				}
				collection = append(collection, v)
			}
			out.Columns[k] = collection
			continue
		}
		empty := 0
		for _, a := range ft.Attributes {
			if a.Storage != "column" {
				continue
			}
			key := k + a.Suffix
			raw, present := values[key]
			if !present {
				return out, invalid(key, "missing compound attribute")
			}
			if raw == nil {
				empty++
				if UnconditionallyRequired(f) {
					return out, invalid(k, "required")
				}
				out.Columns[key] = nil
				continue
			}
			v, ok := storedValue(a.Kind, raw)
			if !ok {
				return out, invalid(key, "invalid "+a.Kind)
			}
			if s, ok := v.(string); ok && UnconditionallyRequired(f) && strings.TrimSpace(s) == "" {
				return out, invalid(k, "required")
			}
			out.Columns[key] = v
		}
		if empty != 0 && empty != len(keys) {
			return out, invalid(k, "compound attributes must be set or cleared together")
		}
	}
	for _, k := range slices.Sorted(maps.Keys(values)) {
		if !used[k] {
			return out, invalid(k, "unknown or server-managed attribute")
		}
	}
	return out, nil
}
func decodeRelation(k string, ft metadata.FieldType, targets []string, values map[string]any) ([]Ref, error) {
	many := ft.Relation == "many" || ft.Relation == "parents"
	poly := ft.Relation == "parent" || ft.Relation == "parents"
	read := func(value, typ any) (Ref, error) {
		id, ok := value.(string)
		if !ok || !ValidID(id) {
			return Ref{}, invalid(k, "invalid reference id")
		}
		obj := ""
		if poly {
			obj, _ = typ.(string)
			if !slices.Contains(targets, obj) {
				return Ref{}, invalid(k, "invalid parentType")
			}
		} else {
			obj = targets[0]
		}
		return Ref{Object: obj, ID: id}, nil
	}
	if !many {
		var idKey, typeKey string
		for _, a := range ft.Attributes {
			switch a.Role {
			case "id":
				idKey = k + a.Suffix
			case "type":
				typeKey = k + a.Suffix
			}
		}
		id, hasID := values[idKey]
		pt, hasType := values[typeKey]
		if !hasID || poly && !hasType {
			return nil, invalid(k, "incomplete reference")
		}
		if id == nil && pt == nil {
			return nil, nil
		}
		r, err := read(id, pt)
		if err != nil {
			return nil, err
		}
		return []Ref{r}, nil
	}
	list, ok := values[k].([]any)
	if !ok || len(list) > 2048 {
		return nil, invalid(k, "expected an array with at most 2048 references")
	}
	refs := make([]Ref, 0, len(list))
	seen := map[string]bool{}
	expected := 1
	if poly {
		expected++
	}
	for _, item := range list {
		m, ok := item.(map[string]any)
		if !ok || len(m) != expected {
			return nil, invalid(k, "expected id and, for polymorphic links, parentType")
		}
		r, err := read(m["id"], m["parentType"])
		if err != nil {
			return nil, err
		}
		if seen[r.ID] {
			return nil, invalid(k, "duplicate reference")
		}
		seen[r.ID] = true
		refs = append(refs, r)
	}
	return refs, nil
}
func decodeItem(t metadata.FieldType, item any) (any, error) {
	members := []metadata.AttributeTemplate{}
	for _, a := range t.Attributes {
		if a.Storage == "column" {
			members = append(members, a)
		}
	}
	if len(t.Attributes) == 1 && len(members) == 1 {
		v, ok := storedValue(members[0].Kind, item)
		if ok && v != nil {
			return v, nil
		}
	}
	if m, ok := item.(map[string]any); ok && len(t.Attributes) > 1 && len(m) == len(members) {
		out := map[string]any{}
		for _, a := range members {
			raw, present := m[a.Role]
			v, ok := storedValue(a.Kind, raw)
			if !present || !ok || v == nil {
				return nil, ErrInvalid
			}
			out[a.Role] = v
		}
		return out, nil
	}
	return nil, ErrInvalid
}

var decimalPattern = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`)

func storedValue(kind string, raw any) (any, bool) {
	if raw == nil {
		return nil, true
	}
	v, ok := wireValue(kind, raw)
	if !ok {
		return nil, false
	}
	switch kind {
	case "uuid":
		return v, ValidID(v.(string))
	case "date":
		_, err := time.Parse(time.DateOnly, v.(string))
		return v, err == nil
	case "datetime":
		_, err := time.Parse(time.RFC3339Nano, v.(string))
		return v, err == nil
	case "decimal":
		s := fmt.Sprint(v)
		return s, len(s) <= 1000 && decimalPattern.MatchString(s)
	case "integer":
		if n, ok := v.(json.Number); ok {
			_, err := n.Int64()
			return n, err == nil
		}
	case "text":
		return v, !strings.ContainsRune(v.(string), 0)
	}
	return v, true
}
