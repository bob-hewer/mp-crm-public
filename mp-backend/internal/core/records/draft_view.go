package records

// DraftView is the owner's editable input. Revision is an optimistic fence for
// the draft, independent of persisted record versions on existing related nodes.
type DraftView struct {
	DraftProjection
	ID        string                 `json:"id"`
	Revision  int64                  `json:"revision"`
	Values    map[string]any         `json:"values"`
	Related   []Node                 `json:"related,omitempty"`
	Conflicts []DraftVersionConflict `json:"conflicts,omitempty"`
}

// DraftProjection is computed for one response under the reader's current
// permissions. Only the original edits belong in the draft cache.
type DraftProjection struct {
	RelatedValues     map[string]any       `json:"relatedValues,omitempty"`
	RelatedRuleStates []NodeRuleStates     `json:"relatedRuleStates,omitempty"`
	RuleStates        map[string]RuleState `json:"ruleStates,omitempty"`
	Preview           []DraftResult        `json:"preview,omitempty"`
	Issues            []FieldError         `json:"issues,omitempty"`
}

type NodeRuleStates struct {
	Object     string               `json:"object"`
	ID         string               `json:"id"`
	RuleStates map[string]RuleState `json:"ruleStates"`
}

type DraftResult struct {
	Object string         `json:"object"`
	ID     string         `json:"id"`
	Values map[string]any `json:"values"`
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

// TaskDraftSave carries decisions made when saving a task. Both belong
// to the committed revision's replay identity.
type TaskDraftSave struct {
	Context        Ref
	BookingBacklog bool
}
