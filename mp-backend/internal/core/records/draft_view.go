package records

// DraftView is the owner's editable input. Revision is an optimistic fence for
// the draft, independent of persisted record versions on existing related nodes.
type DraftView struct {
	RuleStates map[string]RuleState   `json:"ruleStates,omitempty"`
	ID         string                 `json:"id"`
	Revision   int64                  `json:"revision"`
	Values     map[string]any         `json:"values"`
	Related    []Node                 `json:"related,omitempty"`
	Issues     []FieldError           `json:"issues,omitempty"`
	Conflicts  []DraftVersionConflict `json:"conflicts,omitempty"`
}

type DraftVersionConflict struct {
	Object          string `json:"object"`
	ID              string `json:"id"`
	ExpectedVersion int64  `json:"expectedVersion"`
	CurrentVersion  int64  `json:"currentVersion"`
}

// DraftPatch edits the root and selected members of a pending graph. Removing
// a member from the draft never deletes an existing database record.
type DraftPatch struct {
	Values        map[string]any
	Related       []Node
	RemoveRelated []string
}
