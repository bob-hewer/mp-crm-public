package records

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
)

// IssueCause refers to a submitted change, never to a private rule input.
type IssueCause struct {
	Object string `json:"object,omitempty"`
	ID     string `json:"id,omitempty"`
	Field  string `json:"field,omitempty"`
	Action string `json:"action,omitempty"`
}

// FieldError is safe for an authorized record. Params hold published limits,
// authorized counts or opaque revisions, never submitted values, SQL
// diagnostics, record identities or authored rules.
type FieldError struct {
	CausedBy  []IssueCause   `json:"causedBy,omitempty"`
	Object    string         `json:"object,omitempty"`
	ID        string         `json:"id,omitempty"`
	Field     string         `json:"field,omitempty"`
	Attribute string         `json:"attribute,omitempty"`
	Path      string         `json:"path,omitempty"`
	Code      string         `json:"code"`
	Severity  string         `json:"severity"`
	Params    map[string]any `json:"params,omitempty"`
	Reason    string         `json:"-"`
	// Stable internal code when the public code must be less specific.
	// Never use it in Error, a response, or a persisted issue.
	DiagnosticCode string `json:"-"`
}

// RuleAccessError identifies an unavailable validation input for the server.
// A permission denial must not disclose even the rule's field to the caller.
type RuleAccessError struct {
	Object string `json:"-"`
	Field  string `json:"-"`
}

func (*RuleAccessError) Error() string { return ErrForbidden.Error() }
func (*RuleAccessError) Unwrap() error { return ErrForbidden }

// Issues are errors by default. A projection must explicitly mark a
// warning, including when its reason is the same as a rejected edit.
func (e FieldError) MarshalJSON() ([]byte, error) {
	type wire FieldError
	if e.Severity == "" {
		e.Severity = "error"
	}
	return json.Marshal(wire(e))
}

func (e *FieldError) Error() string {
	why := e.Reason
	if why == "" {
		why = e.Code
	}
	if e.Object != "" {
		return fmt.Sprintf("%s %s: %s: %s", e.Object, e.ID, e.Field, why)
	}
	return e.Field + ": " + why
}
func (e *FieldError) Unwrap() error { return ErrInvalid }

func issue(field, code string) *FieldError { return &FieldError{Field: field, Code: code} }

// ValidationIssues exposes details only if every cause is an addressed domain
// validation error. A mixed join with any access or storage failure is opaque.
func ValidationIssues(err error) []FieldError {
	var out []FieldError
	var visit func(error) bool
	visit = func(err error) bool {
		switch e := err.(type) {
		case *FieldError:
			i := *e
			i.Params = maps.Clone(e.Params)
			i.CausedBy = slices.Clone(e.CausedBy)
			if i.Code == "" {
				i.Code = "invalid_value"
			}
			out = append(out, i)
			return true
		case interface{ Unwrap() []error }:
			for _, cause := range e.Unwrap() {
				if !visit(cause) {
					return false
				}
			}
			return true
		case interface{ Unwrap() error }:
			return visit(e.Unwrap())
		default:
			return false
		}
	}
	if !visit(err) {
		return nil
	}
	return out
}

// WithRecord fills missing identity without mutating an error retained by another caller.
func WithRecord(err error, ref Ref) error {
	issues := ValidationIssues(err)
	if len(issues) == 0 {
		return err
	}
	problems := make([]error, 0, len(issues))
	for i := range issues {
		e := &issues[i]
		if e.Object == "" {
			e.Object = ref.Object
		}
		if e.ID == "" {
			e.ID = ref.ID
		}
		problems = append(problems, e)
	}
	return errors.Join(problems...)
}
