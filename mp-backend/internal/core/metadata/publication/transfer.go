package publication

import (
	"context"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

// PreviewImport resolves incoming catalog references against the same
// candidate and accepted source revision that SubmitImport will use.
func (s *Service) PreviewImport(ctx context.Context, expected string, in transfer.ImportDefinitions) (*metadata.Catalog, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	src, changes, err := s.prepareDefinitions(ctx, expected, in.Objects, in.Catalogs)
	if err != nil {
		return nil, err
	}
	return src.changedCatalog(s.Snapshot(), changes)
}

// SubmitImport uses the standard source journal. The same SQL transaction
// accepts the candidate catalog and imports the selected record pages.
func (s *Service) SubmitImport(ctx context.Context, p access.Principal, expected string, in transfer.ImportDefinitions, pages [][]records.Node, check *records.ImportCheck) (string, error) {
	if s.db.PublishImport == nil {
		return "", records.ErrUnavailable
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	src, changes, err := s.prepareDefinitions(ctx, expected, in.Objects, in.Catalogs)
	if err != nil {
		return "", err
	}
	// Recovery can confirm the catalog digest, but another publisher may
	// have accepted identical definitions without this particular payload.
	var importErr error
	revision, err := s.save(ctx, src, expected, changes, func(next *metadata.Catalog, base string) error {
		if next.Digest() == base {
			return metadata.ErrRevisionConflict
		}
		importErr = s.db.PublishImport(ctx, next, base, p, pages, check, transfer.Totals{Objects: len(in.Objects), Catalogs: len(in.Catalogs)})
		return importErr
	})
	if err == nil && importErr != nil {
		return "", importErr
	}
	return revision, err
}
