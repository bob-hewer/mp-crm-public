package metadata

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"reflect"
	"slices"
	"strings"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/utils/jsonutil"
)

// Keys stay stable when a second role or a new operation is introduced.
// Actions and scopes belong to the key; duplicating them in the body could
// give one override two incompatible identities.
type fileGrant struct {
	Fields          []string               `json:"fields,omitzero"`
	FieldAccess     map[string]AccessLevel `json:"fieldAccess,omitempty"`
	AttributeAccess map[string]AccessLevel `json:"attributeAccess,omitempty"`
}
type aclDocument struct {
	OwnerField string               `json:"ownerField,omitempty"`
	GroupField string               `json:"groupField,omitempty"`
	Grants     map[string]fileGrant `json:"grants,omitempty"`
}

func grantKey(g RoleGrant) string { return g.RoleID + "/" + g.Action + "/" + g.Scope }

// ProtectedFieldsAction is an additional object permission. It never grants
// access to a row or replaces the ordinary action and field checks.
const ProtectedFieldsAction = "protected_fields"

var objectActions = [...]string{"create", "read", "update", "delete", "relate", "assign", "read_feed", "comment", "attach", ProtectedFieldsAction}

func validGrantAction(action string) bool {
	return slices.Contains(objectActions[:], grantAction(action))
}

func validGrantScope(action, scope string) bool {
	if action == ProtectedFieldsAction {
		return scope == "all"
	}
	return scope == "all" || scope == "own" || scope == "group"
}

func parseGrantKey(key string) (RoleGrant, error) {
	parts := strings.Split(key, "/")
	if len(parts) != 3 || !identity.Valid(parts[0]) || !validGrantAction(parts[1]) || !validGrantScope(parts[1], parts[2]) {
		return RoleGrant{}, fmt.Errorf("invalid role/action/scope key %q", key)
	}
	return RoleGrant{RoleID: parts[0], Action: parts[1], Scope: parts[2]}, nil
}

func decodeACL(doc document) (ObjectACL, error) {
	var file aclDocument
	if err := decodeSource(doc, &file); err != nil {
		return ObjectACL{}, err
	}
	p := ObjectACL{OwnerField: file.OwnerField, GroupField: file.GroupField, Grants: []RoleGrant{}}
	for _, key := range slices.Sorted(maps.Keys(file.Grants)) {
		g, err := parseGrantKey(key)
		if err != nil {
			return ObjectACL{}, err
		}
		values := file.Grants[key]
		g.Fields, g.FieldAccess, g.AttributeAccess = values.Fields, values.FieldAccess, values.AttributeAccess
		p.Grants = append(p.Grants, g)
	}
	return CanonicalACL(p), nil
}

func encodeACL(policy ObjectACL) (document, error) {
	file := aclDocument{OwnerField: policy.OwnerField, GroupField: policy.GroupField, Grants: map[string]fileGrant{}}
	for _, g := range CanonicalACL(policy).Grants {
		key := grantKey(g)
		if _, err := parseGrantKey(key); err != nil {
			return nil, err
		}
		if _, ok := file.Grants[key]; ok {
			return nil, fmt.Errorf("duplicate grant %q", key)
		}
		file.Grants[key] = fileGrant{Fields: g.Fields, FieldAccess: g.FieldAccess, AttributeAccess: g.AttributeAccess}
	}
	raw, err := json.Marshal(file)
	if err != nil {
		return nil, err
	}
	return jsonutil.ParseObject(raw)
}

func CanonicalACL(p ObjectACL) ObjectACL {
	p.AvailableScopes = nil
	p.DefaultRoleID = ""
	p.Grants = append([]RoleGrant{}, p.Grants...)
	for i := range p.Grants {
		g := &p.Grants[i]
		g.Fields = slices.Clone(g.Fields)
		slices.Sort(g.Fields)
		g.FieldAccess = maps.Clone(g.FieldAccess)
		if len(g.FieldAccess) == 0 {
			g.FieldAccess = nil
		}
		g.AttributeAccess = maps.Clone(g.AttributeAccess)
		if len(g.AttributeAccess) == 0 {
			g.AttributeAccess = nil
		}
	}
	slices.SortFunc(p.Grants, func(a, b RoleGrant) int { return cmp.Compare(grantKey(a), grantKey(b)) })
	return p
}

