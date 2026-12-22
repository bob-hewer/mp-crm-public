package recordhttp

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type draftValidator interface {
	Validate(context.Context, iam.Principal, records.Ref, int64, records.DraftPatch, bool) (records.ValidationResult, error)
}

func (h *Handler) validateOrEdit(w http.ResponseWriter, r *http.Request, p iam.Principal, route Route) (Result, error) {
	ctx := r.Context()
	keys := r.Header.Values("Idempotency-Key")
	if len(keys) > 0 && (route.operation != "delta" || len(keys) != 1 || !records.ValidReplayKey(keys[0])) {
		return Result{}, records.ErrInvalid
	}
	ref := records.Ref{Object: route.Object, ID: route.ID}
	if route.draft {
		repo, ok := h.Drafts.(draftValidator)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		m, rev, err := readDraftRevision(w, r)
		if err != nil {
			return Result{}, err
		}
		var final bool
		if value, present := m["final"]; present {
			if final, ok = value.(bool); !ok {
				return Result{}, records.ErrInvalid
			}
			delete(m, "final")
		}
		if final && len(m) == 0 {
			m["values"] = map[string]any{}
		}
		patch, err := decodeDraftPatch(m)
		if err != nil {
			return Result{}, err
		}
		view, err := repo.Validate(ctx, p, ref, rev, patch, final)
		return Result{200, view}, err
	}
	repo, ok := h.Repository.(records.EditorRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	if route.Field == "" {
		cmd, err := readChange(w, r, route, false)
		if err != nil {
			return Result{}, err
		}
		view, err := repo.ValidateEdits(ctx, p, records.Node{Object: ref.Object, ID: ref.ID, Version: cmd.Version, Values: cmd.Values}, cmd.Related, nil)
		return Result{200, view}, err
	}
	m, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	version, edits, err := decodeMembership(ref, route.Field, m)
	if err != nil {
		return Result{}, err
	}
	if route.operation == "validate" {
		view, err := repo.CheckMembership(ctx, p, ref, version, edits)
		return Result{200, view}, err
	}
	run := func(handler *Handler) (Result, error) {
		target, ok := handler.Repository.(records.EditorRepository)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		row, err := target.ApplyMembership(ctx, p, ref, version, edits)
		return Result{200, row}, err
	}
	if len(keys) == 0 {
		return run(h)
	}
	raw, err := json.Marshal([]any{"membership-delta", ref, route.Field, m})
	if err != nil {
		return Result{}, err
	}
	object := ref.Object
	if owner := records.UserMembershipOwner(route.Field); object == "User" && owner != "" {
		// Check replay rights on the physical endpoint. User stays read-only.
		object = owner
	}
	return h.executeReplay(ctx, p, records.ReplayCommand{Key: keys[0], Object: object, Action: "update", ReadRequired: true, Fingerprint: sha256.Sum256(raw)}, run)
}

func decodeMembership(ref records.Ref, field string, m map[string]any) (int64, []records.MembershipEdit, error) {
	version, ok := parseVersion(m["version"])
	if !ok {
		return 0, nil, records.ErrInvalid
	}
	for key := range m {
		if key != "version" && key != "add" && key != "remove" {
			return 0, nil, records.ErrInvalid
		}
	}
	seen := map[string]bool{}
	var edits []records.MembershipEdit
	for _, action := range []string{"remove", "add"} {
		raw, present := m[action]
		if !present {
			continue
		}
		list, ok := raw.([]any)
		if !ok || len(list)+len(edits) > 2048 {
			return 0, nil, records.ErrInvalid
		}
		for _, item := range list {
			entry, _ := item.(map[string]any)
			id, _ := entry["id"].(string)
			obj, _ := entry["object"].(string)
			if len(entry) != 2 || !records.ValidID(id) || !metadata.ValidObjectKey(obj) || seen[id] {
				return 0, nil, records.ErrInvalid
			}
			seen[id] = true
			edits = append(edits, records.MembershipEdit{Anchor: ref, Field: field, Target: records.Ref{Object: obj, ID: id}, Add: action == "add"})
		}
	}
	if len(edits) == 0 {
		return 0, nil, records.ErrInvalid
	}
	return version, edits, nil
}
