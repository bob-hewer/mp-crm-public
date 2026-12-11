package metadata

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

type RoleGrant struct {
	RoleID string `json:"roleId"`
	Action string `json:"action"`
	Scope  string `json:"scope"`
	// An absent set grants all otherwise accessible fields. An explicitly
	// empty set grants the operation on the row without granting its fields.
	Fields          []string        `json:"fields,omitzero"`
	FieldAccess     map[string]bool `json:"fieldAccess,omitempty"`
	AttributeAccess map[string]bool `json:"attributeAccess,omitempty"`
}