func (c *Catalog) ObjectACL(object string) (ObjectACL, bool) {
	if _, ok := c.definitions.Objects[object]; !ok {
		return ObjectACL{}, false
	}
	p := CanonicalACL(c.policies[object])
	p.AvailableScopes = c.AvailableScopes(object)
	p.DefaultRoleID = GeneralRoleID
	return p, true
}

func (c *Catalog) AvailableScopes(object string) []string {
	// Every published object carries the immutable createdBy relation.
	scopes := []string{"all", "own"}
	if c.activeOwnership(object, c.policies[object]).GroupField != "" {
		scopes = append(scopes, "group")
	}
	return scopes
}
func (c *Catalog) ValidScopeField(object, field, target string) bool {
	return c.validScopeField(object, field, target, false)
}
func (c *Catalog) validScopeField(object, field, target string, disabled bool) bool {
	b, ok := c.RelationBinding(object, field)
	if !ok || b.TargetObject != target || field == "updatedBy" || !disabled && !c.FieldUse(object, field).Visible {
		return false
	}
	if b.Reversed && (target != "Group" || b.OwnerCardinality != "many") {
		return false
	}
	f := c.definitions.Objects[object].Fields[field]
	if f.Type != "relation" && f.Type != "relation_many" && f.Type != "createdBy" {
		return false
	}
	switch b.OwnerCardinality {
	case "one":
		return disabled || c.AttributeUse(object, field+"Id").Visible
	case "many":
		return target == "Group" && (disabled || c.AttributeUse(object, field+"Ids").Visible)
	}
	return false
}

func (c *Catalog) validateObjectACL(object string, p ObjectACL) error {
	o, ok := c.definitions.Objects[object]
	if !ok {
		return fmt.Errorf("unknown ACL object %q", object)
	}
	if p.OwnerField != "" && !c.validScopeField(object, p.OwnerField, "User", string(o.Settings["assigneeEnabled"]) == "false") {
		return errors.New("invalid ownerField")
	}
	if p.GroupField != "" && !c.validScopeField(object, p.GroupField, "Group", string(o.Settings["groupEnabled"]) == "false") {
		return errors.New("invalid groupField")
	}
	attrs := map[string]bool{}
	for _, a := range c.attributes[object] {
		attrs[a.Key] = true
	}
	for _, g := range p.Grants {
		if !validGrantScope(g.Action, g.Scope) {
			return fmt.Errorf("invalid scope %q for %s", g.Scope, g.Action)
		}
		if !p.supportsScope(g.Scope) {
			return fmt.Errorf("missing ownership field for %s", g.Scope)
		}
		if g.Action == ProtectedFieldsAction && (g.Fields != nil || g.FieldAccess != nil || g.AttributeAccess != nil) {
			return errors.New("protected_fields cannot specify fields or attributes")
		}
		if g.Action == "delete" && (g.Fields != nil || len(g.FieldAccess) > 0 || len(g.AttributeAccess) > 0) {
			return errors.New("delete grant cannot specify fields or attributes")
		}
		seen := map[string]bool{}
		for _, f := range g.Fields {
			if _, ok := o.Fields[f]; !ok || seen[f] {
				return fmt.Errorf("invalid or duplicate grant field %q", f)
			}
			seen[f] = true
		}
		for _, f := range slices.Sorted(maps.Keys(g.FieldAccess)) {
			if _, ok := o.Fields[f]; !ok {
				return fmt.Errorf("unknown grant field %q", f)
			}
			if !p.supportsLevel(g.FieldAccess[f]) {
				return fmt.Errorf("unsupported fieldAccess level %q for %s", g.FieldAccess[f], f)
			}
		}
		for _, a := range slices.Sorted(maps.Keys(g.AttributeAccess)) {
			if !attrs[a] {
				return fmt.Errorf("unknown grant attribute %q", a)
			}
			if !p.supportsLevel(g.AttributeAccess[a]) {
				return fmt.Errorf("unsupported attributeAccess level %q for %s", g.AttributeAccess[a], a)
			}
		}
	}
	return nil
}

