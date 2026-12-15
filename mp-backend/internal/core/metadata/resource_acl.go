package metadata

import (
	"fmt"
	"maps"
	"path"
	"slices"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records/identity"
)

// Each published resource has a closed list of actions. Presence of an action
// with an empty role set allows the administrator bypass for that action only.
type resourcePolicies map[string]map[string]resourcePolicy
type resourcePolicy map[string]map[string]bool // action -> granted roles

func resourceACLDirectory(dir string) bool { return dir == "acl/files" || dir == "acl/admin" }

func (c *Catalog) ValidResourceAction(namespace, resource, action string) bool {
	_, ok := c.resourcePolicies[namespace][resource][action]
	return ok
}

// AllowsResource applies the union of assigned roles without consulting or
// copying record ACLs. A live administrator may use any published action.
func (c *Catalog) AllowsResource(namespace, resource, action string, actor access.Membership) bool {
	granted, known := c.resourcePolicies[namespace][resource][action]
	if !known || actor.Administrator {
		return known
	}
	roles := actor.Roles
	if len(granted) < len(roles) {
		roles, granted = granted, roles
	}
	for role, assigned := range roles {
		if assigned && granted[role] {
			return true
		}
	}
	return false
}

// ResourceRoleIDs lists the effective role references to verify transactionally
// when publishing the catalog. A removed inherited grant is not a reference.
func (c *Catalog) ResourceRoleIDs() []string {
	roles := map[string]bool{}
	for _, space := range c.resourcePolicies {
		for _, policy := range space {
			for _, granted := range policy {
				maps.Copy(roles, granted)
			}
		}
	}
	return slices.Sorted(maps.Keys(roles))
}

func (c *Catalog) combineResourceACL(factory, custom map[string]document) (resourcePolicies, error) {
	out := resourcePolicies{}
	for _, file := range slices.Sorted(maps.Keys(custom)) {
		if factory[file] == nil {
			return nil, fmt.Errorf("custom %s: unknown resource", file)
		}
	}
	for _, file := range slices.Sorted(maps.Keys(factory)) {
		base, err := c.roleKeys.flattenACL(factory[file], resourceACLFile)
		if err != nil {
			return nil, fmt.Errorf("factory %s: %w", file, err)
		}
		p, err := factoryResourceACL(base)
		if err != nil {
			return nil, fmt.Errorf("factory %s: %w", file, err)
		}
		patch, err := c.roleKeys.flattenACL(custom[file], resourceACLFile)
		if err != nil {
			return nil, &SourceFileError{File: file, Err: err}
		}
		if err := p.applyOverride(patch); err != nil {
			return nil, c.roleKeys.grantSourceError(file, custom[file], resourceACLFile, err)
		}
		space := path.Base(path.Dir(file))
		if out[space] == nil {
			out[space] = map[string]resourcePolicy{}
		}
		out[space][definitionName(file)] = p
	}
	return out, nil
}

func factoryResourceACL(doc document) (resourcePolicy, error) {
	var file struct {
		Actions []string            `json:"actions"`
		Grants  map[string]struct{} `json:"grants,omitempty"`
	}
	if err := decodeSource(doc, &file); err != nil {
		return nil, err
	}
	if len(file.Actions) == 0 {
		return nil, fmt.Errorf("resource requires at least one action")
	}
	p := resourcePolicy{}
	for _, action := range file.Actions {
		if !validIdentifier(action, fieldName) || p[action] != nil {
			return nil, fmt.Errorf("invalid or duplicate action %q", action)
		}
		p[action] = map[string]bool{}
	}
	for _, key := range slices.Sorted(maps.Keys(file.Grants)) {
		if err := p.setGrant(key, true); err != nil {
			return nil, err
		}
	}
	return p, nil
}

func (p resourcePolicy) applyOverride(doc document) error {
	for _, name := range slices.Sorted(maps.Keys(doc)) {
		if name != "grants" {
			return AtSourcePath("/"+escapePointer(name), fmt.Errorf("unexpected resource ACL override"))
		}
		grants, ok := doc[name].(document)
		if !ok {
			return AtSourcePath("/grants", fmt.Errorf("expected grants keyed by role/action"))
		}
		for _, key := range slices.Sorted(maps.Keys(grants)) {
			value := grants[key]
			if body, ok := value.(document); value != nil && (!ok || len(body) != 0) {
				return AtSourcePath("/grants/"+escapePointer(key), fmt.Errorf("grant must be an empty object or null"))
			}
			if err := p.setGrant(key, value != nil); err != nil {
				return err
			}
		}
	}
	return nil
}

func (p resourcePolicy) setGrant(key string, enabled bool) error {
	role, action, ok := strings.Cut(key, "/")
	if !ok || !identity.Valid(role) || p[action] == nil {
		return fmt.Errorf("invalid role/action key %q", key)
	}
	if enabled {
		p[action][role] = true
	} else {
		delete(p[action], role)
	}
	return nil
}
