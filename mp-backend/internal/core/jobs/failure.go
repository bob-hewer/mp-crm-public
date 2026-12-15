package jobs

import (
	"errors"
	"fmt"

	"mpcrm/internal/core/records"
)

type Failure struct {
	Code string
	Row  *RowFailure
}

// RowFailure is retained in owner-only import status after source input has
// been discarded. Row counts from one across all pages.
type RowFailure struct {
	Row    int64                `json:"row"`
	Issues []records.FieldError `json:"issues,omitempty"`
}

type rowError struct {
	row   int64
	cause error
}

func (e *rowError) Error() string { return fmt.Sprintf("source row %d: %v", e.row, e.cause) }
func (e *rowError) Unwrap() error { return e.cause }

// AtRow attaches a source position while preserving the original cause.
func AtRow(row int64, cause error) error {
	return &rowError{row: row, cause: cause}
}

func failedRow(err error) *RowFailure {
	var source *rowError
	if !errors.As(err, &source) {
		return nil
	}
	const maxIssues = 16
	issues := records.ValidationIssues(source.cause)
	issues = issues[:min(len(issues), maxIssues)]
	for i := range issues {
		issues[i].ID = "" // IDs assigned in the rolled-back page are not durable.
		issues[i].Reason = ""
	}
	return &RowFailure{Row: source.row, Issues: issues}
}
