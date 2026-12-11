package metadata

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions/formula"
)

// A FieldPath is bound to a single catalog revision. Consumers still authorize
// every step against the actual row or draft before reading its value.
type FieldPath struct {
	// Projection is the scalar suffix after one to-many hop. The suffix may
	// contain a single to-one link but no further collection projection.
	Projection *FieldPath
	Steps      []PathStep
	Object     string
	Attribute  Attribute
	Kind       string // Expression kind, including [] for collections.
}

type PathStep struct {
	Object string
	Link   Attribute
	Target string
}

func QueryEnabled(field Field, operation string) bool {
	data := field.Settings["query"]
	if data == nil {
		return true
	}
	var flags map[string]bool
	if json.Unmarshal(data, &flags) != nil {
		return false
	}
	enabled, set := flags[operation]
	return !set || enabled
}

// Query paths honor query settings. Calculation paths use the independent
// Calculable policy and may refer to other compiled fields.
func (cat *Catalog) QueryPath(object, key string, collection bool) (FieldPath, error) {
	return cat.resolveFieldPath(object, key, collection, nil)
}
func (cat *Catalog) QueryLink(object, key string) (Attribute, error) {
	return cat.linkAttribute(object, key, false)
}
func (cat *Catalog) resolveFieldPath(object, path string, collection bool, computed func(string, string) (string, error)) (FieldPath, error) {
	var result FieldPath
	parts := strings.Split(path, ".")
	if !formula.ValidPath(path) {
		return result, formula.ErrInvalid
	}
	part := &result
	for _, key := range parts[:len(parts)-1] {
		b, ok := cat.RelationBinding(object, key)
		if !ok || b.TargetObject == "" || computed != nil && !cat.ObjectUse(b.TargetObject).Calculable {
			return result, formula.ErrInvalid
		}
		link, err := cat.linkAttribute(object, key, computed != nil)
		if err != nil {
			return result, err
		}
		if b.Reversed || b.OwnerCardinality == "many" {
			if !collection {
				return result, formula.ErrInvalid
			}
			result.Object, result.Attribute = object, link
			result.Projection = &FieldPath{}
			part = result.Projection
			collection = false
		} else {
			part.Steps = append(part.Steps, PathStep{object, link, b.TargetObject})
		}
		object = b.TargetObject
	}
	key := parts[len(parts)-1]
	if collection {
		if b, ok := cat.RelationBinding(object, key); ok {
			// A final membership lookup traverses the link to check target visibility.
			if computed != nil && !cat.ObjectUse(b.TargetObject).Calculable || len(result.Steps) >= formula.MaxHops || b.TargetObject == "" || (!b.Reversed && b.OwnerCardinality != "many") {
				return result, formula.ErrInvalid
			}
			link, err := cat.linkAttribute(object, key, computed != nil)
			if err != nil {
				return result, err
			}
			result.Object, result.Attribute, result.Kind = object, link, "uuid[]"
			return result, nil
		}
	}
	for _, a := range cat.attributes[object] {
		if a.Key != key {
			continue
		}
		f, ft, ok := cat.RecordField(object, a.Field)
		if !ok || ft.Collection != collection || (collection && len(ft.Attributes) != 1) || ft.Relation != "" || a.Kind == "json" {
			break
		}
		if computed != nil {
			if !cat.AttributeUse(object, key).Calculable {
				break
			}
			// A formula configured on a regular input is a rule. Consumers
			// read its column and must keep the actual attribute kind.
			if a.Kind == "result" {
				kind, err := computed(object, a.Field)
				if err != nil {
					return result, err
				}
				if kind == "" {
					break
				}
				a.Kind = kind
			} else if a.Storage != "column" {
				break
			}
		} else if !QueryEnabled(f, "filter") || a.Storage != "column" || a.Kind == "result" {
			break
		}
		part.Object = object
		part.Attribute = a
		part.Kind = a.Kind
		result.Kind = a.Kind
		if collection || result.Projection != nil {
			result.Kind += "[]"
		}
		return result, nil
	}
	return result, formula.ErrInvalid
}

func (cat *Catalog) linkAttribute(object, key string, calculation bool) (Attribute, error) {
	f, ft, ok := cat.RecordField(object, key)
	if ok && ft.Relation != "" && (calculation || QueryEnabled(f, "filter")) {
		for _, a := range cat.attributes[object] {
			if a.Field == key && a.Role == "id" {
				if calculation && !cat.AttributeUse(object, a.Key).Calculable {
					return Attribute{}, formula.ErrInvalid
				}
				return a, nil
			}
		}
	}
	return Attribute{}, formula.ErrInvalid
}
