package publication

import (
	"context"
	"encoding/json"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// SubmitImport uses the standard source journal. The same SQL transaction
// accepts the candidate catalog and imports the selected record pages.
func (s *Service) SubmitImport(ctx context.Context, p access.Principal, expected string, objects map[string]json.RawMessage, pages [][]records.Node, check *records.ImportCheck) (string, error) {
	if s.db.PublishImport == nil {
		return "", records.ErrUnavailable
	}
	// Recovery can confirm the catalog digest, but another publisher may
	// have accepted identical definitions without this particular payload.
	var importErr error
	revision, err := s.submitObjects(ctx, expected, objects, func(next *metadata.Catalog, base string) error {
		if next.Digest() == base {
			return metadata.ErrRevisionConflict
		}
		importErr = s.db.PublishImport(ctx, next, base, p, pages, check)
		return importErr
	})
	if err == nil && importErr != nil {
		return "", importErr
	}
	return revision, err
}
