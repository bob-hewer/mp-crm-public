package metadata

// ACLView pairs an editable policy with the publication it was read from.
type ACLView struct {
	ProtectedRoleIDs []string `json:"protectedRoleIds"`
	Revision         string   `json:"revision"`
	ObjectACL
}

// ObjectACL is the independent access policy for one CRM object.
// A grant's field set applies only to rows matched by that grant's scope.
type ObjectACL struct {
	// DefaultRoleID identifies the permanent General entry even when every
	// operation for it is disabled. Supplied on administrative reads.
	DefaultRoleID string `json:"defaultRoleId,omitempty"`
	// AvailableScopes describes the options supported by the current ownership fields.
	// The administrative read fills it; it never grants access.
	AvailableScopes []string    `json:"availableScopes,omitempty"`
	OwnerField      string      `json:"ownerField,omitempty"`
	GroupField      string      `json:"groupField,omitempty"`
	Grants          []RoleGrant `json:"grants"`
}

// AssigneeField returns the optional user relation that confers ownership
// alongside createdBy. Older policies may select createdBy itself.
func (p ObjectACL) AssigneeField() string {
	if p.OwnerField == "createdBy" {
		return ""
	}
	return p.OwnerField
}

type RoleGrant struct {
	RoleID string `json:"roleId"`
	Action string `json:"action"`
	Scope  string `json:"scope"`
	// An absent set grants all otherwise accessible fields. An explicitly
	// empty set grants the operation on the row without granting its fields.
	Fields          []string               `json:"fields,omitzero"`
	FieldAccess     map[string]AccessLevel `json:"fieldAccess,omitempty"`
	AttributeAccess map[string]AccessLevel `json:"attributeAccess,omitempty"`
}

// The archive and restore commands still have their own transport and
// lifecycle semantics. Both are authorized by the delete grant.
func grantAction(action string) string {
	if action == "archive" || action == "restore" {
		return "delete"
	}
	return action
}

func widerLevel(a, b string) string {
	if a == "all" || b == "all" {
		return "all"
	}
	if a == "group" || b == "group" {
		return "group"
	}
	if a == "own" || b == "own" {
		return "own"
	}
	return "none"
}

// After applying sparse overrides and validating their fields, materialize
// one deletion grant per role. Deleting never writes field values. A restore
// that also edits a value must pass the separate update check.
func mergeDeletionGrants(policy ObjectACL) ObjectACL {
	levels := map[string]string{}
	seen := map[string]bool{}
	merge := false
	for _, g := range policy.Grants {
		if grantAction(g.Action) == "delete" {
			// Leave malformed duplicate keys intact for the strict encoder.
			if seen[grantKey(g)] {
				return policy
			}
			seen[grantKey(g)] = true
			prev := levels[g.RoleID]
			merge = merge || prev != "" || g.Action != "delete"
			levels[g.RoleID] = widerLevel(prev, g.Scope)
		}
	}
	if !merge {
		return policy
	}
	grants := make([]RoleGrant, 0, len(policy.Grants))
	for _, g := range policy.Grants {
		if grantAction(g.Action) != "delete" {
			grants = append(grants, g)
		}
	}
	for role, level := range levels {
		grants = append(grants, RoleGrant{RoleID: role, Action: "delete", Scope: level})
	}
	policy.Grants = grants
	return CanonicalACL(policy)
}