// Publications hash effective policies. An explicit empty policy has the same
// meaning as an absent file. The empty set still has a digest, fencing off old
// database-only ACL publications and receipts.
func (c *Catalog) installACL(policies map[string]ObjectACL) error {
	c.policies = map[string]ObjectACL{}
	for _, object := range slices.Sorted(maps.Keys(policies)) {
		if err := c.installObjectACL(object, policies[object]); err != nil {
			return err
		}
	}
	return c.updateACLDigest()
}

func (c *Catalog) installObjectACL(object string, policy ObjectACL) error {
	p, err := c.resolveGroupField(object, policy, "")
	if err != nil {
		return fmt.Errorf("%s: %w", ObjectACLPath(object), err)
	}
	if err := c.validateObjectACL(object, p); err != nil {
		return fmt.Errorf("%s: %w", ObjectACLPath(object), err)
	}
	p = mergeDeletionGrants(p)
	if p.OwnerField != "" || p.GroupField != "" || len(p.Grants) > 0 {
		c.policies[object] = p
	} else {
		delete(c.policies, object)
	}
	return nil
}

func (c *Catalog) updateACLDigest() error {
	raw, err := c.aclReceiptBytes()
	if err != nil {
		return err
	}
	d := sha256.Sum256(raw)
	c.definitions.ACLDigest = hex.EncodeToString(d[:])
	return c.updateDigest()
}

func (c *Catalog) combineACL(defaults document, base, custom map[string]document) (map[string]ObjectACL, error) {
	defaults, err := c.roleKeys.flattenACL(defaults, objectACLFile)
	if err != nil {
		return nil, fmt.Errorf("factory %s: %w", defaultACLPath, err)
	}
	template, err := decodeACL(defaults)
	if err != nil {
		return nil, fmt.Errorf("factory %s: %w", defaultACLPath, err)
	}
	c.factoryACLDefaults = template
	out := map[string]ObjectACL{}
	names := maps.Clone(base)
	maps.Copy(names, custom)
	c.factoryPolicies = map[string]ObjectACL{}
	c.factoryObjectRoles = map[string]map[string]bool{}
	c.customObjectRoles = map[string]map[string]bool{}
	for object := range c.definitions.Objects {
		if _, ok := names[object]; !ok {
			names[object] = nil
		}
	}
	for _, key := range slices.Sorted(maps.Keys(names)) {
		doc, absolute, err := c.roleKeys.flattenObjectPolicy(base[key])
		if err != nil {
			return nil, fmt.Errorf("factory %s: %w", ObjectACLPath(key), err)
		}
		p, err := c.factoryPolicy(key, doc, absolute)
		if err != nil {
			return nil, fmt.Errorf("factory %s: %w", ObjectACLPath(key), err)
		}
		c.factoryPolicies[key] = p
		c.factoryObjectRoles[key] = c.roleKeys.authoredObjectRoles(base[key], doc)
		for _, g := range p.Grants {
			c.factoryObjectRoles[key][g.RoleID] = true
		}
		if patch, ok := custom[key]; ok {
			p, err = c.mergeObjectACL(key, patch)
			if err != nil {
				return nil, err
			}
		} else if c.installationObjects[key] {
			c.missingObjectPolicies = append(c.missingObjectPolicies, key)
		}
		out[key] = p
	}
	return out, nil
}

func (c *Catalog) mergeObjectACL(key string, source document) (ObjectACL, error) {
	// Validate every named operation before applying removal markers, even
	// when there is currently no inherited value at that location.
	patch, absolute, err := c.roleKeys.flattenObjectPolicy(source)
	if err != nil {
		return ObjectACL{}, &SourceFileError{File: ObjectACLPath(key), Err: err}
	}
	c.customObjectRoles[key] = c.roleKeys.authoredObjectRoles(source, patch)
	if err := validateACLDelta(patch); err != nil {
		return ObjectACL{}, c.roleKeys.grantSourceError(ObjectACLPath(key), source, objectACLFile, err)
	}
	doc, err := encodeACL(c.factoryPolicies[key])
	if err != nil {
		return ObjectACL{}, err
	}
	if absolute {
		if c.installationObjects[key] {
			doc = document{}
		} else {
			removeRoleGrants(doc, c.customObjectRoles[key])
		}
	}
	mergeACLDocument(doc, patch)
	p, err := decodeACL(doc)
	if err != nil {
		return ObjectACL{}, fmt.Errorf("custom %s: %w", ObjectACLPath(key), err)
	}
	return p, nil
}

