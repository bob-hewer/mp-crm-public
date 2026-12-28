// Package diagnostics describes a single failure projected for the current reader.
package diagnostics

import (
	"strconv"

	"github.com/gofrs/uuid/v5"
	"mpcrm/internal/core/messages"
)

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

// Failure describes a retained failure using only a public code and target.
func Failure(eventID, action, code, scope, id string) *Event {
	return &Event{EventID: eventID, Action: action, Code: code, Reasons: []Reason{{Code: code, Severity: "error", Target: messages.TargetRef{Scope: scope, ID: id, Path: []string{}}, Message: messages.MessageRef{Key: code}}}}
}

// Attempt derives an immutable event ID from persisted history keys, including
// older rows that predate structured diagnostics.
func Attempt(scope, id string, sequence int64, code string) *Event {
	eventID := uuid.NewV5(uuid.NamespaceOID, scope+"/"+id+"/"+strconv.FormatInt(sequence, 10))
	return Failure(eventID.String(), scope, code, scope, id)
}
