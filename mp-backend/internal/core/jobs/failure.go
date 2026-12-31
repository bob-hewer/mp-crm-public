package jobs

import (
	"errors"
	"fmt"
	"strconv"

	"mpcrm/internal/core/messages"
	"mpcrm/internal/core/records"
)

type Failure struct {
	Code string
	Row  *RowFailure
}

// RowFailure is retained in owner-only import status after source input has
// been discarded. Row counts from one across all pages.
type RowFailure struct {
	// SourceRow includes the worksheet header. Only the diagnostic exposes
	// this position. Row remains the data ordinal for all import formats.
	SourceRow  int64                `json:"sourceRow,omitempty"`
	Additional int                  `json:"additional,omitempty"`
	Row        int64                `json:"row"`
	Issues     []records.FieldError `json:"issues,omitempty"`
}

type rowError struct {
	row   int64
	cause error
}

// RowMessage accepts only a caller-projected reason. A raw rowError is for
// internal diagnostics and must never be serialized into the owner response.
func RowMessage(row int64, reason string, ctx messages.Context) string {
	if ctx.Factory == nil {
		pattern := "source row {row}: {message}"
		if messages.Language(ctx.Locale) == "ru" {
			pattern = "Строка {row}. {message}"
		}
		ctx.Factory = map[string]string{"sourceRow": pattern}
	}
	return messages.RenderMessage(messages.MessageRef{Key: "sourceRow", Params: map[string]any{"row": strconv.FormatInt(row, 10), "message": reason}}, ctx)
}

func (e *rowError) Error() string { return RowMessage(e.row, fmt.Sprint(e.cause), messages.Context{}) }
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
	total := len(issues)
	issues = issues[:min(len(issues), maxIssues)]
	for i := range issues {
		issues[i].ID = "" // IDs assigned in the rolled-back page are not durable.
		issues[i].Reason = ""
		issues[i].CausedBy = nil
	}
	return &RowFailure{Row: source.row, Issues: issues, Additional: total - len(issues)}
}
