// Package diagnostics describes a single failure projected for the current reader.
package diagnostics

import "mpcrm/internal/core/messages"

type Event struct {
	EventID    string   `json:"eventId"`
	Action     string   `json:"action,omitempty"`
	Code       string   `json:"code"`
	Reasons    []Reason `json:"reasons"`
	Truncated  bool     `json:"truncated,omitempty"`
	Additional int      `json:"additional,omitempty"`
}

type Cause struct {
	Target messages.TargetRef `json:"target"`
	Action string             `json:"action,omitempty"`
}

type Reason struct {
	Target    messages.TargetRef  `json:"target"`
	Attribute string              `json:"attribute,omitempty"`
	Row       int                 `json:"row,omitempty"`
	Code      string              `json:"code"`
	Severity  string              `json:"severity,omitempty"`
	Message   messages.MessageRef `json:"message"`
	CausedBy  []Cause             `json:"causedBy,omitempty"`
}