// WithObjectACLChange reuses immutable bindings for one materialized policy.
// The caller must pin the same factory and compare live and accepted files.
// Fall back to the full loader for role changes, removals or ambiguous inputs.
func (c *Catalog) WithObjectACLChange(key string, raw json.RawMessage, roles RoleKeys, accepted map[string][]byte) (*Catalog, bool) {
	file := ObjectACLPath(key)
	if raw == nil || accepted[file] == nil || c.customObjectRoles[key] == nil ||
		!maps.EqualFunc(accepted, c.sourceFiles, bytes.Equal) {
		return nil, false
	}
	idx, err := indexRoleKeys(roles)
	if err != nil || !maps.Equal(idx.byKey, c.roleKeys.byKey) {
		return nil, false
	}
	doc, err := parseFileDocument(file, raw)
	if err != nil {
		return nil, false
	}
	next := *c
	next.sourceFiles, next.initializedRoles, next.onlyRoleACL = nil, nil, false
	next.policies = maps.Clone(c.policies)
	next.customObjectRoles = maps.Clone(c.customObjectRoles)
	p, err := next.mergeObjectACL(key, doc)
	if err != nil || next.installObjectACL(key, p) != nil || next.updateACLDigest() != nil {
		return nil, false
	}
	return &next, true
}

func validateACLDelta(p document) error {
	for k, v := range p {
		switch k {
		case "ownerField", "groupField":
			if v != nil {
				if _, ok := v.(string); !ok {
					return AtSourcePath("/"+escapePointer(k), errors.New("expected field name"))
				}
			}
		case "grants":
			if v == nil {
				continue
			}
			grants, ok := v.(document)
			if !ok {
				return AtSourcePath("/grants", errors.New("expected grants keyed by role/action/scope"))
			}
			for key, body := range grants {
				path := "/grants/" + escapePointer(key)
				grant, err := parseGrantKey(key)
				if err != nil {
					return err
				}
				if body == nil {
					continue
				}
				changes, ok := body.(document)
				if !ok {
					return AtSourcePath(path, errors.New("expected grant object"))
				}
				if grant.Action == ProtectedFieldsAction && len(changes) != 0 {
					return AtSourcePath(path, errors.New("protected_fields requires an empty grant object"))
				}
				for setting, change := range changes {
					member := path + "/" + escapePointer(setting)
					switch setting {
					case "fields":
						if change != nil {
							items, ok := change.([]any)
							if !ok {
								return AtSourcePath(member, errors.New("expected field list"))
							}
							for i, val := range items {
								if _, ok := val.(string); !ok {
									return AtSourcePath(fmt.Sprintf("%s/%d", member, i), errors.New("expected field name"))
								}
							}
						}
					case "fieldAccess", "attributeAccess":
						if change != nil {
							entries, ok := change.(document)
							if !ok {
								return AtSourcePath(member, fmt.Errorf("expected %s map", setting))
							}
							for entry, value := range entries {
								if value != nil {
									if _, ok := parseAccessLevel(value); !ok {
										return AtSourcePath(member+"/"+escapePointer(entry), fmt.Errorf("invalid %s access level", setting))
									}
								}
							}
						}
					default:
						return AtSourcePath(member, errors.New("unknown grant property"))
					}
				}
			}
		default:
			return AtSourcePath("/"+escapePointer(k), errors.New("unknown ACL property"))
		}
	}
	return nil
}

func mergeACLDocument(base, delta document) {
	for k, v := range delta {
		if v == nil {
			delete(base, k)
			continue
		}
		if nested, ok := v.(document); ok {
			prior, ok := base[k].(document)
			if !ok {
				prior = document{}
				base[k] = prior
			}
			mergeACLDocument(prior, nested)
		} else {
			base[k] = v
		}
	}
}

func readDocument(root fs.FS, file string) (document, error) {
	raw, err := fs.ReadFile(root, file)
	if err != nil {
		return nil, err
	}
	doc, err := parseFileDocument(file, raw)
	if err != nil {
		return nil, &SourceFileError{file, err}
	}
	return doc, nil
}

