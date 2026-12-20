package recordhttp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// DraftService owns the server-side editable graph, its revision, and the
// result of saving that revision. Only Open accepts an Idempotency-Key.
type DraftService interface {
	Open(context.Context, iam.Principal, string, string, ...string) (records.DraftView, error)
	Get(context.Context, iam.Principal, records.Ref, ...string) (records.DraftView, error)
	QueryInput(context.Context, iam.Principal, records.Ref) (records.DraftView, error)
	Patch(context.Context, iam.Principal, records.Ref, int64, records.DraftPatch, ...string) (records.DraftView, error)
	Discard(context.Context, iam.Principal, records.Ref, int64) error
	Save(context.Context, iam.Principal, records.Ref, int64) (records.Row, error)
	SaveTask(context.Context, iam.Principal, records.Ref, int64, records.TaskDraftSave) (records.Row, error)
}

func (h *Handler) executeDraft(w http.ResponseWriter, r *http.Request, p iam.Principal, route Route, q url.Values) (Result, error) {
	open := route.ID == "" && r.Method == "POST"
	keys := r.Header.Values("Idempotency-Key")
	var key string
	if len(keys) > 0 {
		if !open || len(keys) != 1 || !records.ValidReplayKey(keys[0]) {
			return Result{}, records.ErrInvalid
		}
		key = keys[0]
	}
	if r.Method != "DELETE" && len(q) != 0 {
		return Result{}, records.ErrInvalid
	}
	if (open || r.Method == "GET" || r.Method == "DELETE") && !emptyBody(r) {
		return Result{}, records.ErrInvalid
	}
	if h.Drafts == nil {
		return Result{}, records.ErrUnavailable
	}
	ctx := r.Context()
	ref := records.Ref{Object: route.Object, ID: route.ID}
	switch {
	case open:
		v, err := h.Drafts.Open(ctx, p, ref.Object, key, route.relatedFields...)
		return Result{http.StatusCreated, v}, err
	case !route.saveDraft && r.Method == "GET":
		v, err := h.Drafts.Get(ctx, p, ref, route.relatedFields...)
		return Result{http.StatusOK, v}, err
	case !route.saveDraft && r.Method == "DELETE":
		rev, ok := number(q, "revision", 0, 1, 1<<63-1)
		if !onlyQuery(q, "revision") || !ok || rev == 0 {
			return Result{}, records.ErrInvalid
		}
		return Result{Status: http.StatusNoContent}, h.Drafts.Discard(ctx, p, ref, rev)
	case !route.saveDraft && r.Method == "PATCH", route.saveDraft && r.Method == "POST":
		m, rev, err := readDraftRevision(w, r)
		if err != nil {
			return Result{}, err
		}
		if route.saveDraft {
			var options records.TaskDraftSave
			if _, present := m["bookingBacklog"]; present {
				if ref.Object != "Task" || p.KeyID != "" {
					return Result{}, records.ErrInvalid
				}
				options.BookingBacklog, err = takeBookingBacklog(m)
				if err != nil {
					return Result{}, err
				}
			}
			if raw, present := m["taskContext"]; present {
				target, ok := raw.(map[string]any)
				var link records.Ref
				if len(m) != 1 || ref.Object != "Task" || p.KeyID != "" || !ok ||
					!viewText(target, "object", &link.Object) || !metadata.ValidObjectKey(link.Object) ||
					!viewText(target, "id", &link.ID) || !records.ValidID(link.ID) || len(target) != 0 {
					return Result{}, records.ErrInvalid
				}
				options.Context = link
				delete(m, "taskContext")
			}
			if len(m) != 0 {
				return Result{}, records.ErrInvalid
			}
			if options != (records.TaskDraftSave{}) {
				row, err := h.Drafts.SaveTask(ctx, p, ref, rev, options)
				return Result{http.StatusCreated, row}, err
			}
			row, err := h.Drafts.Save(ctx, p, ref, rev)
			return Result{http.StatusCreated, row}, err
		}
		patch, err := decodeDraftPatch(m)
		if err != nil {
			return Result{}, err
		}
		v, err := h.Drafts.Patch(ctx, p, ref, rev, patch, route.relatedFields...)
		return Result{http.StatusOK, v}, err
	}
	return Result{}, records.ErrInvalid
}

// readDraftRevision returns the remaining command properties after taking the
// draft's revision fence. A business record version has a different meaning.
func readDraftRevision(w http.ResponseWriter, r *http.Request) (map[string]any, int64, error) {
	m, err := readCommandObject(w, r)
	if err != nil {
		return nil, 0, err
	}
	n, ok := m["revision"].(json.Number)
	if !ok {
		return nil, 0, records.ErrInvalid
	}
	rev, err := n.Int64()
	if err != nil || rev < 1 {
		return nil, 0, records.ErrInvalid
	}
	delete(m, "revision")
	return m, rev, nil
}

func decodeDraftPatch(m map[string]any) (records.DraftPatch, error) {
	for k := range m {
		if k != "values" && k != "related" && k != "removeRelated" {
			return records.DraftPatch{}, records.ErrInvalid
		}
	}
	change, err := decodeChangeValues(m)
	if err != nil {
		return records.DraftPatch{}, err
	}
	for _, node := range change.Related {
		if node.Version != 0 {
			return records.DraftPatch{}, records.ErrInvalid
		}
	}
	patch := records.DraftPatch{Values: change.Values, Related: change.Related}
	if raw, exists := m["removeRelated"]; exists {
		ids, ok := raw.([]any)
		if !ok || len(ids) > records.MaxRelated {
			return records.DraftPatch{}, records.ErrInvalid
		}
		seen := map[string]bool{}
		for _, value := range ids {
			id, ok := value.(string)
			if !ok || !records.ValidID(id) || seen[id] {
				return records.DraftPatch{}, records.ErrInvalid
			}
			seen[id] = true
			patch.RemoveRelated = append(patch.RemoveRelated, id)
		}
	}
	return patch, nil
}
