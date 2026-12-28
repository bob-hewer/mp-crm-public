package recordhttp

import (
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func matchOutgoing(path string) (Route, bool) {
	if path == "/admin/outgoing" {
		return Route{operation: "outgoing_rules", Methods: "GET, POST"}, true
	}
	if path == "/admin/outgoing/test" {
		return Route{operation: "outgoing_test", Methods: "POST"}, true
	}
	if path == "/admin/outgoing/preview" {
		return Route{operation: "outgoing_preview", Methods: "POST"}, true
	}
	tail, ok := strings.CutPrefix(path, "/admin/outgoing/")
	id, extra, suffix := strings.Cut(tail, "/")
	if !ok || !records.ValidID(id) || suffix && extra != "history" {
		return Route{}, false
	}
	if suffix {
		return Route{ID: id, operation: "outgoing_history", Methods: "GET"}, true
	}
	return Route{ID: id, operation: "outgoing_rule", Methods: "GET, PUT, PATCH, DELETE"}, true
}

func outgoingPage(q url.Values) (string, int, int, error) {
	limit, offset := 50, 0
	for key, values := range q {
		if len(values) != 1 || values[0] == "" {
			return "", 0, 0, records.ErrInvalid
		}
		if key == "search" {
			continue
		}
		n, err := strconv.Atoi(values[0])
		if err != nil {
			return "", 0, 0, records.ErrInvalid
		}
		switch key {
		case "limit":
			limit = n
		case "offset":
			offset = n
		default:
			return "", 0, 0, records.ErrInvalid
		}
	}
	return q.Get("search"), limit, offset, nil
}

func (h *Handler) executeOutgoing(w http.ResponseWriter, r *http.Request, p iam.Principal, path Route, q url.Values) (Result, error) {
	if p.KeyID != "" {
		return Result{}, records.ErrNotFound
	}
	if len(r.Header.Values("Idempotency-Key")) != 0 || r.URL.RawQuery != "" && (r.Method != "GET" || path.ID != "" && path.operation != "outgoing_rule") {
		return Result{}, records.ErrInvalid
	}
	repo, ok := h.Repository.(integrations.OutgoingStore)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	ctx := r.Context()
	if r.Method == "GET" {
		if !emptyBody(r) {
			return Result{}, records.ErrInvalid
		}
		switch path.operation {
		case "outgoing_rules":
			search, limit, offset, err := outgoingPage(q)
			if err != nil {
				return Result{}, err
			}
			page, err := repo.ListOutgoing(ctx, p, search, limit, offset)
			return Result{http.StatusOK, page}, err
		case "outgoing_rule":
			if r.URL.RawQuery != "" {
				version, err := archiveVersion(q)
				if err != nil {
					return Result{}, err
				}
				rule, err := repo.OutgoingVersion(ctx, p, path.ID, version)
				return Result{http.StatusOK, rule}, err
			}
			rule, err := repo.Outgoing(ctx, p, path.ID)
			return Result{http.StatusOK, rule}, err
		default:
			items, err := repo.OutgoingHistory(ctx, p, path.ID)
			return Result{http.StatusOK, map[string]any{"items": items}}, err
		}
	}
	body, err := readCommandObject(w, r)
	if err != nil {
		return Result{}, err
	}
	var revision int64
	if path.ID != "" {
		raw, err := json.Marshal(body["revision"])
		if err != nil || json.Unmarshal(raw, &revision) != nil || revision < 1 || revision > records.MaxSafeInteger {
			return Result{}, records.ErrInvalid
		}
		delete(body, "revision")
	}
	switch r.Method {
	case "DELETE":
		if len(body) != 0 {
			return Result{}, records.ErrInvalid
		}
		return Result{Status: http.StatusNoContent}, repo.DeleteOutgoing(ctx, p, path.ID, revision)
	case "PATCH":
		active, ok := body["active"].(bool)
		if dest, has := body["recover"].(string); ok && has && len(body) == 2 && (dest == "primary" || dest == "additional") {
			rule, err := repo.RecoverOutgoing(ctx, p, path.ID, revision, active, dest)
			return Result{http.StatusOK, rule}, err
		}
		if len(body) != 1 || !ok {
			return Result{}, records.ErrInvalid
		}
		rule, err := repo.ActivateOutgoing(ctx, p, path.ID, revision, active)
		return Result{http.StatusOK, rule}, err
	}
	for _, key := range []string{"label", "object", "active", "scope", "trigger", "http"} {
		if body[key] == nil {
			return Result{}, records.ErrInvalid
		}
	}
	if body["actionKey"] == "" {
		return Result{}, records.ErrInvalid
	}
	if raw, present := body["additional"]; present {
		destination, ok := raw.(map[string]any)
		if !ok || destination["active"] == nil || destination["origin"] == nil {
			return Result{}, records.ErrInvalid
		}
	}
	var fromVersion int64
	if r.Method == "PUT" {
		delete(body, "versions")
		if raw, ok := body["fromVersion"]; ok {
			version, valid := parseVersion(raw)
			if !valid || body["active"] != true {
				return Result{}, records.ErrInvalid
			}
			fromVersion = version
			delete(body, "fromVersion")
		}
		// A client may round-trip the redacted GET response. Only the server assigns functional versions.
		delete(body, "workingVersion")
		delete(body, "activeVersion")
	}
	draft := false
	if value, ok := body["draft"]; ok {
		if value != true || body["active"] != false || path.operation == "outgoing_test" || path.operation == "outgoing_preview" {
			return Result{}, records.ErrInvalid
		}
		draft = true
		delete(body, "draft")
	}
	raw, err := json.Marshal(body)
	if path.operation == "outgoing_preview" || path.operation == "outgoing_test" {
		var input integrations.ExampleInput
		if err != nil || jsonv2.Unmarshal(raw, &input, jsonv2.RejectUnknownMembers(true), jsonv2.WithUnmarshalers(workflowMembers)) != nil {
			return Result{}, records.ErrInvalid
		}
		example, err := repo.OutgoingExample(ctx, p, input, path.operation == "outgoing_test")
		return Result{http.StatusOK, example}, err
	}
	var input integrations.RuleSettings
	if err != nil || jsonv2.Unmarshal(raw, &input, jsonv2.RejectUnknownMembers(true), jsonv2.WithUnmarshalers(workflowMembers)) != nil {
		return Result{}, records.ErrInvalid
	}
	input.Draft = draft
	input.FromVersion = fromVersion
	rule, err := repo.SaveOutgoing(ctx, p, path.ID, revision, input)
	status := http.StatusOK
	if path.ID == "" {
		status = http.StatusCreated
	}
	return Result{status, rule}, err
}
