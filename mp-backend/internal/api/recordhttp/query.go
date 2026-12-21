package recordhttp

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (h *Handler) executeQuery(w http.ResponseWriter, r *http.Request, p iam.Principal, route Route) (Result, error) {
	repo, ok := h.Repository.(records.QueryRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	m, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	var tag string
	if value, tagged := m["tag"]; route.search && tagged {
		tag, _ = value.(string)
		if _, text := m["search"]; text || !records.ValidSearchTag(tag, p.KeyID != "") {
			return Result{}, records.ErrInvalid
		}
		delete(m, "tag")
	}
	search := records.Search{Tag: tag}
	if value, ok := m["group"]; route.search && ok {
		search.Group, _ = value.(string)
		if search.Group == "" || p.KeyID != "" {
			return Result{}, records.ErrInvalid
		}
		delete(m, "group")
		if value, ok := m["phone"]; ok {
			search.Phone, _ = value.(string)
			if search.Phone == "" {
				return Result{}, records.ErrInvalid
			}
			delete(m, "phone")
		}
		if value, ok := m["object"]; ok {
			search.Object, _ = value.(string)
			if search.Object == "" {
				return Result{}, records.ErrInvalid
			}
			delete(m, "object")
		}
		if value, ok := m["offset"]; ok {
			if search.Group == "snapshot" {
				return Result{}, records.ErrInvalid
			}
			number, _ := value.(json.Number)
			search.Offset, err = strconv.Atoi(number.String())
			if err != nil {
				return Result{}, records.ErrInvalid
			}
			delete(m, "offset")
		}
	}
	// Only browser list continuations can request the live projection.
	// Keep this option out of shared query inputs and nested selections.
	rules, continuation := m["includeRuleStates"]
	if continuation {
		if p.KeyID != "" || route.search || rules != true {
			return Result{}, records.ErrInvalid
		}
		delete(m, "includeRuleStates")
	}
	q, err := decodeQuery(m, route.search)
	if err != nil {
		return Result{}, err
	}
	if continuation {
		if q.Cursor == "" || q.Fields == nil || q.ID != "" || q.Source != nil || q.CandidateField != "" || q.CountOnly {
			return Result{}, records.ErrInvalid
		}
		q.LiveList = true
	}
	if _, err := q.TaskPlacement(route.Object, p.KeyID == ""); err != nil {
		return Result{}, err
	}
	if route.search {
		search.Search, search.Cursor, search.Limit = q.Search, q.Cursor, q.Limit
		search.IncludeAvatar, search.IncludeCover = q.IncludeAvatar, q.IncludeCover
		if tag == "" && q.Search == "" || !search.ValidPage(p.KeyID == "") {
			return Result{}, records.ErrInvalid
		}
		if search.Group == "snapshot" {
			return h.searchSnapshot(r.Context(), p, search)
		}
		page, err := repo.Search(r.Context(), p, search)
		return Result{http.StatusOK, page}, err
	}
	// Only the owner's current server-side draft can supply uncommitted values.
	if source := q.Source; source != nil && source.DraftRevision > 0 {
		if p.KeyID != "" {
			return Result{}, records.ErrInvalid
		}
		if h.Drafts == nil {
			return Result{}, records.ErrUnavailable
		}
		view, err := h.Drafts.QueryInput(r.Context(), p, records.Ref{Object: source.Object, ID: source.ID})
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

// DecodeRecordQuery applies the same wire contract to nested browser queries.
// The caller still restricts modes such as candidate and draft selections.
func DecodeRecordQuery(m map[string]any) (records.Query, error) {
	return decodeQuery(m, false)
}

// Keep an empty projection distinct from requesting all readable values.
func decodeQueryFields(value any) ([]string, error) {
	list, ok := value.([]any)
	if !ok {
		return nil, records.ErrInvalid
	}
	fields := make([]string, len(list))
	for i, v := range list {
		if fields[i], ok = v.(string); !ok {
			return nil, records.ErrInvalid
		}
	}
	return fields, nil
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
	expected := 2
	if value, present := m["taskPlacement"]; present {
		placement, ok := value.(map[string]any)
		if !ok {
			return nil, records.ErrInvalid
		}
		source.TaskPlacement = placement
		expected++
	}
	if len(m) == expected {
		return source, nil
	}
	number, ok := m["draftRevision"].(json.Number)
	if len(m) != expected+1 || !ok {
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
		if global && name != "search" && name != "cursor" && name != "limit" && name != "includeAvatar" && name != "includeCover" {
			return q, records.ErrInvalid
		}
		var ok bool
		switch name {
		case "id":
			q.ID, ok = value.(string)
			ok = ok && records.ValidID(q.ID)
		case "candidateField":
			q.CandidateField, ok = value.(string)
			ok = ok && fieldKey.MatchString(q.CandidateField)
		case "source":
			source, err := decodeQuerySource(value)
			if err != nil {
				return q, err
			}
			q.Source = source
			continue
		case "fields", "relatedFields":
			fields, err := decodeQueryFields(value)
			if err != nil {
				return q, err
			}
			if name == "relatedFields" {
				if !records.ValidRelatedFields(fields) {
					return q, records.ErrInvalid
				}
				q.RelatedFields = fields
			} else {
				q.Fields = fields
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
		case "includeAvatar":
			b, valid := value.(bool)
			if !valid {
				return q, records.ErrInvalid
			}
			q.IncludeAvatar = &b
			continue
		case "includeCover":
			q.IncludeCover, ok = value.(bool)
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
			ok = err == nil && size > 0 && size <= records.MaxRequestRecords
		}
		if !ok {
			return q, records.ErrInvalid
		}
	}
	if q.CandidateField != "" && q.Source == nil || q.CountOnly && len(q.RelatedFields) > 0 {
		return q, records.ErrInvalid
	}
	return q, nil
}

// WriteStream runs after the repository releases the read transaction. A slow
// client cannot hold a database connection. Only an end frame confirms that the
// client received a complete page and may advance to the next cursor.
func (result Result) WriteStream(w http.ResponseWriter, r *http.Request) bool {
	if snapshot, ok := result.Body.(*searchSnapshot); ok {
		snapshot.send(w)
		return true
	}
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
