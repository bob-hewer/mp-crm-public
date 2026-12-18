package publication

import (
	"context"
	"encoding/json"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// The revision comes from CheckOptionField for this caller and card. A
// matching name needs no write. Recheck authority in the SQL transaction for
// every append, and never accept a browser-supplied catalog or option key.
func (s *Service) CreateOption(ctx context.Context, actor access.Principal, expected string, input records.OptionRequest) (records.CreatedOption, error) {
	if s.db.PublishFieldOption == nil {
		return records.CreatedOption{}, records.ErrUnavailable
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return records.CreatedOption{}, err
	}
	c := s.Snapshot()
	if c == nil || expected != c.Digest() {
		return records.CreatedOption{}, metadata.ErrRevisionConflict
	}
	result, err := records.PrepareOption(c, input)
	if err != nil || result.Revision != "" {
		return result, err
	}
	doc, err := c.CatalogOptionsEdit(result.CatalogID, result.Options)
	if err != nil {
		return records.CreatedOption{}, err
	}
	src, err := s.sources(ctx)
	if err != nil {
		return records.CreatedOption{}, err
	}
	changes := Changes{Catalogs: map[string]json.RawMessage{result.CatalogID: doc}}
	result.Revision, err = s.save(ctx, src, expected, changes, func(next *metadata.Catalog, base string) error {
		return s.db.PublishFieldOption(ctx, next, base, actor, input)
	})
	if err != nil {
		return records.CreatedOption{}, err
	}
	return result, nil
}

// Prepare the same protected candidate for a field editor's preview and
// publication. A batch can edit only existing lists actually referenced by
// its submitted fields after protection and normalization.
func (s *Service) objectCatalogCandidate(ctx context.Context, expected string, objects, options map[string]json.RawMessage) (sources, Changes, *metadata.Catalog, error) {
	if err := s.recoverPending(ctx); err != nil {
		return sources{}, Changes{}, nil, err
	}
	c := s.Snapshot()
	if c == nil || c.Digest() != expected {
		return sources{}, Changes{}, nil, metadata.ErrRevisionConflict
	}
	if len(objects) == 0 || len(options) == 0 {
		return sources{}, Changes{}, nil, metadata.ErrInvalidChange
	}
	lists := map[string]json.RawMessage{}
	for id, values := range options {
		raw, err := c.CatalogOptionsEdit(id, values)
		if err != nil {
			return sources{}, Changes{}, nil, err
		}
		lists[id] = raw
	}
	src, changes, err := s.prepareObjectChanges(ctx, expected, objects, lists, true)
	if err != nil {
		return sources{}, Changes{}, nil, err
	}
	candidate, err := src.changedCatalog(c, changes)
	if err != nil {
		return sources{}, Changes{}, nil, err
	}
	for key, raw := range changes.Objects {
		if len(raw) == 0 {
			continue
		}
		var doc metadata.Object
		if err = json.Unmarshal(raw, &doc); err != nil {
			return sources{}, Changes{}, nil, metadata.ErrInvalidChange
		}
		for field := range doc.Fields {
			if candidate.FieldSetting(key, field, "/settings/optionSource").Visible {
				delete(lists, candidate.OptionSource(key, field))
			}
		}
	}
	if len(lists) != 0 {
		return sources{}, Changes{}, nil, metadata.ErrChangeForbidden
	}
	return src, changes, candidate, nil
}

func (s *Service) PreviewObjectCatalogs(ctx context.Context, expected string, objects, options map[string]json.RawMessage) (*metadata.Catalog, error) {
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	_, _, next, err := s.objectCatalogCandidate(ctx, expected, objects, options)
	if err == nil && next.Digest() == expected {
		return nil, metadata.ErrInvalidChange
	}
	return next, err
}

func (s *Service) SubmitObjectCatalogsAs(ctx context.Context, actor access.Principal, expected string, objects, options map[string]json.RawMessage, retypes ...metadata.RetypeConfirmation) (string, error) {
	if s.db.PublishObjectDefinitions == nil {
		return "", records.ErrUnavailable
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	src, changes, _, err := s.objectCatalogCandidate(ctx, expected, objects, options)
	if err != nil {
		return "", err
	}
	return s.save(ctx, src, expected, changes, func(next *metadata.Catalog, base string) error {
		return s.db.PublishObjectDefinitions(ctx, next, base, actor, retypes...)
	})
}
