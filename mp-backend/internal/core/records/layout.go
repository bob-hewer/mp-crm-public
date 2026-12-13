package records

import (
	"context"
	"encoding/json"

	"mpcrm/internal/core/access"
)

// The manifest is the dependency contract. The layout renderer owns Content.
type Layout struct {
	Version  int64           `json:"version"`
	Revision string          `json:"revision"`
	Fields   []string        `json:"fields"`
	Content  json.RawMessage `json:"content"`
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
