package metadata

import (
	"encoding/json"
	"slices"
	"strings"

	"mpcrm/internal/core/expressions/formula"
)

// A FieldPath is bound to a single catalog revision. Consumers still authorize
// every step against the actual row or draft before reading its value.
type FieldPath struct {
	// Projection is the scalar suffix after one to-many hop. The suffix may
	// contain to-one links but no further collection projection.
	Projection *FieldPath
	Index      *int   // Select one member of this projection, yielding a scalar.
	Target     string // Concrete object selected at the collection hop.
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
	if field.Inactive() || field.Settings["workflowService"] != nil {
		return false
	}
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
	field, _, ok := cat.pathRelation(object, key, false)
	if !ok || cat.MaxHops() == 0 {
		return Attribute{}, formula.ErrInvalid
	}
	return cat.linkAttribute(object, field, false)
}

// Cardinality is a property of the endpoint. A reverse unique FK is scalar.
func (cat *Catalog) SingularLink(object, field string) bool {
	_, ft, ok := cat.RecordField(object, field)
	return ok && (ft.Relation == "one" || ft.Relation == "parent")
}

func (cat *Catalog) pathRelation(object, key string, calculation bool) (string, string, bool) {
	field, target, ok := cat.relationTarget(object, key, calculation)
	if !ok {
		return "", "", false
	}
	use := cat.ObjectUse(target)
	return field, target, (calculation && use.Calculable) || (!calculation && use.Filterable)
}

// DisplayLink resolves the endpoint without requiring permission to filter on it.
func (cat *Catalog) DisplayLink(object, key string) (string, string, bool) {
	field, target, ok := cat.relationTarget(object, key, false)
	return field, target, ok && cat.SingularLink(object, field)
}

// A polymorphic path explicitly narrows its target. The target must belong
// to this relation's allowlist and is never inferred from user data.
func (cat *Catalog) relationTarget(object, key string, calculation bool) (string, string, bool) {
	field, target, typed := strings.Cut(key, ":")
	b, ok := cat.RelationBinding(object, field)
	if !ok {
		return "", "", false
	}
	if typed {
		if calculation || b.TargetObject != "" || !slices.Contains(cat.definitions.Objects[object].Relations[field].Targets, target) {
			return "", "", false
		}
	} else {
		target = b.TargetObject
	}
	if target == "" {
		return "", "", false
	}
	return field, target, true
}

func (cat *Catalog) resolveFieldPath(object, path string, collection bool, computed func(string, string) (string, error)) (FieldPath, error) {
	var result FieldPath
	parts, indexedHop, index, valid := formula.PathParts(path)
	if !valid || len(parts)-1 > cat.MaxHops() || indexedHop >= 0 && collection {
		return result, formula.ErrInvalid
	}
	part := &result
	for hop, key := range parts[:len(parts)-1] {
		field, target, ok := cat.pathRelation(object, key, computed != nil)
		if !ok {
			return result, formula.ErrInvalid
		}
		link, err := cat.linkAttribute(object, field, computed != nil)
		if err != nil {
			return result, err
		}
		if !cat.SingularLink(object, field) {
			if hop == indexedHop {
				result.Index = &index
			} else if !collection {
				return result, formula.ErrInvalid
			}
			result.Object, result.Attribute, result.Target = object, link, target
			result.Projection = &FieldPath{}
			part = result.Projection
			collection = false
		} else {
			if hop == indexedHop {
				return result, formula.ErrInvalid
			}
			part.Steps = append(part.Steps, PathStep{object, link, target})
		}
		object = target
	}
	key := parts[len(parts)-1]
	if collection {
		if field, target, ok := cat.pathRelation(object, key, computed != nil); ok {
			// A final membership lookup traverses the link to check target visibility.
			if len(result.Steps) >= cat.MaxHops() || cat.SingularLink(object, field) {
				return result, formula.ErrInvalid
			}
			link, err := cat.linkAttribute(object, field, computed != nil)
			if err != nil {
				return result, err
			}
			result.Object, result.Attribute, result.Kind, result.Target = object, link, "uuid[]", target
			return result, nil
		}
	}
	// These reserved discriminator names are shorthand for the field parent.
	if computed == nil && (key == "parentType" || key == "parentTypes") {
		if b, ok := cat.RelationBinding(object, "parent"); ok && b.TargetObject == "" {
			key = "parentParent" + strings.TrimPrefix(key, "parent")
		}
	}
	for _, a := range cat.attributes[object] {
		if a.Key != key {
			continue
		}
		f, ft, ok := cat.RecordField(object, a.Field)
		if ok && computed == nil && a.Role == "type" && a.Storage == "reference" && (ft.Relation == "parent" || ft.Relation == "parents") {
			if !QueryEnabled(f, "filter") || collection != (ft.Relation == "parents") || len(parts) > cat.MaxHops() {
				break
			}
			// Resolving the discriminator reads the target identity. It counts
			// as a hop and uses both the ID and type attribute permissions.
			a.Kind = "objectType"
			part.Object, part.Attribute, part.Kind = object, a, a.Kind
			result.Kind = part.Kind
			if collection || result.Projection != nil && result.Index == nil {
				result.Kind += "[]"
			}
			return result, nil
		}
		if !ok || ft.Collection != collection || (computed != nil && collection && len(ft.Attributes) != 1) || ft.Relation != "" || a.Kind == "json" {
			break
		}
		if computed != nil {
			if !cat.AttributeUse(object, key).Calculable {
				break
			}
			// Bind ordinary formulas too, so cycles through their stored
			// attributes are rejected. Keep the declared column kind.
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
			} else if f.Settings["formula"] != nil {
				if _, err := computed(object, a.Field); err != nil {
					return result, err
				}
			}
		} else {
			if !QueryEnabled(f, "filter") {
				break
			}
			if a.Kind == "result" {
				calc, ok := cat.programs[relationKey{object, a.Field}]
				if !ok {
					break
				}
				a.Kind = calc.Program.Result
			} else if a.Storage != "column" {
				break
			}
		}
		part.Object = object
		part.Attribute = a
		part.Kind = a.Kind
		result.Kind = a.Kind
		if collection || result.Projection != nil && result.Index == nil {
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

// Hops counts relationship reads including terminal membership or identity.
// An element index selects within a link that has already been counted.
func (p FieldPath) Hops() int {
	n := len(p.Steps)
	if p.Projection != nil {
		return n + 1 + p.Projection.Hops()
	}
	if p.Target != "" || p.Kind == "relation" || p.Kind == "objectType" || p.Kind == "objectType[]" {
		n++
	}
	return n
}
