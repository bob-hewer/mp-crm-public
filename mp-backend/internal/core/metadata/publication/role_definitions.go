package publication

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"reflect"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

// Keep the last accepted factory recipe with General. It is the ancestor for
// the next upgrade, independent of both an operator's edits and a wrapping revision.
func roleDocument(t metadata.RoleTemplate, baseline *metadata.RoleTemplate) (json.RawMessage, error) {
	raw, err := json.Marshal(t)
	if err != nil || baseline == nil {
		return raw, err
	}
	var d map[string]json.RawMessage
	if err = json.Unmarshal(raw, &d); err != nil {
		return nil, err
	}
	d[metadata.RoleFactoryBaseKey], err = json.Marshal(baseline)
	if err != nil {
		return nil, err
	}
	return json.Marshal(d)
}
func previousRecipe(raw []byte) (*metadata.RoleTemplate, error) {
	if raw == nil {
		return nil, nil
	}
	var d map[string]json.RawMessage
	if err := json.Unmarshal(raw, &d); err != nil {
		return nil, err
	}
	if d[metadata.RoleFactoryBaseKey] == nil {
		return nil, nil
	}
	t, err := metadata.DecodeRoleDefinition(metadata.GeneralRoleKey, d[metadata.RoleFactoryBaseKey])
	return &t, err
}

// Merge only values which still match their old factory value, including
// absence. New actions can be introduced without replacing sibling decisions.
func mergeFactory(old, current, next map[string]any) map[string]any {
	result := maps.Clone(current)
	keys := maps.Clone(old)
	maps.Copy(keys, next)
	for k := range keys {
		a, had := old[k]
		b, has := current[k]
		n, now := next[k]
		if had == has && reflect.DeepEqual(a, b) {
			if now {
				result[k] = n
			} else {
				delete(result, k)
			}
			continue
		}
		x, xok := a.(map[string]any)
		y, yok := b.(map[string]any)
		z, zok := n.(map[string]any)
		if xok && yok && zok {
			result[k] = mergeFactory(x, y, z)
		}
	}
	return result
}
func mergeRoleSettings(old, current, next metadata.RoleTemplate) (metadata.RoleTemplate, error) {
	doc := func(t metadata.RoleTemplate) map[string]any {
		raw, _ := json.Marshal(t)
		d, _ := jsonutil.ParseObject(raw)
		return d
	}
	raw, err := json.Marshal(mergeFactory(doc(old), doc(current), doc(next)))
	if err != nil {
		return metadata.RoleTemplate{}, err
	}
	return metadata.DecodeRoleDefinition(metadata.GeneralRoleKey, raw)
}

type roleChange struct {
	key       string
	old, next metadata.RoleTemplate
	pin       bool
}

// Previously both workspaces followed the record ACL alone and a key manager
// could also list and issue keys. Keep an independent resource override in
// that role's policy so it cannot become the default for future roles.
func upgradeWorkspaceRole(old metadata.RoleTemplate, keyManager bool) (template, policy metadata.RoleTemplate) {
	next := old
	next.Admin = maps.Clone(old.Admin)
	for _, module := range []string{"crm", "tasks"} {
		if next.Admin[module] == nil {
			next.Admin[module] = map[string]bool{"read": true}
		}
	}
	if next.Admin["actions"] == nil {
		next.Admin["actions"] = map[string]bool{"read": false, "create": false, "update": false}
	}
	withKeys := func(enabled bool) metadata.RoleTemplate {
		result := next
		result.Admin = maps.Clone(next.Admin)
		keys := maps.Clone(old.Admin["apiKeys"])
		for _, action := range []string{"read", "create"} {
			if _, ok := keys[action]; !ok {
				keys[action] = enabled
			}
		}
		result.Admin["apiKeys"] = keys
		return result
	}
	return withKeys(old.Admin["apiKeys"]["update"]), withKeys(keyManager)
}

// A new delegated operation starts disabled. Never turn the absence of
// a historical jobs.create flag into permission to administer all queues.
func upgradeDelegatedRole(c *metadata.Catalog, old, role metadata.RoleTemplate) metadata.RoleTemplate {
	role.Admin = maps.Clone(role.Admin)
	for resource, actions := range map[string][]string{
		"audit": {"read"}, "automations": {"read", "create", "update"},
		"triggers": {"update"}, "webhooks": {"update"},
		"users": {"read"}, "roles": {"read"}, "sharedFilters": {"update"}, "groups": {"read"},
		"catalogs": {"read", "update"}, "localization": {"read", "update"}, "outgoing": {"read", "update"},
	} {
		if old.Admin[resource] != nil || role.Admin[resource] != nil {
			continue
		}
		defaults := map[string]bool{}
		for _, action := range actions {
			if c.ValidResourceAction("admin", resource, action) {
				defaults[action] = false
			}
		}
		if len(defaults) != 0 {
			role.InheritSetting(resource, defaults)
		}
	}
	if _, hadCreate := old.Admin["jobs"]["create"]; !hadCreate && c.ValidResourceAction("admin", "jobs", "create") {
		jobs := role.Admin["jobs"]
		if _, decided := jobs["create"]; !decided && jobs != nil {
			role.Admin["jobs"] = maps.Clone(jobs)
			role.Admin["jobs"]["create"] = false
		}
	}
	return role
}

