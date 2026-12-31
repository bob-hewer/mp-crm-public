package records

import (
	"context"
	"encoding/json"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

// The manifest is the dependency contract. The layout renderer owns Content.
type Layout struct {
	Version  int64           `json:"version"`
	Revision string          `json:"revision"`
	Fields   []string        `json:"fields"`
	Content  json.RawMessage `json:"content"`
}

func (l Layout) ValidContent() bool {
	return l.Version >= 0 && len(l.Content) > 0 && len(l.Content) <= 1<<20 && json.Valid(l.Content) && l.Fields != nil && len(l.Fields) <= 1000
}

func (l Layout) ValidFields(c *metadata.Catalog, p access.Principal, object string) bool {
	seen := map[string]bool{}
	for _, field := range l.Fields {
		if seen[field] || !ReadableField(c, p, object, field) {
			return false
		}
		seen[field] = true
	}
	return true
}

type EditorPage struct {
	Layout    *Layout      `json:"layout,omitempty"`
	Schema    RecordSchema `json:"schema"`
	ETag      string       `json:"-"`
	Unchanged bool         `json:"-"`
}
type LayoutRepository interface {
	EditorPage(context.Context, access.Principal, string, string, []string, string, ...string) (EditorPage, error)
	PutLayout(context.Context, access.Principal, string, string, Layout) (Layout, error)
	DeleteLayout(context.Context, access.Principal, string, string, int64) error
}
