package metadata

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"

	"mpcrm/internal/core/expressions/formula"
)

// CompiledFormat scopes Redis entries independently of the public catalog digest.
const CompiledFormat = 1

// Keep compiled values and provenance together. Source documents stay in
// PostgreSQL and operations never publish pending role creation receipts.
type compiledCatalog struct {
	Attributes                map[string][]Attribute
	Indexes                   map[string]ObjectIndexes
	CatalogOwners             map[string]catalogOwner
	TaskScopes                map[string]string
	Version                   int
	Definitions               Definitions
	Roles                     RoleKeys
	Templates                 map[string]RoleTemplate
	Resources                 resourcePolicies
	Policies, FactoryPolicies map[string]ObjectACL
	FactoryDefaults           ObjectACL
	FactoryRoles, CustomRoles map[string]map[string]bool
	MissingPolicies           []string
	InstallationObjects       map[string]bool
	Overrides                 map[string]json.RawMessage
}

type catalogOwner struct{ Object, Field string }

// CompiledBytes produces the deterministic bytes authenticated at acceptance.
func (c *Catalog) CompiledBytes() ([]byte, error) {
	owners := make(map[string]catalogOwner, len(c.factoryCatalogs))
	for id, owner := range c.factoryCatalogs {
		owners[id] = catalogOwner{owner.object, owner.field}
	}
	return json.Marshal(compiledCatalog{
		Attributes: c.attributes, Indexes: c.indexes, CatalogOwners: owners, TaskScopes: c.taskFieldScopes,
		Version: CompiledFormat, Definitions: c.definitions, Roles: c.roleKeys.byKey,
		Templates: c.roleDefinitions, Resources: c.resourcePolicies, Policies: c.policies,
		FactoryPolicies: c.factoryPolicies, FactoryDefaults: c.factoryACLDefaults,
		FactoryRoles: c.factoryObjectRoles, CustomRoles: c.customObjectRoles,
		MissingPolicies: c.missingObjectPolicies, InstallationObjects: c.installationObjects,
		Overrides: c.overrideSources,
	})
}

// LoadCompiled accepts only the exact payload committed by PostgreSQL. A role
// may have been created independently of the latest publication. In that case
// the regular loader must resolve those identities and any pending grants.
func (compiler Compiler) LoadCompiled(raw []byte, digest, hash string, roles RoleKeys) *Catalog {
	sum := sha256.Sum256(raw)
	if hex.EncodeToString(sum[:]) != hash {
		return nil
	}
	var cached compiledCatalog
	if json.Unmarshal(raw, &cached) != nil || cached.Version != CompiledFormat {
		return nil
	}
	index, err := indexRoleKeys(roles)
	if err != nil || !maps.Equal(index.byKey, cached.Roles) {
		return nil
	}
	c := &Catalog{
		maxHops: formula.DefaultMaxHops, definitions: cached.Definitions, attributes: cached.Attributes,
		indexes: cached.Indexes, uniqueFields: map[relationKey]bool{}, factoryCatalogs: map[string]relationKey{},
		taskFieldScopes: cached.TaskScopes, roleKeys: index, roleDefinitions: cached.Templates,
		resourcePolicies: cached.Resources, policies: cached.Policies, factoryPolicies: cached.FactoryPolicies,
		factoryACLDefaults: cached.FactoryDefaults, factoryObjectRoles: cached.FactoryRoles,
		customObjectRoles: cached.CustomRoles, missingObjectPolicies: cached.MissingPolicies,
		installationObjects: cached.InstallationObjects, overrideSources: cached.Overrides,
	}
	if compiler.MaxHops != nil {
		c.maxHops = *compiler.MaxHops
	}
	for id, owner := range cached.CatalogOwners {
		c.factoryCatalogs[id] = relationKey{owner.Object, owner.Field}
	}
	for name, indexes := range c.indexes {
		for _, field := range indexes.Fields {
			if field.Unique {
				c.uniqueFields[relationKey{name, field.Field}] = true
			}
		}
	}
	// Runtime indexes and executable programs are local to the process.
	// Rebind with this startup's hop limit before exposing any access policy.
	if c.indexRecordFields() != nil {
		return nil
	}
	c.bindings, err = compileRelationBindings(c.definitions, c.IsUnique)
	if err != nil || c.bindOptionCatalogs() != nil || c.compileExpressions() != nil {
		return nil
	}
	c.indexActiveMembers()
	for object := range c.definitions.Objects {
		if c.validateObjectViews(object) != nil {
			return nil
		}
	}
	if c.updateACLDigest() != nil || c.digest != digest {
		return nil
	}
	return c
}