func factoryDocument(factory fs.FS, file string) (document, error) {
	if factory == nil {
		return nil, errors.New("missing factory metadata")
	}
	doc, err := readDocument(factory, file)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return doc, err
}

// Override objects are partial maps. Arrays and scalars are replaced as a
// unit. ACLs additionally allow removals to suppress inherited grant values.
// The whole grants map stays present in a diff when every existing grant is
// removed, so a newly shipped grant can still be inherited independently.
func difference(base, next document, removals bool) document {
	d := document{}
	for k, v := range next {
		old, exists := base[k]
		if exists && reflect.DeepEqual(old, v) {
			continue
		}
		if n, ok := v.(document); ok {
			if b, ok := old.(document); ok {
				if delta := difference(b, n, removals); len(delta) > 0 {
					d[k] = delta
				}
				continue
			}
		}
		d[k] = v
	}
	if removals {
		for k := range base {
			if _, ok := next[k]; !ok {
				d[k] = nil
			}
		}
	}
	return d
}

// ACLOverride encodes the administrator's complete effective policy. Each
// role present in a format-2 file owns its entire grant set.
func (c *Catalog) ACLOverride(object string, p ObjectACL) (json.RawMessage, error) {
	return c.aclOverride(object, p, c.roleKeys)
}

// ACLOverrideWithRoleKeys also permits roles created since the active snapshot.
func (c *Catalog) ACLOverrideWithRoleKeys(object string, p ObjectACL, roles RoleKeys) (json.RawMessage, error) {
	idx, err := indexRoleKeys(roles)
	if err != nil {
		return nil, err
	}
	return c.aclOverride(object, p, idx)
}

func (c *Catalog) aclOverride(object string, p ObjectACL, roles roleKeyIndex, required ...string) (json.RawMessage, error) {
	inherited, ok := c.factoryPolicies[object]
	if !ok || p.Grants == nil || p.DefaultRoleID != "" && p.DefaultRoleID != GeneralRoleID {
		return nil, ErrInvalidChange
	}
	p, err := c.resolveGroupField(object, p, c.policies[object].GroupField)
	if err != nil {
		return nil, err
	}
	if err := c.validateObjectACL(object, p); err != nil {
		return nil, err
	}
	b, err := encodeACL(inherited)
	if err != nil {
		return nil, err
	}
	n, err := encodeACL(mergeDeletionGrants(p))
	if err != nil {
		return nil, err
	}
	// Keep object headers sparse. A role is the indivisible unit of format 2:
	// once present, its complete grant set is persisted, including an empty set.
	previous, _ := b["grants"].(document)
	desired, _ := n["grants"].(document)
	delete(b, "grants")
	delete(n, "grants")
	d := difference(b, n, true)
	if c.installationObjects[object] {
		d = n
		previous = nil
	}
	included := map[string]bool{}
	for _, id := range required {
		included[id] = true
	}
	for id := range c.customObjectRoles[object] {
		_, materialized := c.roleDefinitions[roles.byID[id]]
		if materialized || !c.factoryObjectRoles[object][id] {
			included[id] = true
		}
	}
	for key, body := range previous {
		if next, ok := desired[key]; !ok || !reflect.DeepEqual(body, next) {
			id, _, _ := strings.Cut(key, "/")
			included[id] = true
		}
	}
	for key, body := range desired {
		if prev, ok := previous[key]; !ok || !reflect.DeepEqual(body, prev) {
			id, _, _ := strings.Cut(key, "/")
			included[id] = true
		}
	}
	if len(d) == 0 && len(included) == 0 && !c.installationObjects[object] {
		return nil, nil
	}
	included[GeneralRoleID] = true
	grants := document{}
	for key, v := range desired {
		id, _, _ := strings.Cut(key, "/")
		if included[id] {
			grants[key] = v
		}
	}
	d["grants"] = grants
	d, err = roles.groupObjectACL(d)
	if err != nil {
		return nil, err
	}
	for id := range included {
		key := roles.byID[id]
		if key == "" {
			return nil, fmt.Errorf("cannot write ACL for unknown role %q", id)
		}
		childDocument(d, key)
	}
	d["FormatVersion"] = 2
	return json.Marshal(d)
}
