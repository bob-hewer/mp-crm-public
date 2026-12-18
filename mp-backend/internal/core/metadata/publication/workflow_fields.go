package publication

import (
	"context"
	"encoding/json"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Add just one server-constructed field to the existing instance source.
// PublishObjectDefinitions checks administrator status for the new service
// flag under the same lock as the schema change and the catalog receipt.
func (s *Service) CreateWorkflowField(ctx context.Context, actor access.Principal, input metadata.WorkflowFieldRequest) (string, error) {
	if s.db.PublishObjectDefinitions == nil {
		return "", records.ErrUnavailable
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	if err := s.recoverPending(ctx); err != nil {
		return "", err
	}
	c := s.Snapshot()
	if c == nil || input.Revision != c.Digest() {
		return "", metadata.ErrRevisionConflict
	}
	field, err := c.NewWorkflowField(input)
	if err != nil {
		return "", err
	}
	src, err := s.sources(ctx)
	if err != nil {
		return "", err
	}
	file := directories[ObjectDefinitions] + "/" + input.Object + ".json"
	doc := map[string]any{}
	if raw := src.observed[file]; raw != nil {
		doc, _, _, err = metadata.DecodeSourceFile(file, raw)
		if err != nil {
			return "", metadata.ErrRevisionConflict
		}
	}
	fields, _ := doc["fields"].(map[string]any)
	if fields == nil {
		fields = map[string]any{}
		doc["fields"] = fields
	}
	if _, exists := fields[input.Key]; exists {
		return "", metadata.ErrRevisionConflict
	}
	fields[input.Key] = field
	raw, err := json.Marshal(doc)
	if err != nil {
		return "", err
	}
	changes := Changes{Objects: map[string]json.RawMessage{input.Object: raw}}
	return s.save(ctx, src, input.Revision, changes, func(next *metadata.Catalog, base string) error {
		if !slices.Contains(next.ServiceFields(input.Object, input.PublishExternal), input.Key) {
			return metadata.ErrChangeForbidden
		}
		return s.db.PublishObjectDefinitions(ctx, next, base, actor)
	})
}
