package metadata

import (
	"fmt"
	"maps"
	"slices"
)

// RelationTargetCandidates lists objects that an administrator may choose when
// defining a relation. The caller still enforces the actor's permissions.
func (c *Catalog) RelationTargetCandidates() []string {
	var candidates []string
	for key := range c.definitions.Objects {
		if c.canAuthorTarget(key) {
			candidates = append(candidates, key)
		}
	}
	slices.Sort(candidates)
	return candidates
}

func (c *Catalog) canAuthorTarget(key string) bool {
	access := c.ObjectUse(key)
	return access.Relatable && access.ManualRelationTarget
}

type relationKey struct{ object, field string }
type factoryBinding struct {
	fieldType, cardinality, inverseOf string
	targets                           map[string]bool
}

// Provenance is needed only while loading source files. A published definition
// can use its factory edges without retaining a permission to author those edges.
type sourceDefinitions struct {
	factoryCatalogs                     map[string]relationKey
	roleDefinitions                     map[string]RoleTemplate
	installationObjects                 map[string]bool
	overrides                           map[string]document
	factoryResources, instanceResources map[string]document
	defaultACL                          document
	factoryACL, instanceACL             map[string]document
	Definitions
	factoryBindings map[relationKey]factoryBinding
}

func factoryRelationBindings(d Definitions) map[relationKey]factoryBinding {
	bindings := make(map[relationKey]factoryBinding)
	for object, o := range d.Objects {
		for field, r := range o.Relations {
			typ := o.Fields[field].Type
			targets := make(map[string]bool, len(r.Targets))
			for _, target := range r.Targets {
				targets[target] = true
			}
			bindings[relationKey{object, field}] = factoryBinding{fieldType: typ, cardinality: d.FieldTypes[typ].Relation, inverseOf: r.InverseOf, targets: targets}
		}
	}
	return bindings
}

func (c *Catalog) checkRelationAuthoring(factory map[relationKey]factoryBinding) error {
	for _, object := range slices.Sorted(maps.Keys(c.definitions.Objects)) {
		o := c.definitions.Objects[object]
		for _, field := range slices.Sorted(maps.Keys(o.Relations)) {
			// The compiler inserts the audit edges. Instance files cannot declare or
			// override them, including on an otherwise entirely custom object.
			if isAuditField(field) {
				continue
			}
			old := factory[relationKey{object, field}]
			typ := o.Fields[field].Type
			sameBinding := old.fieldType == typ && old.cardinality == c.definitions.FieldTypes[typ].Relation && old.inverseOf == o.Relations[field].InverseOf
			for _, target := range o.Relations[field].Targets {
				if sameBinding && old.targets[target] {
					continue
				}
				if !c.canAuthorTarget(target) {
					return fmt.Errorf("custom relation %s.%s may not select target %q: %w", object, field, target, ErrChangeForbidden)
				}
			}
		}
	}
	return nil
}
