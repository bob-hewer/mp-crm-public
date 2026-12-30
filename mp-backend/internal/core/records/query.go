package records

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"unicode/utf8"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/metadata"
)

// MaxRequestRecords counts root records or explicit root IDs. Related
// records, field projections and full selection totals have separate bounds.
const (
	MaxRequestRecords = 200
	DefaultPageSize   = 50
)

var ErrQueryTooLarge = errors.New("record exceeds the query page budget")

// QueryScalar validates a comparison operand with the same representation as a stored value.
func QueryScalar(kind string, value any) (any, bool) {
	if kind == "objectType" && value != nil {
		key, ok := value.(string)
		return key, ok && metadata.ValidObjectKey(key)
	}
	return scalar(kind, value)
}

type QuerySort struct {
	Field string `json:"field"`
	Desc  bool   `json:"desc,omitempty"`
}

// QuerySource identifies the open card independently of each candidate row.
// Only a trusted draft store supplies Draft. TaskPlacement is an untrusted
// proposal for the board or assignee picker and never supplies $source values.
type QuerySource struct {
	Object        string         `json:"object"`
	ID            string         `json:"id"`
	DraftRevision int64          `json:"draftRevision,omitempty"`
	Draft         *DraftView     `json:"-"`
	TaskPlacement map[string]any `json:"taskPlacement,omitempty"`
}

// TaskPlacement distinguishes an omitted link from an explicit null.
// Only the browser's board and assignee pickers accept these unsaved links.
type TaskPlacement struct {
	Changes map[string]any
	Context Ref
}

func (q Query) TaskPlacement(target string, browser bool) (TaskPlacement, error) {
	var out TaskPlacement
	if q.Source == nil || q.Source.TaskPlacement == nil {
		return out, nil
	}
	input := q.Source.TaskPlacement
	picker := target == "TaskBoard" && q.CandidateField == "board" || target == "User" && q.CandidateField == "assignee"
	if !browser || !picker || q.Source.Object != "Task" || len(input) == 0 {
		return out, ErrInvalid
	}
	out.Changes = make(map[string]any, len(input))
	for key, value := range input {
		switch key {
		case "listId", "parentTaskId", "taskTypeId":
			if id, ok := value.(string); value != nil && (!ok || !ValidID(id)) {
				return out, ErrInvalid
			}
			out.Changes[key] = value
		case "taskContext":
			ref, ok := value.(map[string]any)
			if !ok || len(ref) != 2 || q.Source.DraftRevision == 0 {
				return out, ErrInvalid
			}
			out.Context.Object, _ = ref["object"].(string)
			out.Context.ID, _ = ref["id"].(string)
			if !metadata.ValidObjectKey(out.Context.Object) || !ValidID(out.Context.ID) {
				return out, ErrInvalid
			}
		default:
			return out, ErrInvalid
		}
	}
	if out.Context.ID != "" {
		if _, ok := input["listId"]; ok {
			return out, ErrInvalid
		}
		if _, ok := input["parentTaskId"]; ok {
			return out, ErrInvalid
		}
	}
	return out, nil
}

// ImageOptions controls display images independently of logical value fields.
// An omitted IncludeAvatar defaults to true. Covers are opt-in.
type ImageOptions struct {
	IncludeAvatar *bool
	IncludeCover  bool
}

// ListOptions controls offset pagination for active and trashed rows.
type ListOptions struct {
	Limit, Offset int
	ImageOptions
}

type Query struct {
	// LiveOffset jumps to a window in a virtualized table. Normal HTTP
	// queries accept only cursors, and the next cursor skips no extra rows.
	LiveOffset int `json:"-"`
	// A continuous browser list uses live rules throughout. Its first
	// page also signals when later pages may have changed.
	LiveList       bool            `json:"-"`
	ID             string          `json:"id,omitempty"`
	RelatedFields  []string        `json:"relatedFields,omitempty"`
	CandidateField string          `json:"candidateField,omitempty"`
	Source         *QuerySource    `json:"source,omitempty"`
	Fields         []string        `json:"fields"`
	Sort           []QuerySort     `json:"sort,omitempty"`
	Filter         json.RawMessage `json:"filter,omitempty"`
	FilterText     string          `json:"filterText,omitempty"`
	Search         string          `json:"search,omitempty"`
	Limit          int             `json:"limit,omitempty"`
	Cursor         string          `json:"cursor,omitempty"`
	IncludeAvatar  *bool           `json:"includeAvatar,omitempty"`
	IncludeCover   bool            `json:"includeCover,omitempty"`
	IncludeTotal   bool            `json:"includeTotal,omitempty"`
	CountOnly      bool            `json:"countOnly,omitempty"`
}