// A browser edit is relative to the displayed effective grants. Keep the
// role template's previous values for unchanged resource overrides.
func editedResources(stored, displayed, requested map[string]map[string]bool) map[string]map[string]bool {
	for resource, actions := range requested {
		for action, enabled := range actions {
			if _, present := stored[resource][action]; !present || enabled != displayed[resource][action] {
				if stored[resource] == nil {
					stored[resource] = map[string]bool{}
				}
				stored[resource][action] = enabled
			}
		}
	}
	return stored
}

func (src sources) roleDefinitions(c *metadata.Catalog, ch *Changes, pending metadata.RoleKeys, operator bool) (map[string]metadata.RoleTemplate, []roleChange, error) {
	defs := map[string]metadata.RoleTemplate{}
	if !src.database && !src.instance.HasCustom() {
		return defs, nil, nil
	}
	if ch.Roles == nil {
		ch.Roles = map[string]json.RawMessage{}
	}
	general := metadata.GeneralRoleKey
	roles := maps.Clone(src.roles)
	if roles == nil {
		roles = metadata.RoleKeys{}
	}
	roles[general] = metadata.GeneralRoleID
	var edits []roleChange
	var recipe *metadata.RoleTemplate
	// Materialize General first for legacy roles without a definition.
	order := []string{general}
	for _, key := range slices.Sorted(maps.Keys(roles)) {
		if key != general {
			order = append(order, key)
		}
	}
	for _, key := range order {
		path := metadata.RoleDefinitionPath(key)
		prior := src.prior[path]
		raw := src.observed[path]
		if b := src.overlay[path]; b != nil {
			raw = b
		}
		if b := ch.Roles[key]; b != nil {
			raw = b
		}
		if raw == nil {
			raw = prior
		}
		var current metadata.RoleTemplate
		var err error
		if raw != nil {
			current, err = metadata.DecodeRoleDefinition(key, raw)
		} else if key == general {
			current, err = metadata.ReadGeneralRoleTemplate(src.factory)
		} else if pending[key] != "" {
			current = c.EmptyRoleDefinition()
		} else {
			current = defs[general]
		}
		if err != nil {
			return nil, nil, err
		}
		// Legacy roles had no creation marker. Preserve their current permissions,
		// including explicit lack of access, on all existing resources.
		if key != general && operator && prior == nil && raw == nil && pending[key] == "" {
			edits = append(edits, roleChange{key, current, current, true})
		}
		if prior != nil && (operator || ch.Roles[key] != nil || !bytes.Equal(raw, prior)) {
			old, err := metadata.DecodeRoleDefinition(key, prior)
			if err != nil {
				return nil, nil, err
			}
			policy := current
			if operator && old.Admin["crm"] == nil && old.Admin["tasks"] == nil && old.Admin["actions"] == nil &&
				len(old.Admin["apiKeys"]) == 1 && current.Admin["apiKeys"] != nil && c.ValidResourceAction("admin", "crm", "read") {
				member := access.Membership{Roles: map[string]bool{roles[key]: true}}
				granted := c.AllowsResource("admin", "apiKeys", "update", member)
				if granted == old.Admin["apiKeys"]["update"] {
					granted = current.Admin["apiKeys"]["update"]
				}
				current, policy = upgradeWorkspaceRole(current, granted)
			}
			if operator {
				current = upgradeDelegatedRole(c, old, current)
				policy = upgradeDelegatedRole(c, old, policy)
			}
			if !operator && ch.Roles[key] != nil {
				displayed, ok := c.EffectiveRoleDefinition(key)
				if !ok {
					return nil, nil, records.ErrNotFound
				}
				current.Admin = editedResources(old.Admin, displayed.Admin, policy.Admin)
				current.Files = editedResources(old.Files, displayed.Files, policy.Files)
				old = displayed
			}
			if !reflect.DeepEqual(old, policy) {
				edits = append(edits, roleChange{key, old, policy, false})
			}
		}
		if key == general {
			recipe, err = previousRecipe(prior)
			if err != nil {
				return nil, nil, err
			}
			if operator || recipe == nil {
				shipped, err := metadata.ReadGeneralRoleTemplate(src.factory)
				if err != nil {
					return nil, nil, err
				}
				if recipe == nil {
					edits = append(edits, roleChange{key, current, current, true})
				} else if !reflect.DeepEqual(*recipe, shipped) {
					edits = append(edits, roleChange{key, *recipe, shipped, false})
					current, err = mergeRoleSettings(*recipe, current, shipped)
					if err != nil {
						return nil, nil, err
					}
				}
				recipe = &shipped
			}
		}
		var base *metadata.RoleTemplate
		if key == general {
			// Object permissions always follow the release. Independent resource
			// grants still use the previous recipe as their migration baseline.
			current.Objects = recipe.Objects
			base = recipe
		}
		output, err := roleDocument(current, base)
		if err != nil {
			return nil, nil, err
		}
		// Preserve the accepted bytes for unchanged sources. The publisher owns the headers.
		if !sameRoleDocument(path, src.observed[path], output) {
			ch.Roles[key] = output
		} else {
			delete(ch.Roles, key)
		}
		defs[key] = current
	}
	return defs, edits, nil
}
func sameRoleDocument(path string, a, b []byte) bool {
	if a == nil || b == nil {
		return false
	}
	x, _, _, e1 := metadata.DecodeSourceFile(path, a)
	y, _, _, e2 := metadata.DecodeSourceFile(path, b)
	return e1 == nil && e2 == nil && reflect.DeepEqual(x, y)
}

