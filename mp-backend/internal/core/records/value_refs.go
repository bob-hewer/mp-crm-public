package records

import (
	"slices"
	"strconv"

	"mpcrm/internal/core/metadata"
)

func decodeRelation(key string, t metadata.FieldType, targets []string, raw map[string]any) ([]Ref, error) {
	return decodeReferences(key, t, targets, raw, true)
}
func decodeReferences(key string, t metadata.FieldType, targets []string, raw map[string]any, submitted bool) ([]Ref, error) {
	many := multiple(t)
	poly := t.Relation == "parent" || t.Relation == "parents"
	idAttr, typeAttr := "", ""
	for _, a := range t.Attributes {
		switch a.Role {
		case "id":
			idAttr = key + a.Suffix
		case "type":
			typeAttr = key + a.Suffix
		}
	}
	read := func(id, typ any, path string) (Ref, *FieldError) {
		s, ok := id.(string)
		if !ok || !ValidID(s) {
			e := issue(key, "invalid_reference")
			e.Attribute = idAttr
			if path != "" {
				e.Path = path + "/id"
			}
			return Ref{}, e
		}
		obj := ""
		if poly {
			obj, _ = typ.(string)
			if !slices.Contains(targets, obj) {
				e := issue(key, "invalid_target")
				e.Attribute = typeAttr
				if path != "" {
					e.Path = path + "/parentType"
				}
				return Ref{}, e
			}
		} else if len(targets) == 1 {
			obj = targets[0]
		} else {
			return Ref{}, issue(key, "invalid_target")
		}
		return Ref{Object: obj, ID: s}, nil
	}
	if !many {
		id, hasID := raw[idAttr]
		typ, hasType := raw[typeAttr]
		if !hasID || poly && !hasType {
			return nil, issue(key, "incomplete_value")
		}
		if id == nil && typ == nil {
			return nil, nil
		}
		r, e := read(id, typ, "")
		if e != nil {
			return nil, e
		}
		return []Ref{r}, nil
	}
	list, ok := raw[key].([]any)
	if raw[key] != nil && !ok || submitted && len(list) > maxCollectionItems {
		return nil, issue(key, "invalid_reference_list")
	}
	out := make([]Ref, 0, len(list))
	seen := map[string]bool{}
	expected := 1
	if poly {
		expected++
	}
	for i, item := range list {
		path := pointer(key) + "/" + strconv.Itoa(i)
		m, ok := item.(map[string]any)
		if !ok || len(m) != expected {
			e := issue(key, "invalid_reference")
			e.Path = path
			return nil, e
		}
		r, e := read(m["id"], m["parentType"], path)
		if e != nil {
			return nil, e
		}
		if seen[r.ID] {
			e := issue(key, "duplicate_reference")
			e.Path = path
			return nil, e
		}
		seen[r.ID] = true
		out = append(out, r)
	}
	return out, nil
}
