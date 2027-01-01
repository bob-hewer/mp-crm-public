package recordhttp

import (
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

// These routes share the record authentication, request budget and failure
// envelopes. Only an integration key may submit an incoming webhook. A human
// session is required for definition changes and responding to a form.
func matchWorkflow(path string) (Route, bool) {
	route := Route{workflow: true, Methods: "GET"}
	switch path {
	case "/admin/workflow-actions":
		route.operation = "managed_actions"
	case "/admin/workflows":
		route.operation = "workflow_drafts"
	case "/admin/workflows/http-origins":
		route.operation = "workflow_http_origins"
	case "/workflow-runs":
		route.operation = "workflow_runs"
	case "/actions":
		route.operation = "actions"
	case "/admin/workflow-assignments":
		route.operation = "workflow_monitor"
	case "/workflow-inbox":
		route.operation = "workflow_inbox"
	default:
		path, ok := strings.CutPrefix(path, "/")
		if !ok {
			return Route{}, false
		}
		group, tail, ok := strings.Cut(path, "/")
		if !ok {
			return Route{}, false
		}
		key, suffix, extra := strings.Cut(tail, "/")
		route.ID = key
		switch group {
		case "actions":
			if !workflows.ValidName(key) || suffix != "preview" && suffix != "run" {
				return Route{}, false
			}
			route.Methods, route.operation = "POST", suffix
		case "webhooks":
			if !workflows.ValidName(key) || extra {
				return Route{}, false
			}
			route.Methods, route.operation = "POST", "webhook"
		case "workflow-tasks":
			if !records.ValidID(key) || suffix != "cancel" {
				return Route{}, false
			}
			route.Methods, route.operation = "POST", "workflow_task_cancel"
		case "workflow-runs":
			if !records.ValidID(key) {
				return Route{}, false
			}
			if !extra {
				route.operation = "workflow_run"
			} else if suffix == "answer" || suffix == "cancel" || suffix == "retry" {
				route.Methods, route.operation = "POST", suffix
			} else {
				return Route{}, false
			}
		case "admin":
			if key == "workflow-actions" && workflows.ValidName(suffix) {
				route.ID, route.Methods, route.operation = suffix, "GET, PUT", "managed_action"
				break
			}
			if key != "workflows" {
				return Route{}, false
			}
			key, suffix, extra = strings.Cut(suffix, "/")
			if !workflows.ValidName(key) || extra && suffix != "publish" {
				return Route{}, false
			}
			route.ID = key
			if extra {
				route.Methods, route.operation = "POST", "workflow_publish"
			} else {
				route.Methods, route.operation = "GET, PUT, DELETE", "workflow_draft"
			}
		default:
			return Route{}, false
		}
	}
	return route, true
}

func (h *Handler) executeWorkflow(w http.ResponseWriter, r *http.Request, p iam.Principal, path Route, q url.Values) (Result, error) {
	list := path.operation == "managed_actions" || path.operation == "workflow_drafts" || path.operation == "workflow_runs" || path.operation == "workflow_inbox" || path.operation == "workflow_monitor"
	if !list && r.URL.RawQuery != "" && !(path.operation == "workflow_draft" && r.Method == "GET") {
		return Result{}, records.ErrInvalid
	}
	if p.KeyID != "" && path.BrowserOnly() || p.KeyID == "" && path.IntegrationOnly() {
		return Result{}, records.ErrNotFound
	}
	keys := r.Header.Values("Idempotency-Key")
	var requestID string
	if path.operation == "run" || path.operation == "webhook" || path.operation == "observe_record" {
		if len(keys) != 1 || !records.ValidReplayKey(keys[0]) {
			return Result{}, records.ErrInvalid
		}
		requestID = keys[0]
	} else if len(keys) != 0 {
		return Result{}, records.ErrInvalid
	}
	var body map[string]any
	var err error
	if r.Method == http.MethodGet || path.operation == "cancel" || path.operation == "retry" || path.operation == "observe_record" {
		if !emptyBody(r) {
			return Result{}, records.ErrInvalid
		}
	} else {
		body, err = readCommandObject(w, r)
		if err != nil {
			return Result{}, err
		}
	}
	repo, ok := h.Repository.(workflows.Repository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	ctx := r.Context()
	switch path.operation {
	case "workflow_http_origins":
		origins, err := repo.WorkflowHTTPOrigins(ctx, p)
		return Result{http.StatusOK, struct {
			Origins []string `json:"origins"`
		}{origins}}, err
	case "observe_record":
		err := repo.ObserveRecord(ctx, p, records.Ref{Object: path.Object, ID: path.ID}, requestID)
		return Result{Status: http.StatusNoContent}, err
	case "managed_actions", "workflow_drafts", "workflow_runs":
		for key, values := range q {
			if len(values) != 1 || values[0] == "" || key != "limit" && key != "cursor" && key != "process" {
				return Result{}, records.ErrInvalid
			}
		}
		limit := 50
		if q.Has("limit") {
			limit, err = strconv.Atoi(q.Get("limit"))
			if err != nil || limit < 1 || limit > records.MaxRequestRecords {
				return Result{}, records.ErrInvalid
			}
		}
		cursor, process := q.Get("cursor"), q.Get("process")
		if path.operation != "workflow_runs" {
			if process != "" || cursor != "" && !workflows.ValidName(cursor) {
				return Result{}, records.ErrInvalid
			}
			if path.operation == "managed_actions" {
				page, err := repo.ManagedActions(ctx, p, cursor, limit)
				return Result{http.StatusOK, page}, err
			}
			page, err := repo.WorkflowDrafts(ctx, p, cursor, limit)
			return Result{http.StatusOK, page}, err
		}
		if process != "" && !workflows.ValidName(process) || cursor != "" && !records.ValidID(cursor) {
			return Result{}, records.ErrInvalid
		}
		page, err := repo.WorkflowRuns(ctx, p, process, cursor, limit)
		return Result{http.StatusOK, page}, err
	case "actions":
		actions, err := repo.WorkflowActions(ctx, p)
		if actions == nil {
			actions = []workflows.Action{}
		}
		return Result{http.StatusOK, struct {
			Items []workflows.Action `json:"items"`
		}{actions}}, err
	case "workflow_inbox", "workflow_monitor":
		query := workflows.InboxQuery{Limit: records.MaxRequestRecords}
		for key, values := range q {
			if len(values) != 1 || values[0] == "" {
				return Result{}, records.ErrInvalid
			}
			switch key {
			case "cursor":
				query.Cursor = values[0]
			case "id":
				query.ID = values[0]
			case "limit":
				query.Limit, err = strconv.Atoi(values[0])
				if err != nil {
					return Result{}, records.ErrInvalid
				}
			default:
				return Result{}, records.ErrInvalid
			}
		}
		if path.operation == "workflow_monitor" {
			if query.ID != "" {
				return Result{}, records.ErrInvalid
			}
			page, err := repo.WorkflowMonitor(ctx, p, query.Cursor, query.Limit)
			return Result{http.StatusOK, page}, err
		}
		page, err := repo.WorkflowAssignments(ctx, p, query)
		return Result{http.StatusOK, page}, err
	case "workflow_run":
		run, err := repo.WorkflowRun(ctx, p, path.ID)
		return Result{http.StatusOK, run}, err
	case "managed_action":
		if r.Method == http.MethodGet {
			action, err := repo.ManagedAction(ctx, p, path.ID)
			return Result{http.StatusOK, action}, err
		}
		var edit workflows.ActionEdit
		raw, err := json.Marshal(body)
		if body["revision"] == nil || body["settings"] == nil || err != nil || jsonv2.Unmarshal(raw, &edit, jsonv2.RejectUnknownMembers(true), jsonv2.WithUnmarshalers(workflowMembers)) != nil {
			return Result{}, records.ErrInvalid
		}
		// A standalone action omits both legacy target fields entirely.
		if len(body) > 3 || len(body) == 3 && edit.Process == "" && edit.OutgoingID == "" {
			return Result{}, records.ErrInvalid
		}
		action, err := repo.SaveAction(ctx, p, path.ID, edit)
		return Result{http.StatusOK, action}, err
	case "workflow_draft":
		if r.Method == http.MethodDelete {
			revision, ok := parseVersion(body["revision"])
			published, valid := workflowPublished(body["published"], revision)
			if len(body) != 2 || !ok || !valid {
				return Result{}, records.ErrInvalid
			}
			return Result{Status: http.StatusNoContent}, repo.DeleteWorkflow(ctx, p, path.ID, revision, published)
		}
		if r.Method == http.MethodGet {
			if r.URL.RawQuery != "" {
				version, err := archiveVersion(q)
				if err != nil {
					return Result{}, err
				}
				draft, err := repo.WorkflowVersion(ctx, p, path.ID, version)
				return Result{http.StatusOK, draft}, err
			}
			draft, err := repo.WorkflowDraft(ctx, p, path.ID)
			return Result{http.StatusOK, draft}, err
		}
		draft, err := decodeWorkflowDraft(body)
		if err != nil {
			return Result{}, err
		}
		saved, err := repo.SaveWorkflow(ctx, p, path.ID, draft)
		return Result{http.StatusOK, saved}, err
	case "workflow_publish":
		revision, ok := parseVersion(body["revision"])
		active, isBool := body["active"].(bool)
		if !ok || !isBool {
			return Result{}, records.ErrInvalid
		}
		change := workflows.Publication{Revision: revision, Active: active}
		fields := 2
		if raw, supplied := body["published"]; supplied {
			published, ok := workflowPublished(raw, revision)
			if !ok {
				return Result{}, records.ErrInvalid
			}
			change.ExpectedPublished = &published
			fields++
		}
		if raw, resume := body["resumeVersion"]; resume {
			previous, ok := parseVersion(raw)
			if !ok || !active {
				return Result{}, records.ErrInvalid
			}
			change.ResumeVersion = previous
			fields++
		}
		if raw, supplied := body["fromVersion"]; supplied {
			version, ok := parseVersion(raw)
			if !ok || !active || change.ResumeVersion != 0 || change.ExpectedPublished == nil {
				return Result{}, records.ErrInvalid
			}
			draft, err := decodeWorkflowDraft(map[string]any{"revision": body["revision"], "definition": body["definition"]})
			if err != nil {
				return Result{}, err
			}
			change.FromVersion = version
			change.Definition = &draft.Definition
			fields += 2
		}
		if len(body) != fields {
			return Result{}, records.ErrInvalid
		}
		draft, err := repo.SetWorkflowPublication(ctx, p, path.ID, change)
		return Result{http.StatusOK, draft}, err
	case "workflow_task_cancel":
		version, ok := parseVersion(body["version"])
		if !ok || len(body) != 2 || body["confirm"] != true {
			return Result{}, records.ErrInvalid
		}
		return Result{Status: http.StatusNoContent}, repo.CancelWorkflowTask(ctx, p, path.ID, version)
	case "answer", "cancel", "retry":
		var answer workflows.Answer
		if path.operation == "answer" {
			answer.Node, _ = body["node"].(string)
			answer.Values, _ = body["values"].(map[string]any)
			if raw, supplied := body["waitRevision"]; supplied {
				revision, ok := parseVersion(raw)
				if !ok {
					return Result{}, records.ErrInvalid
				}
				answer.WaitRevision = revision
				delete(body, "waitRevision")
			}
			if !workflows.ValidName(answer.Node) || len(body) != 2 || answer.Values == nil {
				return Result{}, records.ErrInvalid
			}
		}
		return Result{Status: http.StatusNoContent}, repo.RespondWorkflow(ctx, p, path.ID, path.operation, answer)
	case "run", "preview", "webhook":
		input, err := decodeWorkflowInput(body, p.KeyID == "")
		if err != nil {
			return Result{}, err
		}
		receipt, err := repo.StartWorkflow(ctx, p, path.ID, path.operation, input, requestID)
		status := http.StatusAccepted
		if path.operation == "preview" {
			status = http.StatusOK
		}
		return Result{status, receipt}, err
	}
	return Result{}, records.ErrInvalid
}

func decodeWorkflowInput(body map[string]any, browser bool) (workflows.Input, error) {
	var in workflows.Input
	for key, v := range body {
		switch key {
		case "id":
			in.ID, _ = v.(string)
			if !records.ValidID(in.ID) {
				return in, records.ErrInvalid
			}
		case "ids":
			var ok bool
			in.IDs, ok = recordIDs(v)
			if !ok || len(in.IDs) == 0 {
				return in, records.ErrInvalid
			}
		case "inputBindings":
			entries, ok := v.(map[string]any)
			if !browser || !ok || len(entries) == 0 || len(entries) > 128 {
				return in, records.ErrInvalid
			}
			in.InputBindings = workflows.Bindings{}
			for name, raw := range entries {
				spec, _ := raw.(map[string]any)
				source, _ := spec["expression"].(string)
				if !workflows.ValidName(name) || len(spec) != 1 || source == "" {
					return in, records.ErrInvalid
				}
				in.InputBindings[name] = workflows.Binding{Expression: source}
			}
		case "values":
			in.Values, _ = v.(map[string]any)
			if in.Values == nil {
				return in, records.ErrInvalid
			}
		default:
			return in, records.ErrInvalid
		}
	}
	if in.ID != "" && in.IDs != nil {
		return in, records.ErrInvalid
	}
	return in, nil
}

// readCommandObject already checked UTF-8, duplicate names and the nesting
// limit with exact numbers. Match every nested member by its exact JSON tag.
// Only an authored binding literal can contain an explicit null.
var workflowMembers = jsonv2.UnmarshalFromFunc(func(d *jsontext.Decoder, dst any) error {
	if _, literal := dst.(*json.RawMessage); !literal && d.PeekKind() == 'n' {
		return records.ErrInvalid
	}
	b, binding := dst.(*workflows.Binding)
	if !binding {
		return errors.ErrUnsupported
	}
	// Distinguish a missing optional binding from an explicit empty object.
	// The same applies to the explicit JSON literal null.
	var fields map[string]json.RawMessage
	if err := jsonv2.UnmarshalDecode(d, &fields); err != nil || len(fields) != 1 {
		return records.ErrInvalid
	}
	switch {
	case fields["literal"] != nil:
		b.Literal = fields["literal"]
	case fields["draft"] != nil:
		// An empty editor buffer is meaningful, including when a template
		// cleared an HTTP binding. Missing or null source is malformed.
		var input struct {
			Kind   string  `json:"kind"`
			Source *string `json:"source"`
		}
		if jsonv2.Unmarshal(fields["draft"], &input, jsonv2.RejectUnknownMembers(true)) != nil || input.Kind == "" || input.Source == nil {
			return records.ErrInvalid
		}
		b.Draft = &workflows.DraftInput{Kind: input.Kind, Source: *input.Source}
	case fields["expression"] != nil:
		if json.Unmarshal(fields["expression"], &b.Expression) != nil || b.Expression == "" {
			return records.ErrInvalid
		}
	case fields["ref"] != nil:
		if json.Unmarshal(fields["ref"], &b.Ref) != nil || b.Ref == "" {
			return records.ErrInvalid
		}
	default:
		return records.ErrInvalid
	}
	return nil
})

// Typed zero values are valid for omitted options. Reject explicit empty
// identifiers and zero limits before those distinctions are lost on save.
func checkWorkflowMembers(def map[string]any, typed workflows.Definition) error {
	trigger, _ := def["trigger"].(map[string]any)
	if trigger["webhookKey"] == "" || def["compensation"] == "" || def["actionKey"] == "" {
		return records.ErrInvalid
	}
	if !completePosition(def["triggerPosition"]) {
		return &workflows.Issue{Input: "triggerPosition"}
	}
	return checkWorkflowNodes(def, typed.Nodes)
}

func completePosition(value any) bool {
	if value == nil {
		return true
	}
	raw, _ := value.(map[string]any)
	return raw["x"] != nil && raw["y"] != nil
}

func checkWorkflowNodes(def map[string]any, typed map[string]workflows.Node) error {
	nodes, _ := def["nodes"].(map[string]any)
	for id, node := range typed {
		raw, _ := nodes[id].(map[string]any)
		if !completePosition(raw["position"]) {
			return &workflows.Issue{Node: id, Input: "position"}
		}
		branches, _ := raw["branches"].([]any)
		if len(branches) != len(node.Branches) {
			return &workflows.Issue{Node: id, Input: "branches"}
		}
		for index, branch := range node.Branches {
			body, _ := branches[index].(map[string]any)
			if body["start"] == nil || body["nodes"] == nil {
				return &workflows.Issue{Node: id, Input: "branches"}
			}
			if err := checkWorkflowNodes(body, branch.Nodes); err != nil {
				return err
			}
		}
		if node.Body != nil {
			body, _ := raw["body"].(map[string]any)
			if body["start"] == nil || body["nodes"] == nil {
				return &workflows.Issue{Node: id, Input: "body"}
			}
			if err := checkWorkflowNodes(body, node.Body.Nodes); err != nil {
				return err
			}
		}
		for _, key := range []string{"next", "else", "process", "destination"} {
			if raw[key] == "" {
				return &workflows.Issue{Node: id, Input: key}
			}
		}
		if raw["seconds"] != nil && node.Seconds == 0 {
			return &workflows.Issue{Node: id, Input: "seconds"}
		}
		if raw["limit"] != nil && node.Limit == 0 {
			return &workflows.Issue{Node: id, Input: "limit"}
		}
		commands, _ := raw["commands"].([]any)
		for _, item := range commands {
			cmd, _ := item.(map[string]any)
			if cmd["object"] == nil {
				return &workflows.Issue{Node: id, Input: "commands"}
			}
		}
	}
	return nil
}

func workflowPublished(raw any, revision int64) (int64, bool) {
	if raw == json.Number("0") {
		return 0, true
	}
	published, ok := parseVersion(raw)
	return published, ok && published <= revision
}

func decodeWorkflowDraft(body map[string]any) (workflows.Draft, error) {
	var draft workflows.Draft
	definition, ok := body["definition"].(map[string]any)
	if !ok {
		return draft, records.ErrInvalid
	}
	if body["revision"] != json.Number("0") {
		draft.Revision, ok = parseVersion(body["revision"])
		if !ok {
			return draft, records.ErrInvalid
		}
	}
	if raw, supplied := body["published"]; supplied {
		published, ok := workflowPublished(raw, draft.Revision)
		if !ok || len(body) != 3 {
			return draft, records.ErrInvalid
		}
		draft.ExpectedPublished = &published
	} else if len(body) != 2 {
		return draft, records.ErrInvalid
	}
	for _, field := range []string{"label", "object", "scope", "start", "nodes"} {
		if definition[field] == nil {
			return draft, records.ErrInvalid
		}
	}
	raw, err := json.Marshal(definition)
	if err != nil || jsonv2.Unmarshal(raw, &draft.Definition, jsonv2.RejectUnknownMembers(true), jsonv2.WithUnmarshalers(workflowMembers)) != nil {
		return draft, records.ErrInvalid
	}
	return draft, checkWorkflowMembers(definition, draft.Definition)
}

func archiveVersion(q url.Values) (int64, error) {
	version, err := strconv.ParseInt(q.Get("version"), 10, 64)
	if len(q) != 1 || len(q["version"]) != 1 || err != nil || version < 1 || version > records.MaxSafeInteger {
		return 0, records.ErrInvalid
	}
	return version, nil
}
