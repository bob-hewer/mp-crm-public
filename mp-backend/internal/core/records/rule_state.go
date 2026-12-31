package records

// RuleState contains only evaluated overrides. It cannot grant permissions.
// A non-nil empty option list means a matching rule excludes every option.
type RuleState struct {
	AllowCreateRelation *bool     `json:"allowCreateRelation,omitempty"`
	Visible             *bool     `json:"visible,omitempty"`
	Required            *bool     `json:"required,omitempty"`
	Editable            *bool     `json:"editable,omitempty"`
	OptionKeys          *[]string `json:"optionKeys,omitempty"`
	// Task.status can request a result before the next completion attempt.
	RequiresOutcome bool `json:"requiresOutcome,omitempty"`
}