func (s *Service) RoleDefinition(ctx context.Context, key string) (metadata.RoleInspection, error) {
	if err := ctx.Err(); err != nil {
		return metadata.RoleInspection{}, err
	}
	c := s.Snapshot()
	if c == nil {
		return metadata.RoleInspection{}, records.ErrUnavailable
	}
	def, ok := c.InspectRole(key)
	if !ok {
		return metadata.RoleInspection{}, records.ErrNotFound
	}
	return def, nil
}

func (s *Service) SubmitRoleDefinition(ctx context.Context, p access.Principal, key, revision string, raw json.RawMessage, policies map[string][]metadata.RoleGrant) error {
	if !metadata.ValidRoleKey(key) {
		return records.ErrNotFound
	}
	if key == metadata.GeneralRoleKey {
		return records.ErrForbidden
	}
	doc, err := jsonutil.ParseObject(raw)
	if err != nil {
		return records.ErrInvalid
	}
	for _, reserved := range []string{metadata.RoleFactoryBaseKey, "RevisionVersion", "FormatVersion"} {
		if _, present := doc[reserved]; present {
			return records.ErrInvalid
		}
	}
	definition, err := metadata.DecodeRoleDefinition(key, raw)
	if err != nil {
		return errors.Join(records.ErrInvalid, err)
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err = s.recoverPending(ctx); err != nil {
		return err
	}
	c := s.Snapshot()
	if c == nil || s.db.PublishRoleDefinition == nil {
		return records.ErrUnavailable
	}
	if err := c.ValidateRoleResources(definition); err != nil {
		return errors.Join(records.ErrInvalid, err)
	}
	if c.Digest() != revision {
		return metadata.ErrRevisionConflict
	}
	view, ok := c.InspectRole(key)
	if !ok {
		return records.ErrNotFound
	}
	// Object defaults exist for compatibility with materialized sources.
	// Editing a row must never propagate grants to every other object.
	if !reflect.DeepEqual(definition.Objects, view.Definition.Objects) || !definition.ApplySettings(view.Definition) {
		return records.ErrInvalid
	}
	raw, err = roleDocument(definition, nil)
	if err != nil {
		return err
	}
	src, err := s.sources(ctx)
	if err != nil {
		return err
	}
	if !maps.EqualFunc(src.prior, src.observed, bytes.Equal) {
		return metadata.ErrRevisionConflict
	}
	changes := Changes{Roles: map[string]json.RawMessage{key: raw}}
	if err = src.seedRoles(c, &changes, nil, nil, false); err != nil {
		return fmt.Errorf("%w: %w", records.ErrInvalid, err)
	}
	// Only replace the selected role's grants on edited objects. Never accept
	// global ownership settings or grants for another role through this path.
	for object, grants := range policies {
		if _, visible := view.Policies[object]; !visible || grants == nil {
			return records.ErrInvalid
		}
		for _, grant := range grants {
			if grant.RoleID != view.RoleID {
				return records.ErrInvalid
			}
		}
		policy, _ := c.ObjectACL(object)
		policy.Grants = slices.DeleteFunc(policy.Grants, func(g metadata.RoleGrant) bool { return g.RoleID == view.RoleID })
		policy.Grants = append(policy.Grants, grants...)
		if err := c.PreserveOwnership(object, &policy); err != nil {
			return errors.Join(records.ErrInvalid, err)
		}
		changes.ACL[object], err = c.ACLOverride(object, policy)
		if err != nil {
			return errors.Join(records.ErrInvalid, err)
		}
	}
	_, err = s.save(ctx, src, revision, changes, func(next *metadata.Catalog, expected string) error {
		return s.db.PublishRoleDefinition(ctx, next, expected, p, key)
	})
	return err
}
