package workflows

import (
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
)

// ActionSettings is the complete writable action surface. Graphs, automatic
// triggers and publication state never cross this boundary.
type ActionSettings struct {
	Label      string     `json:"label"`
	Object     string     `json:"object"`
	Scope      string     `json:"scope"`
	Placements []string   `json:"placements"`
	Button     Button     `json:"button,omitzero"`
	Parameters Parameters `json:"parameters,omitempty"`
}

type ActionEdit struct {
	Revision int64 `json:"revision"`
	// Fixed targets are retained only for older commands. A standalone
	// action's key is referenced from its subscribers instead.
	Process    string         `json:"process,omitempty"`
	OutgoingID string         `json:"outgoingId,omitempty"`
	Settings   ActionSettings `json:"settings"`
}

type ManagedAction struct {
	OutgoingLabel string `json:"outgoingLabel,omitempty"`
	Key           string `json:"key"`
	Published     int64  `json:"published"`
	ActionEdit
}

func (a ActionSettings) Validate(c *metadata.Catalog) error {
	if strings.TrimSpace(a.Label) == "" || len(a.Label) > 256 {
		return &Issue{Input: "label"}
	}
	if !slices.Contains([]string{"object", "record", "selection", "global"}, a.Scope) {
		return &Issue{Input: "scope"}
	}
	if (a.Scope == "global") != (a.Object == "") {
		return &Issue{Input: "object"}
	}
	if len(a.Placements) == 0 {
		return &Issue{Input: "placements"}
	}
	if !a.Parameters.validTargets(c) {
		return &Issue{Input: "parameters"}
	}
	return (Definition{Button: a.Button, Placements: a.Placements, Parameters: a.Parameters, Nodes: map[string]Node{}}).ValidateDraft()
}

// Global actions supply no object or row context. The target graph still
// owns its object and the permissions needed to execute its steps.
func (a ActionSettings) CheckObject(target string) error {
	if a.Scope == "global" {
		target = ""
	}
	if a.Object != target {
		return &Issue{Input: "object"}
	}
	return nil
}

// An action can require extra inputs, omit optional ones, and use different
// captions. It cannot change the type or relax constraints used by a graph.
func (a ActionSettings) CheckTarget(d Definition) error {
	if err := a.CheckObject(d.Object); err != nil {
		return err
	}
	if d.Scope != "object" && a.Scope != d.Scope {
		return &Issue{Input: "scope"}
	}
	// A named launch has the same source constraints as an embedded placement.
	// A published trigger does not supply a journal entry for a manual run.
	d.Scope, d.Placements = a.Scope, a.Placements
	for _, step := range d.ExecutionNodes() {
		if step.NeedsHTTPRecord() {
			if issue := step.HTTP.recordSourceIssue(d); issue != "" {
				return &Issue{Input: issue}
			}
		}
	}
	// Buttons always use the published input form. Only an integration
	// supplies an independent contract to check against the process.
	if !slices.Contains(a.Placements, "api") {
		return nil
	}
	return a.CheckInputs(d.Parameters)
}

// Standalone actions own one input contract for every subscriber, including
// subscribers reached from a button with no API placement.
func (a ActionSettings) CheckInputs(parameters Parameters) error {
	for key, target := range parameters {
		input, ok := a.Parameters[key]
		if !ok && !target.Required {
			continue
		}
		target.Label = input.Label
		target.Required = target.Required || input.Required
		if !ok || !input.Equal(target) {
			return &Issue{Input: "parameters"}
		}
	}
	return nil
}
