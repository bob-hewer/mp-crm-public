package metadata

import (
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
	"mpcrm/internal/jsonutil"
)

// Keys stay stable when a second role or a new operation is introduced.
// Actions and scopes belong to the key; duplicating them in the body could
// give one override two incompatible identities.
type fileGrant struct {
	Fields          []string        `json:"fields,omitzero"`
	FieldAccess     map[string]bool `json:"fieldAccess,omitempty"`
	AttributeAccess map[string]bool `json:"attributeAccess,omitempty"`
}
type aclDocument struct {
	OwnerField string               `json:"ownerField,omitempty"`
	GroupField string               `json:"groupField,omitempty"`
	Grants     map[string]fileGrant `json:"grants,omitempty"`
}

func grantKey(g RoleGrant) string { return g.RoleID + "/" + g.Action + "/" + g.Scope }
func parseGrantKey(key string) (RoleGrant, error) {
	parts := strings.Split(key, "/")
	if len(parts) != 3 || !identity.Valid(parts[0]) || !slices.Contains([]string{"create", "read", "update", "delete", "archive", "restore", "relate", "assign", "read_feed", "comment", "attach"}, parts[1]) || !slices.Contains([]string{"all", "own", "group"}, parts[2]) {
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
	p.AvailableScopes = c.AvailableScopes(object, p)
	p.DefaultRoleID = GeneralRoleID
	return p, true
}

func (c *Catalog) AvailableScopes(object string, p ObjectACL) []string {
	scopes := []string{"all"}
	if c.ValidScopeField(object, p.OwnerField, "User") {
		scopes = append(scopes, "own")
	}
	if c.ValidScopeField(object, p.GroupField, "Group") {
		scopes = append(scopes, "group")
	}
	return scopes
}
func (c *Catalog) ValidScopeField(object, field, target string) bool {
	b, ok := c.RelationBinding(object, field)
	if !ok || b.Reversed || b.TargetObject != target || field == "updatedBy" || !c.FieldUse(object, field).Visible {
		return false
	}
	f := c.definitions.Objects[object].Fields[field]
	if f.Type != "relation" && f.Type != "relation_many" && f.Type != "createdBy" || f.IsCredential() {
		return false
	}
	for _, flag := range []string{"hidden", "archived", "deleted"} {
		if string(f.Settings[flag]) == "true" {
			return false
		}
	}
	switch b.OwnerCardinality {
	case "one":
		return c.AttributeUse(object, field+"Id").Visible
	case "many":
		return target == "Group" && c.AttributeUse(object, field+"Ids").Visible
	}
	return false
}

func (c *Catalog) validateObjectACL(object string, p ObjectACL) error {
	o, ok := c.definitions.Objects[object]
	if !ok {
		return fmt.Errorf("unknown ACL object %q", object)
	}
	if p.OwnerField != "" && !c.ValidScopeField(object, p.OwnerField, "User") {
		return errors.New("invalid ownerField")
	}
	if p.GroupField != "" && !c.ValidScopeField(object, p.GroupField, "Group") {
		return errors.New("invalid groupField")
	}
	attrs := map[string]bool{}
	for _, a := range c.attributes[object] {
		attrs[a.Key] = true
	}
	for _, g := range p.Grants {
		if g.Scope == "own" && p.OwnerField == "" || g.Scope == "group" && p.GroupField == "" {
			return fmt.Errorf("missing ownership field for %s", g.Scope)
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
		}
		for _, a := range slices.Sorted(maps.Keys(g.AttributeAccess)) {
			if !attrs[a] {
				return fmt.Errorf("unknown grant attribute %q", a)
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
		p := policies[object]
		if err := c.validateObjectACL(object, p); err != nil {
			return fmt.Errorf("acl/%s.json: %w", object, err)
		}
		if p.OwnerField != "" || p.GroupField != "" || len(p.Grants) > 0 {
			c.policies[object] = p
		}
	}
	raw, err := json.Marshal(c.policies)
	if err != nil {
		return err
	}
	d := sha256.Sum256(raw)
	c.definitions.ACLDigest = hex.EncodeToString(d[:])
	return c.updateDigest()
}

func (c *Catalog) combineACL(defaults document, base, custom map[string]document) (map[string]ObjectACL, error) {
	out := map[string]ObjectACL{}
	names := maps.Clone(base)
	maps.Copy(names, custom)
	c.factoryPolicies = map[string]ObjectACL{}
	for object := range c.definitions.Objects {
		if _, ok := names[object]; !ok {
			names[object] = nil
		}
	}
	for _, key := range slices.Sorted(maps.Keys(names)) {
		doc := base[key]
		if doc == nil {
			doc = document{}
		}
		p, err := c.factoryPolicy(key, defaults, doc)
		if err != nil {
			return nil, fmt.Errorf("factory acl/%s.json: %w", key, err)
		}
		c.factoryPolicies[key] = p
		if patch, ok := custom[key]; ok {
			// Validate every named operation before applying removal markers, even
			// when there is currently no inherited value at that location.
			if err := validateACLDelta(patch); err != nil {
				return nil, fmt.Errorf("custom acl/%s.json: %w", key, err)
			}
			doc, err = encodeACL(p)
			if err != nil {
				return nil, err
			}
			mergeACLDocument(doc, patch)
			p, err = decodeACL(doc)
			if err != nil {
				return nil, fmt.Errorf("custom acl/%s.json: %w", key, err)
			}
		}
		out[key] = p
	}
	return out, nil
}

func validateACLDelta(p document) error {
	for k, v := range p {
		switch k {
		case "ownerField", "groupField":
			if v != nil {
				if _, ok := v.(string); !ok {
					return fmt.Errorf("expected a field name for %s", k)
				}
			}
		case "grants":
			if v == nil {
				continue
			}
			grants, ok := v.(document)
			if !ok {
				return errors.New("expected grants keyed by role/action/scope")
			}
			for key, body := range grants {
				if _, err := parseGrantKey(key); err != nil {
					return err
				}
				if body == nil {
					continue
				}
				changes, ok := body.(document)
				if !ok {
					return fmt.Errorf("expected a grant object for %q", key)
				}
				for setting, change := range changes {
					switch setting {
					case "fields":
						if change != nil {
							if _, ok := change.([]any); !ok {
								return errors.New("expected field list")
							}
						}
					case "fieldAccess", "attributeAccess":
						if change != nil {
							entries, ok := change.(document)
							if !ok {
								return fmt.Errorf("expected %s map", setting)
							}
							for _, value := range entries {
								if value != nil {
									if _, ok := value.(bool); !ok {
										return fmt.Errorf("expected %s boolean", setting)
									}
								}
							}
						}
					default:
						return fmt.Errorf("unknown grant property %q", setting)
					}
				}
			}
		default:
			return fmt.Errorf("unknown ACL property %q", k)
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
	doc, err := jsonutil.ParseObject(raw)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", file, err)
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

// ACLOverride accepts the administrator's complete effective policy. The
// on-disk grant key keeps unrelated factory operations independently inheritable.
func (c *Catalog) ACLOverride(object string, p ObjectACL) (json.RawMessage, error) {
	inherited, ok := c.factoryPolicies[object]
	if !ok || p.Grants == nil || p.DefaultRoleID != "" && p.DefaultRoleID != GeneralRoleID {
		return nil, ErrInvalidChange
	}
	b, err := encodeACL(inherited)
	if err != nil {
		return nil, err
	}
	n, err := encodeACL(p)
	if err != nil {
		return nil, err
	}
	// Revoking every current grant records removed keys individually.
	if _, ok := n["grants"]; !ok {
		n["grants"] = document{}
	}
	if _, ok := b["grants"]; !ok {
		b["grants"] = document{}
	}
	for key, prev := range b["grants"].(document) {
		if next, ok := n["grants"].(document)[key]; ok {
			// Remove only the inherited exceptions that exist today. A new
			// factory attribute gets its new factory rule on the next release.
			for _, k := range []string{"fieldAccess", "attributeAccess"} {
				if _, had := prev.(document)[k]; had {
					if _, has := next.(document)[k]; !has {
						next.(document)[k] = document{}
					}
				}
			}
		}
	}
	d := difference(b, n, true)
	if len(d) == 0 {
		return nil, nil
	}
	return json.Marshal(d)
}
