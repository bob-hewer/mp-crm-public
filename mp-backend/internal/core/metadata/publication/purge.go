package publication

import (
	"context"
	"encoding/json"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Purge is available only through the private operator command. The source
// delta is derived from the accepted archive, never from replacement JSON
// supplied with the destructive request.
func (s *Service) Purge(ctx context.Context, expected string, target metadata.PurgeTarget, confirmed bool) (string, error) {
	if !confirmed || !target.Valid() {
		return "", metadata.ErrInvalidChange
	}
	if s.db.Purge == nil {
		return "", records.ErrUnavailable
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return "", err
	}
	active := s.Snapshot()
	if active == nil {
		return "", records.ErrUnavailable
	}
	if expected == "" || active.Digest() != expected {
		return "", metadata.ErrRevisionConflict
	}
	if !active.CanPurge(target) {
		return "", metadata.ErrChangeForbidden
	}
	src, err := s.sources(ctx)
	if err != nil {
		return "", err
	}
	file := directories[ObjectDefinitions] + "/" + target.Object + ".json"
	doc, _, _, err := metadata.DecodeSourceFile(file, src.observed[file])
	if err != nil {
		return "", metadata.ErrRevisionConflict
	}
	changes := Changes{Objects: map[string]json.RawMessage{target.Object: nil}}
	if target.Field == "" {
		changes.ACL = map[string]json.RawMessage{target.Object: nil}
	} else {
		fields, ok := doc["fields"].(map[string]any)
		if !ok || fields[target.Field] == nil {
			return "", metadata.ErrInvalidChange
		}
		delete(fields, target.Field)
		if len(fields) == 0 {
			delete(doc, "fields")
		}
		raw, err := json.Marshal(doc)
		if err != nil {
			return "", err
		}
		changes.Objects[target.Object] = raw
	}
	return s.save(ctx, src, expected, changes, func(candidate *metadata.Catalog, base string) error {
		if candidate.Digest() == base {
			return metadata.ErrInvalidChange
		}
		return s.db.Purge(ctx, candidate, base, target)
	})
}
