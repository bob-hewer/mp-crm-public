package records

import (
	"context"
	"math"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

const MaxAttachmentDepth = 4

// AttachmentTreeHop identifies one relation member relative to the preceding
// record. The repository checks the entire path again on each request.
type AttachmentTreeHop struct {
	Field  string `json:"field"`
	Object string `json:"object"`
	ID     string `json:"id"`
}

type AttachmentTreeQuery struct {
	Path   []AttachmentTreeHop `json:"path,omitempty"`
	Field  string              `json:"field,omitempty"`
	Limit  int                 `json:"limit,omitempty"`
	Offset int                 `json:"offset,omitempty"`
}

// Valid checks a query after applying the default page size.
func (q AttachmentTreeQuery) Valid() bool {
	if len(q.Path) > MaxAttachmentDepth || q.Limit < 1 || q.Limit > MaxRequestRecords || q.Offset < 0 || q.Offset > math.MaxInt32 {
		return false
	}
	if q.Field != "" && !metadata.ValidResourceKey(q.Field) {
		return false
	}
	for _, hop := range q.Path {
		if !metadata.ValidResourceKey(hop.Field) || !metadata.ValidObjectKey(hop.Object) || !ValidID(hop.ID) {
			return false
		}
	}
	return true
}

type AttachmentTreeItem struct {
	Kind   string `json:"kind"`
	Field  string `json:"field,omitempty"`
	Label  string `json:"label,omitempty"`
	Object string `json:"object,omitempty"`
	ID     string `json:"id,omitempty"`
	Name   string `json:"name,omitempty"`
	Size   *int64 `json:"size,omitempty"`
}

type AttachmentTreePage struct {
	Items      []AttachmentTreeItem `json:"items"`
	MaxDepth   int                  `json:"maxDepth"`
	NextOffset *int                 `json:"nextOffset,omitempty"`
}

type AttachmentTreeRepository interface {
	AttachmentTree(context.Context, access.Principal, Ref, AttachmentTreeQuery) (AttachmentTreePage, error)
}
