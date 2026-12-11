package expressions

import (
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type Path = metadata.FieldPath
type Step = metadata.PathStep

func QueryEnabled(f metadata.Field, operation string) bool {
	return metadata.QueryEnabled(f, operation)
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
	p, err := cat.QueryPath(object, path, collection)
	if err != nil {
		return Path{}, records.ErrInvalid
	}
	return p, nil
}
func LinkAttribute(cat *metadata.Catalog, object, key string) (metadata.Attribute, error) {
	a, err := cat.QueryLink(object, key)
	if err != nil {
		return metadata.Attribute{}, records.ErrInvalid
	}
	return a, nil
}
