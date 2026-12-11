package expressions

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// A Path is bound to a single catalog revision. Consumers still authorize
// every step against the actual row or draft before reading its value.
type Path struct {
	// Projection is the scalar suffix after one to-many hop. The suffix may
	// contain a single to-one link but no further collection projection.
	Projection *Path
	Steps      []Step
	Object     string
	Attribute  metadata.Attribute
	Kind       string // Expression kind, including [] for collections.
}

type Step struct {
	Object string
	Link   metadata.Attribute
	Target string
}

const MaxHops = 2

func QueryEnabled(field metadata.Field, operation string) bool {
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

// ResolvePath follows only single, fixed-type endpoints. A collection
// needs an explicit quantifier or reduction to produce a scalar.
func ResolvePath(cat *metadata.Catalog, object, path string) (Path, error) {
	return resolve(cat, object, path, false)
}

// ResolveCollection accepts a scalar array, a fixed-target to-many link or
// one scalar per member. ACL checks use the original attribute, even when its
// storage representation differs from the semantic element type.
func ResolveCollection(cat *metadata.Catalog, object, path string) (Path, error) {
	return resolve(cat, object, path, true)
}

func resolve(cat *metadata.Catalog, object, path string, collection bool) (Path, error) {
	var result Path
	parts := strings.Split(path, ".")
	if !validPath(path) {
		return result, records.ErrInvalid
	}
	part := &result
	for _, key := range parts[:len(parts)-1] {
		b, ok := cat.RelationBinding(object, key)
		if !ok || b.TargetObject == "" {
			return result, records.ErrInvalid
		}
		link, err := LinkAttribute(cat, object, key)
		if err != nil {
			return result, err
		}
		if b.Reversed || b.OwnerCardinality == "many" {
			if !collection {
				return result, records.ErrInvalid
			}
			result.Object, result.Attribute = object, link
			result.Projection = &Path{}
			part = result.Projection
			collection = false
		} else {
			part.Steps = append(part.Steps, Step{object, link, b.TargetObject})
		}
		object = b.TargetObject
	}
	key := parts[len(parts)-1]
	if collection {
		if b, ok := cat.RelationBinding(object, key); ok {
			// A final membership lookup traverses the link to check target visibility.
			if len(result.Steps) >= MaxHops || b.TargetObject == "" || (!b.Reversed && b.OwnerCardinality != "many") {
				return result, records.ErrInvalid
			}
			link, err := LinkAttribute(cat, object, key)
			if err != nil {
				return result, err
			}
			result.Object, result.Attribute, result.Kind = object, link, "uuid[]"
			return result, nil
		}
	}
	for _, a := range cat.Attributes(object) {
		if a.Key != key {
			continue
		}
		f, ft, ok := cat.RecordField(object, a.Field)
		if !ok || !QueryEnabled(f, "filter") || ft.Collection != collection || (collection && len(ft.Attributes) != 1) || ft.Relation != "" || a.Storage != "column" || a.Kind == "json" || a.Kind == "result" {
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
	return result, records.ErrInvalid
}

func LinkAttribute(cat *metadata.Catalog, object, key string) (metadata.Attribute, error) {
	f, ft, ok := cat.RecordField(object, key)
	if ok && ft.Relation != "" && QueryEnabled(f, "filter") {
		for _, a := range cat.Attributes(object) {
			if a.Field == key && a.Role == "id" {
				return a, nil
			}
		}
	}
	return metadata.Attribute{}, records.ErrInvalid
}