type QueryPage struct {
	Items      []Row  `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
	Total      *int64 `json:"total,omitempty"`
}

// Browser cards search by stored key. Integration requests use a display
// name (including any translation), never the internal option key.
func ValidSearchTag(tag string, byName bool) bool {
	if !byName {
		return fieldtypes.ValidOption(tag)
	}
	return strings.TrimSpace(tag) != "" && utf8.ValidString(tag) && utf8.RuneCountInString(tag) <= MaxTagLabel && !strings.ContainsRune(tag, 0)
}

type Search struct {
	Phone         string `json:"phone,omitempty"`
	Object        string `json:"object,omitempty"`
	Offset        int    `json:"offset,omitempty"`
	Group         string `json:"group,omitempty"`
	IncludeAvatar *bool  `json:"includeAvatar,omitempty"`
	IncludeCover  bool   `json:"includeCover,omitempty"`
	Search        string `json:"search,omitempty"`
	Tag           string `json:"tag,omitempty"`
	Cursor        string `json:"cursor,omitempty"`
	Limit         int    `json:"limit,omitempty"`
}

// Grouped pages belong to the workspace. Existing title and tag queries
// on either transport keep their original response and continuation rules.
func (q Search) ValidPage(browser bool) bool {
	if q.Phone != "" && (!browser || q.Group == "" || q.Tag != "" || phoneSearchDigits(q.Search) == "" || !possiblePhone(q.Phone)) {
		return false
	}
	if q.Group == "" {
		return q.Object == "" && q.Offset == 0 && (q.Cursor == "" || q.Tag != "")
	}
	if q.Group == "snapshot" {
		return browser && q.Cursor == "" && q.Object == "" && q.Offset == 0 && q.Limit == 0 &&
			q.IncludeAvatar != nil && !*q.IncludeAvatar && !q.IncludeCover
	}
	return browser && q.Cursor == "" && q.Offset >= 0 && q.Offset <= math.MaxInt32 &&
		(q.Group == "records" || q.Group == "tasks" || q.Group == "all") &&
		(q.Object == "" || q.Group == "records" && q.Object != "Task" && metadata.ValidObjectKey(q.Object))
}

type SearchTotals struct {
	Records int64 `json:"records"`
	Tasks   int64 `json:"tasks"`
}

type SearchPage struct {
	Totals     *SearchTotals `json:"totals,omitempty"`
	Items      []SearchItem  `json:"items"`
	NextCursor string        `json:"nextCursor,omitempty"`
}

// SearchSnippet contains only literal display text. The browser supplies
// the highlight element and never interprets record content as markup.
type SearchSnippet struct {
	Before string `json:"before"`
	Match  string `json:"match"`
	After  string `json:"after"`
}

type SearchItem struct {
	Snippet *SearchSnippet `json:"snippet,omitempty"`
	Object  string         `json:"object"`
	Row     Row            `json:"row"`
}

type QueryRepository interface {
	Query(context.Context, access.Principal, string, Query) (QueryPage, error)
	Search(context.Context, access.Principal, Search) (SearchPage, error)
}

// SearchSnapshotRepository visits every authorized hit within a single read
// transaction. Callers must discard the entire result on error.
type SearchSnapshotRepository interface {
	SearchSnapshot(context.Context, access.Principal, Search, func(SearchItem) error) error
}

// ValidRelatedFields checks the wire syntax. Binding to a catalog and a
// principal happens separately, inside the read transaction.
func ValidRelatedFields(paths []string) bool {
	if len(paths) > 1000 {
		return false
	}
	seen := make(map[string]bool, len(paths))
	for _, path := range paths {
		i := strings.LastIndexByte(path, '.')
		if i < 0 || strings.Contains(path[i+1:], ":") || seen[path] || strings.Count(path, ".") > formula.DefaultMaxHops || !formula.ValidPath(path) {
			return false
		}
		seen[path] = true
	}
	return true
}
