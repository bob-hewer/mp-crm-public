package metadata

import "encoding/json"

// Receipts fence schema and authorization together. Keep the byte encoding of
// existing all/none exceptions stable across the upgrade; two new predicate
// names extend it without colliding with the old boolean values.
type receiptLevel AccessLevel

func (level receiptLevel) MarshalJSON() ([]byte, error) {
	switch AccessLevel(level) {
	case AccessAll:
		return []byte("true"), nil
	case AccessNone:
		return []byte("false"), nil
	default:
		return json.Marshal(string(level))
	}
}

func receiptLevels(source map[string]AccessLevel) map[string]receiptLevel {
	if len(source) == 0 {
		return nil
	}
	dst := make(map[string]receiptLevel, len(source))
	for key, level := range source {
		dst[key] = receiptLevel(level)
	}
	return dst
}

func (c *Catalog) aclReceiptBytes() ([]byte, error) {
	type grant struct {
		RoleGrant
		FieldAccess     map[string]receiptLevel `json:"fieldAccess,omitempty"`
		AttributeAccess map[string]receiptLevel `json:"attributeAccess,omitempty"`
	}
	type policy struct {
		ObjectACL
		Grants []grant `json:"grants"`
	}
	var rowOwnership, actionPolicy string
	objects := make(map[string]policy, len(c.policies))
	for key, p := range c.policies {
		p = c.activeOwnership(key, p)
		grants := make([]grant, len(p.Grants))
		for i, g := range p.Grants {
			grants[i] = grant{g, receiptLevels(g.FieldAccess), receiptLevels(g.AttributeAccess)}
			if g.Action != "read" {
				// The same ACL now requires row and value reads for writes and
				// authorizes both directions of a trash move via delete.
				actionPolicy = "read-required/field-read-required/unified-delete"
			}
			// Old binaries used only the selected owner for own, and only
			// common groups for group. Fence replay when either differs.
			scopes := g.requiredScopes()
			if scopes&ScopeGroup != 0 || scopes&ScopeOwn != 0 && p.OwnerField != "createdBy" {
				rowOwnership = "creator-or-assignee/group-includes-own"
			}
		}
		objects[key] = policy{p, grants}
	}
	// Changing just a field flag must invalidate previously authorized replies.
	// Leave the encoding of catalogs without protected fields unchanged.
	var protected map[string]map[string]bool
	for object, index := range c.recordFields {
		if len(index.protected) == 0 {
			continue
		}
		if protected == nil {
			protected = map[string]map[string]bool{}
		}
		protected[object] = index.protected
	}
	return json.Marshal(struct {
		Objects      map[string]policy          `json:"objects"`
		Resources    resourcePolicies           `json:"resources"`
		RowOwnership string                     `json:"rowOwnership,omitempty"`
		ActionPolicy string                     `json:"actionPolicy,omitempty"`
		Protected    map[string]map[string]bool `json:"protected,omitempty"`
	}{objects, c.resourcePolicies, rowOwnership, actionPolicy, protected})
}
