package recordhttp

import (
	"encoding/json"
	"net/http"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Compilation binds editor text against the authenticated catalog. Reject
// caller-supplied values, draft identities and previously compiled trees.
func (h *Handler) compileExpression(w http.ResponseWriter, r *http.Request, p iam.Principal) (Result, error) {
	compiler, ok := h.Repository.(expressions.Compiler)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	m, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	object, _ := m["object"].(string)
	text, _ := m["expression"].(string)
	if !metadata.ValidObjectKey(object) || strings.TrimSpace(text) == "" {
		return Result{}, records.ErrInvalid
	}
	var sourceObject string
	if len(m) != 2 {
		sourceObject, _ = m["sourceObject"].(string)
		if len(m) != 3 || !metadata.ValidObjectKey(sourceObject) {
			return Result{}, records.ErrInvalid
		}
	}
	program, err := compiler.CompileExpression(r.Context(), p, object, sourceObject, text)
	return Result{http.StatusOK, program}, err
}

func (h *Handler) executeQuery(w http.ResponseWriter, r *http.Request, p iam.Principal, route Route) (Result, error) {
	repo, ok := h.Repository.(records.QueryRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	m, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	q, err := decodeQuery(m, route.search)
	if err != nil {
		return Result{}, err
	}
	if route.search {
		page, err := repo.Search(r.Context(), p, records.Search{Search: q.Search, Limit: q.Limit})
		return Result{http.StatusOK, page}, err
	}
	// Only the owner's current server-side draft can supply uncommitted values.
	if source := q.Source; source != nil && source.DraftRevision > 0 {
		if h.Drafts == nil {
			return Result{}, records.ErrUnavailable
		}
		view, err := h.Drafts.Get(r.Context(), p, records.Ref{Object: source.Object, ID: source.ID})
		if err != nil {
			return Result{}, err
		}
		if view.Revision != source.DraftRevision || len(view.Conflicts) > 0 {
			return Result{}, records.ErrVersionConflict
		}
		source.Draft = &view
	}
	page, err := repo.Query(r.Context(), p, route.Object, q)
	return Result{http.StatusOK, page}, err
}

func decodeQuerySource(value any) (*records.QuerySource, error) {
	m, ok := value.(map[string]any)
	if !ok {
		return nil, records.ErrInvalid
	}
	object, _ := m["object"].(string)
	id, _ := m["id"].(string)
	if !metadata.ValidObjectKey(object) || !records.ValidID(id) {
		return nil, records.ErrInvalid
	}
	source := &records.QuerySource{Object: object, ID: id}
	if len(m) == 2 {
		return source, nil
	}
	number, ok := m["draftRevision"].(json.Number)
	if len(m) != 3 || !ok {
		return nil, records.ErrInvalid
	}
	revision, err := number.Int64()
	if err != nil || revision < 1 {
		return nil, records.ErrInvalid
	}
	source.DraftRevision = revision
	return source, nil
}

// ParseObject already checked duplicate keys and preserved JSON numbers. Decode
// exact names explicitly so null, misspellings and alternate casing cannot
// silently select defaults or discard parts of a filter.
func decodeQuery(m map[string]any, global bool) (records.Query, error) {
	var q records.Query
	for name, value := range m {
		if global && name != "search" && name != "limit" {
			return q, records.ErrInvalid
		}
		var ok bool
		switch name {
		case "source":
			source, err := decodeQuerySource(value)
			if err != nil {
				return q, err
			}
			q.Source = source
			continue
		case "fields":
			list, valid := value.([]any)
			if !valid {
				return q, records.ErrInvalid
			}
			// An explicit empty list asks for identity and version only.
			q.Fields = make([]string, len(list))
			for i, v := range list {
				if q.Fields[i], ok = v.(string); !ok {
					return q, records.ErrInvalid
				}
			}
			continue
		case "sort":
			list, valid := value.([]any)
			if !valid {
				return q, records.ErrInvalid
			}
			for _, v := range list {
				entry, valid := v.(map[string]any)
				if !valid {
					return q, records.ErrInvalid
				}
				var sort records.QuerySort
				if sort.Field, ok = entry["field"].(string); !ok {
					return q, records.ErrInvalid
				}
				if desc, exists := entry["desc"]; exists {
					if sort.Desc, ok = desc.(bool); !ok || len(entry) != 2 {
						return q, records.ErrInvalid
					}
				} else if len(entry) != 1 {
					return q, records.ErrInvalid
				}
				q.Sort = append(q.Sort, sort)
			}
			continue
		case "filter":
			if _, ok = value.(map[string]any); ok {
				raw, err := json.Marshal(value)
				if err != nil {
					return q, records.ErrInvalid
				}
				q.Filter = raw
			}
		case "filterText":
			q.FilterText, ok = value.(string)
			ok = ok && strings.TrimSpace(q.FilterText) != ""
		case "cursor":
			q.Cursor, ok = value.(string)
			ok = ok && q.Cursor != ""
		case "includeTotal":
			q.IncludeTotal, ok = value.(bool)
		case "countOnly":
			q.CountOnly, ok = value.(bool)
		case "search":
			q.Search, ok = value.(string)
			ok = ok && strings.TrimSpace(q.Search) != ""
		case "limit":
			n, valid := value.(json.Number)
			if !valid {
				return q, records.ErrInvalid
			}
			size, err := n.Int64()
			q.Limit = int(size)
			ok = err == nil && size > 0 && int64(q.Limit) == size
		}
		if !ok {
			return q, records.ErrInvalid
		}
	}
	if global && q.Search == "" {
		return q, records.ErrInvalid
	}
	return q, nil
}

// WriteStream runs after the repository releases the read transaction. A slow
// client cannot hold a database connection. Only an end frame confirms that the
// client received a complete page and may advance to the next cursor.
func (result Result) WriteStream(w http.ResponseWriter, r *http.Request) bool {
	page, ok := result.Body.(records.QueryPage)
	if !ok {
		return false
	}
	w.Header().Add("Vary", "Accept")
	accept := r.Header.Values("Accept")
	if len(accept) != 1 || !strings.EqualFold(strings.TrimSpace(accept[0]), "application/x-ndjson") {
		return false
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	enc := json.NewEncoder(w)
	for i, row := range page.Items {
		if r.Context().Err() != nil {
			return true
		}
		frame := struct {
			Type string      `json:"type"`
			Item records.Row `json:"item"`
		}{"item", row}
		if err := enc.Encode(frame); err != nil {
			// A transport failure can also prevent the error frame from arriving.
			_ = enc.Encode(map[string]string{"type": "error", "code": "QUERY_STREAM_FAILED"})
			return true
		}
		if i%32 == 0 {
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
	}
	if r.Context().Err() == nil {
		_ = enc.Encode(struct {
			Type       string `json:"type"`
			NextCursor string `json:"nextCursor,omitempty"`
			Total      *int64 `json:"total,omitempty"`
		}{"end", page.NextCursor, page.Total})
	}
	return true
}
