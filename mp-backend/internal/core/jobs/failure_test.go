package jobs

import (
	"errors"
	"mpcrm/internal/core/records"
	"testing"
)

func TestRowFailureReportsOmittedIssues(t *testing.T) {
	var causes []error
	for range 19 {
		causes = append(causes, &records.FieldError{Object: "Sample", Field: "code", Code: "required", ID: "temporary"})
	}
	row := failedRow(AtRow(4, errors.Join(causes...)))
	if len(row.Issues) != 16 || row.Additional != 3 || row.Issues[0].ID != "" {
		t.Fatalf("%+v", row)
	}
}
