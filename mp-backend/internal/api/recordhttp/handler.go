// Package recordhttp implements the record exchange used by two authenticated HTTP transports.
// Browser cookies, integration keys, CSRF, routing errors and error envelopes belong to their adapters.
package recordhttp

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

type Handler struct {
	Drafts     DraftService
	Repository records.Repository
	Snapshot   func() *metadata.Catalog
}
type Route struct {
	relatedFields                    []string
	images                           records.ImageOptions
	returnRepresentation             bool
	workflow                         bool
	presentation                     bool
	operation, commentID             string
	Object, ID, Field, Methods       string
	Target                           records.Ref
	draft, saveDraft                 bool
	views, viewPreferences           bool
	shareView                        bool
	query, search, functions, schema bool
}

// IntegrationOnly excludes commands that require an API key from the browser router.
func (r Route) IntegrationOnly() bool {
	return r.operation == "upsert" || r.workflow && r.operation == "webhook"
}

// BrowserOnly excludes operations that require an interactive session from the integration API.
func (r Route) BrowserOnly() bool {
	if strings.HasPrefix(r.operation, "outgoing_") || r.shareView || r.operation == "trash_summary" || strings.HasPrefix(r.operation, "task_") || strings.HasPrefix(r.operation, "planning_") {
		return true
	}
	if r.workflow {
		switch r.operation {
		case "managed_actions", "managed_action", "workflow_draft", "workflow_drafts", "workflow_http_origins", "workflow_runs", "workflow_publish", "workflow_inbox", "workflow_monitor", "workflow_task_cancel", "answer", "observe_record":
			return true
		}
	}
	return r.operation == "validate" || r.operation == "delta" || r.operation == "layout" || r.presentation || r.draft || r.operation == "attachment-tree" || r.operation == "conflicts" || r.operation == "resolve"
}

// Action identifies the rejected request without exposing a path or any values.
// The same record operation has the same name on both transports.
func (r Route) Action(method string) string {
	switch {
	case r.operation != "":
		return r.operation
	case r.saveDraft:
		return "save_draft"
	case r.draft:
		return "draft_" + strings.ToLower(method)
	case r.query:
		return "query"
	case r.search:
		return "search"
	case r.schema:
		return "schema"
	case r.functions:
		return "functions"
	case r.views || r.viewPreferences:
		return "views"
	case method == "GET":
		return "read"
	case method == "POST":
		return "create"
	case method == "DELETE" && r.Field == "":
		return "delete"
	default:
		return "update"
	}
}

var fieldKey = regexp.MustCompile(`^[a-z][A-Za-z0-9]{0,127}$`)

func Match(path string) (Route, bool) {
	if op, ok := strings.CutPrefix(path, "/planning/"); ok {
		return matchPlanning(op)
	}
	if op, ok := strings.CutPrefix(path, "/tasks/"); ok {
		return matchTasks(op)
	}
	if op, ok := strings.CutPrefix(path, "/presentation/"); ok {
		switch op {
		case "kanban", "calendar", "analytics", "kanban/move", "calendar/move":
			return Route{Methods: "POST", operation: op, presentation: true}, true
		default:
			return Route{}, false
		}
	}
	if path == "/records" {
		return Route{Methods: "GET", operation: "catalog"}, true
	}
	if path == "/trash" {
		return Route{Methods: "GET", operation: "trash_summary"}, true
	}
	if path == "/expressions/functions" {
		return Route{Methods: "GET", functions: true}, true
	}
	if path == "/search" {
		return Route{Methods: "POST", search: true}, true
	}
	var route Route
	remainder, ok := strings.CutPrefix(path, "/records/")
	if !ok {
		if strings.HasPrefix(path, "/admin/outgoing") {
			return matchOutgoing(path)
		}
		return matchWorkflow(path)
	}
	parts := strings.Split(remainder, "/")
	if !metadata.ValidObjectKey(parts[0]) {
		return route, false
	}
	route.Object = parts[0]
	switch {
	case len(parts) == 3 && records.ValidID(parts[1]) && parts[2] == "view":
		route.workflow, route.operation, route.ID, route.Methods = true, "observe_record", parts[1], "POST"
	case len(parts) == 3 && records.ValidID(parts[1]) && parts[2] == "validate":
		route.operation, route.ID, route.Methods = "validate", parts[1], "POST"
	case len(parts) == 4 && parts[1] == "drafts" && records.ValidID(parts[2]) && parts[3] == "validate":
		route.draft, route.operation, route.ID, route.Methods = true, "validate", parts[2], "POST"
	case len(parts) == 5 && records.ValidID(parts[1]) && parts[2] == "relations" && fieldKey.MatchString(parts[3]) && (parts[4] == "validate" || parts[4] == "delta"):
		route.operation, route.ID, route.Field, route.Methods = parts[4], parts[1], parts[3], "POST"
	case len(parts) == 3 && parts[1] == "layouts" && fieldKey.MatchString(parts[2]):
		route.Field, route.operation, route.Methods = parts[2], "layout", "GET, PUT, DELETE"
	case len(parts) >= 2 && parts[1] == "views":
		return matchViews(route, parts)
	case len(parts) == 1:
		route.Methods = "GET, POST"
	case len(parts) == 2 && parts[1] == "schema":
		route.Methods, route.schema = "GET", true
	case len(parts) == 2 && parts[1] == "query":
		route.Methods, route.query = "POST", true
	case len(parts) == 2 && parts[1] == "drafts":
		route.Methods = "POST"
		route.draft = true
	case (len(parts) == 3 || len(parts) == 4 && parts[3] == "save") && parts[1] == "drafts" && records.ValidID(parts[2]):
		route.ID, route.draft = parts[2], true
		route.Methods = "GET, PATCH, DELETE"
		if len(parts) == 4 {
			route.Methods, route.saveDraft = "POST", true
		}
	case len(parts) == 2 && records.ValidID(parts[1]):
		route.ID = parts[1]
		route.Methods = "GET, PATCH, DELETE"
	case len(parts) == 4 && records.ValidID(parts[1]) && parts[2] == "relations" && fieldKey.MatchString(parts[3]):
		route.ID, route.Field, route.Methods = parts[1], parts[3], "GET, PUT, DELETE"
	case len(parts) == 6 && records.ValidID(parts[1]) && parts[2] == "relations" && fieldKey.MatchString(parts[3]) && metadata.ValidObjectKey(parts[4]) && records.ValidID(parts[5]):
		route.ID, route.Field, route.Methods = parts[1], parts[3], "PUT, DELETE"
		route.Target = records.Ref{Object: parts[4], ID: parts[5]}
	default:
		return matchOperations(route, parts)
	}
	return route, true
}

type Result struct {
	Status int
	Body   any
}
type page struct {
	Items  []records.Row `json:"items"`
	Limit  int           `json:"limit"`
	Offset int           `json:"offset"`
}

// LogDiagnostic isolates failures of the configured output writer from the
// response. Do not try to report a failed logger through the same sink.
func LogDiagnostic(logger *log.Logger, format string, args ...any) {
	defer func() { _ = recover() }()
	logger.Printf(format, args...)
}

// A generated correlation ID groups multiple failures without logging the
// request path, row IDs, submitted values, private messages or SQL diagnostics.
func logValidation(logger *log.Logger, method string, route Route, revision string, failure error) string {
	issues := records.ValidationIssues(failure)
	var denied *records.RuleAccessError
	if errors.As(failure, &denied) {
		issues = append(issues, records.FieldError{Object: denied.Object, Field: denied.Field, Code: "inaccessible_input"})
	}
	if len(issues) == 0 {
		var input *workflows.Issue
		if errors.As(failure, &input) || errors.Is(failure, records.ErrInvalid) && strings.HasPrefix(route.operation, "outgoing_") {
			id := records.NewID()
			LogDiagnostic(logger, "workflow validation: request=%s method=%s action=%s", id, method, route.Action(method))
			return id
		}
		return ""
	}
	request := records.NewID()
	var details strings.Builder
	for _, issue := range issues[:min(16, len(issues))] {
		object := issue.Object
		if !metadata.ValidObjectKey(object) {
			object = route.Object
		}
		if issue.Code == "unknown_attribute" || !fieldKey.MatchString(issue.Field) {
			issue.Field = ""
		}
		reason := issue.DiagnosticCode
		if reason == "" {
			reason = issue.Code
		}
		fmt.Fprintf(&details, " object=%q field=%q reason=%q", object, issue.Field, reason)
	}
	LogDiagnostic(logger, "record validation: request=%s method=%s action=%s revision=%s reasons=%d%s", request, method, route.Action(method), revision, len(issues), details.String())
	return request
}

func (h *Handler) Execute(w http.ResponseWriter, r *http.Request, p iam.Principal, route Route) (result Result, failure error) {
	defer func() {
		if failure == nil || h == nil {
			return
		}
		var revision string
		if h.Snapshot != nil {
			if c := h.Snapshot(); c != nil {
				revision = c.Digest()
			}
		}
		if id := logValidation(log.Default(), r.Method, route, revision, failure); id != "" && w != nil && errors.Is(failure, records.ErrInvalid) {
			w.Header().Set(EventHeader, id)
		}
	}()
	if h == nil {
		return Result{}, records.ErrUnavailable
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return Result{}, records.ErrInvalid
	}
	if route.operation == "validate" || route.operation == "delta" {
		if len(q) != 0 || p.KeyID != "" {
			return Result{}, records.ErrInvalid
		}
		return h.validateOrEdit(w, r, p, route)
	}
	if route.schema || route.draft && !route.saveDraft && r.Method != http.MethodDelete {
		route.relatedFields, err = takeRelatedFields(q)
		if err != nil {
			return Result{}, err
		}
	}
	_, supportsLayouts := h.Repository.(records.LayoutRepository)
	if route.operation == "layout" || (route.schema && p.KeyID == "" && supportsLayouts) {
		return h.serveEditor(w, r, p, route, q)
	}
	if op, ok := strings.CutPrefix(route.operation, "planning_"); ok {
		return h.executePlanning(w, r, p, op)
	}
	if strings.HasPrefix(route.operation, "task_") {
		return h.executeTask(w, r, p, route.operation)
	}
	if strings.HasPrefix(route.operation, "outgoing_") {
		return h.executeOutgoing(w, r, p, route, q)
	}
	if route.workflow {
		return h.executeWorkflow(w, r, p, route, q)
	}
	if route.presentation {
		return h.executePresentation(w, r, p, route.operation)
	}
	if route.operation != "" {
		return h.recordOperation(w, r, p, route, q)
	}
	if route.views {
		return h.executeViews(w, r, p, route, q)
	}
	if route.schema {
		if len(q) != 0 || len(r.Header.Values("Idempotency-Key")) != 0 || !emptyBody(r) {
			return Result{}, records.ErrInvalid
		}
		repo, ok := h.Repository.(records.SchemaRepository)
		if !ok {
			return Result{}, records.ErrUnavailable
		}
		view, err := repo.RecordSchema(r.Context(), p, route.Object, route.relatedFields...)
		return Result{http.StatusOK, view}, err
	}
	if route.functions {
		// The registry contains only built-in signatures. No object or row
		// participates in this read, so there is no object ACL to evaluate.
		if p.KeyID != "" && !slices.Contains(p.KeyScopes, iam.RecordReadScope) {
			return Result{}, records.ErrForbidden
		}
		if len(q) != 0 || len(r.Header.Values("Idempotency-Key")) != 0 || !emptyBody(r) {
			return Result{}, records.ErrInvalid
		}
		return Result{http.StatusOK, struct {
			Functions []expressions.Function `json:"functions"`
		}{expressions.Functions()}}, nil
	}
	if route.query || route.search {
		if len(q) != 0 || len(r.Header.Values("Idempotency-Key")) != 0 {
			return Result{}, records.ErrInvalid
		}
		return h.executeQuery(w, r, p, route)
	}
	if route.draft {
		return h.executeDraft(w, r, p, route, q)
	}
	if h.Repository == nil {
		return Result{}, records.ErrUnavailable
	}
	if (route.Target.ID != "" || r.Method == "DELETE") && !emptyBody(r) {
		return Result{}, records.ErrInvalid
	}
	if route.ID == "" && r.Method == "GET" {
		options, err := listOptions(q)
		if err != nil {
			return Result{}, err
		}
		rows, e := h.Repository.List(r.Context(), p, route.Object, options)
		if rows == nil {
			rows = []records.Row{}
		}
		return Result{200, page{rows, options.Limit, options.Offset}}, e
	}
	var version int64
	if r.Method == "DELETE" || route.Target.ID != "" {
		if !onlyQuery(q, "version") {
			return Result{}, records.ErrInvalid
		}
		var ok bool
		version, ok = number(q, "version", 0, 1, 1<<63-1)
		if !ok || version == 0 {
			return Result{}, records.ErrInvalid
		}
		if r.Method == http.MethodDelete && route.Target.ID != "" && prefersReturn(r.Header, "representation") {
			route.returnRepresentation = true
			// The receipt stores the status and JSON body only. Confirm the
			// preference on both the original success and a matching replay.
			defer func() {
				if failure != nil || result.Status != http.StatusOK {
					return
				}
				w.Header().Set("Preference-Applied", "return=representation")
				if p.KeyID == "" {
					w.Header().Add("Access-Control-Expose-Headers", "Preference-Applied")
				}
			}()
		}
	} else if r.Method == http.MethodGet {
		if route.Field == "" {
			route.relatedFields, err = takeRelatedFields(q)
			if err != nil {
				return Result{}, err
			}
		}
		route.images, err = imageOptions(q)
		if err != nil {
			return Result{}, err
		}
	} else if len(q) != 0 {
		return Result{}, records.ErrInvalid
	}
	var cmd records.Change
	if r.Method == "POST" || r.Method == "PATCH" || r.Method == "PUT" && route.Target.ID == "" {
		cmd, err = readChange(w, r, route, p.KeyID == "")
		if err != nil {
			return Result{}, err
		}
	}
	keys := r.Header.Values("Idempotency-Key")
	if r.Method == "GET" || len(keys) == 0 {
		return h.dispatch(r.Context(), p, route, r.Method, version, cmd)
	}
	if len(keys) != 1 || !records.ValidReplayKey(keys[0]) {
		return Result{}, records.ErrInvalid
	}
	// Marshal the decoded command so whitespace and JSON object member order do
	// not distinguish retries. The normalized path includes the draft/target
	// endpoint, and the query version is distinct from a missing version.
	// Omit the default response mode to preserve existing receipt fingerprints.
	request, err := json.Marshal(struct {
		Method, Path         string
		Version              int64
		Change               records.Change
		ReturnRepresentation bool `json:",omitempty"`
	}{r.Method, r.URL.Path, version, cmd, route.returnRepresentation})
	if err != nil {
		return Result{}, err
	}
	replay := records.ReplayCommand{
		Key: keys[0], Object: route.Object, Action: route.Action(r.Method),
		ReadRequired: r.Method != "DELETE" || route.Field != "",
		Fingerprint:  sha256.Sum256(request),
	}
	// A browser retry can accept proof of completion without a now-private row.
	// This fallback preference does not change the submitted command.
	replay.MinimalPatchReceipt = p.KeyID == "" && r.Method == http.MethodPatch && route.ID != "" && route.Field == "" && prefersReturn(r.Header, "minimal")
	result, failure = h.executeReplay(r.Context(), p, replay, func(pinned *Handler) (Result, error) {
		return pinned.dispatch(r.Context(), p, route, r.Method, version, cmd)
	})
	if replay.MinimalPatchReceipt && failure == nil && result.Status == http.StatusNoContent {
		w.Header().Set("Preference-Applied", "return=minimal")
	}
	return result, failure
}

func (h *Handler) executeReplay(ctx context.Context, p iam.Principal, replay records.ReplayCommand, perform func(*Handler) (Result, error)) (Result, error) {
	repo, ok := h.Repository.(records.ReplayRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	out, err := repo.Replay(ctx, p, replay, func(tx records.Repository, catalog *metadata.Catalog) (records.MutationResponse, error) {
		pinned := Handler{Repository: tx, Snapshot: func() *metadata.Catalog { return catalog }}
		result, err := perform(&pinned)
		if err != nil {
			return records.MutationResponse{}, err
		}
		response := records.MutationResponse{Status: result.Status}
		if result.Body != nil {
			response.Body, err = json.Marshal(result.Body)
		}
		return response, err
	})
	if err != nil {
		return Result{}, err
	}
	if len(out.Body) == 0 {
		return Result{Status: out.Status}, nil
	}
	return Result{out.Status, out.Body}, nil
}

func (h *Handler) dispatch(ctx context.Context, p iam.Principal, route Route, method string, version int64, cmd records.Change) (Result, error) {
	if route.Field != "" {
		return h.relation(ctx, method, p, route, version, cmd)
	}
	switch method {
	case "GET":
		v, e := h.Repository.GetWithImages(ctx, p, route.Object, route.ID, route.images, route.relatedFields...)
		return Result{200, v}, e
	case "POST":
		v, e := h.Repository.Create(ctx, p, route.Object, cmd)
		return Result{201, v}, e
	case "PATCH":
		v, e := h.Repository.Update(ctx, p, route.Object, route.ID, cmd)
		return Result{200, v}, e
	case "DELETE":
		return Result{204, nil}, h.Repository.Delete(ctx, p, route.Object, route.ID, version)
	}
	return Result{}, records.ErrInvalid
}
func (h *Handler) relation(ctx context.Context, method string, p iam.Principal, path Route, version int64, cmd records.Change) (Result, error) {
	if h.Snapshot == nil {
		return Result{}, records.ErrUnavailable
	}
	c := h.Snapshot()
	if c == nil {
		return Result{}, records.ErrUnavailable
	}
	_, ft, ok := c.RecordField(path.Object, path.Field)
	if !ok || ft.Relation == "" {
		return Result{}, records.ErrNotFound
	}
	if !records.ReadableField(c, p, path.Object, path.Field) {
		return Result{}, records.ErrForbidden
	}
	keys := map[string]bool{}
	empty := map[string]any{}
	switch ft.Relation {
	case "many", "parents":
		keys[path.Field] = true
		empty[path.Field] = []any{}
	default:
		for _, a := range ft.Attributes {
			key := path.Field + a.Suffix
			keys[key] = true
			if a.Storage != "derived" {
				empty[key] = nil
			}
		}
	}
	var row records.Row
	var err error
	switch method {
	case "GET":
		row, err = h.Repository.GetWithImages(ctx, p, path.Object, path.ID, path.images)
	case "PUT", "DELETE":
		if path.Target.ID != "" {
			row, err = h.Repository.ChangeLink(ctx, p, path.Object, path.ID, path.Field, path.Target, method == "PUT", version)
			break
		}
		if method == "DELETE" {
			cmd = records.Change{Version: version, Values: empty}
		} else {
			if len(cmd.Values) == 0 || len(cmd.Related) != 0 {
				return Result{}, records.ErrInvalid
			}
			for k := range cmd.Values {
				if !keys[k] {
					return Result{}, records.ErrInvalid
				}
			}
		}
		row, err = h.Repository.Update(ctx, p, path.Object, path.ID, cmd)
	default:
		return Result{}, records.ErrInvalid
	}
	if err != nil {
		return Result{}, err
	}
	if method == "DELETE" && !path.returnRepresentation {
		return Result{204, nil}, nil
	}
	values := map[string]any{}
	for k := range keys {
		if v, exists := row.Values[k]; exists {
			values[k] = v
		}
	}
	if method == "GET" && len(values) == 0 {
		return Result{}, records.ErrForbidden
	}
	if hint, ok := row.RelationAccess[path.Field]; ok && len(values) != 0 {
		row.RelationAccess = map[string]records.RelationAccess{path.Field: hint}
	} else {
		row.RelationAccess = nil
	}
	row.Avatar, row.Cover = nil, nil
	row.Warnings = nil
	row.Values = values
	return Result{200, row}, nil
}

// A body on a command with no payload might contain ignored changes.
func emptyBody(r *http.Request) bool {
	if r.Body == nil {
		return true
	}
	var b [1]byte
	n, err := io.ReadFull(r.Body, b[:])
	return n == 0 && errors.Is(err, io.EOF)
}

func paginationInt(q url.Values, key string, fallback int) (int, bool) {
	values, found := q[key]
	if !found {
		return fallback, true
	}
	if len(values) != 1 {
		return 0, false
	}
	n, err := strconv.Atoi(values[0])
	return n, err == nil && values[0] == strconv.Itoa(n)
}

func recordPagination(q url.Values) (limit, offset int, valid bool) {
	limit, validLimit := paginationInt(q, "limit", records.DefaultPageSize)
	offset, validOffset := paginationInt(q, "offset", 0)
	return limit, offset, validLimit && validOffset && limit >= 1 && limit <= records.MaxRequestRecords && offset >= 0 && offset <= 1<<31-1
}

func listOptions(q url.Values) (records.ListOptions, error) {
	limit, offset, valid := recordPagination(q)
	if !valid {
		return records.ListOptions{}, records.ErrInvalid
	}
	q.Del("limit")
	q.Del("offset")
	images, err := imageOptions(q)
	if err != nil {
		return records.ListOptions{}, err
	}
	return records.ListOptions{Limit: limit, Offset: offset, ImageOptions: images}, nil
}

func takeRelatedFields(q url.Values) ([]string, error) {
	values, present := q["relatedFields"]
	if !present {
		return nil, nil
	}
	if len(values) != 1 {
		return nil, records.ErrInvalid
	}
	paths := strings.Split(values[0], ",")
	if !records.ValidRelatedFields(paths) {
		return nil, records.ErrInvalid
	}
	q.Del("relatedFields")
	return paths, nil
}

func imageOptions(q url.Values) (records.ImageOptions, error) {
	var options records.ImageOptions
	if !onlyQuery(q, "includeAvatar", "includeCover") {
		return options, records.ErrInvalid
	}
	for _, key := range []string{"includeAvatar", "includeCover"} {
		values, set := q[key]
		if !set {
			continue
		}
		if len(values) != 1 || values[0] != "true" && values[0] != "false" {
			return records.ImageOptions{}, records.ErrInvalid
		}
		enabled := values[0] == "true"
		if key == "includeAvatar" {
			options.IncludeAvatar = &enabled
		} else {
			options.IncludeCover = enabled
		}
	}
	return options, nil
}

func number(q url.Values, key string, fallback, min, max int64) (int64, bool) {
	s, found := q[key]
	if !found {
		return fallback, true
	}
	if len(s) != 1 {
		return 0, false
	}
	v, err := strconv.ParseInt(s[0], 10, 64)
	return v, err == nil && s[0] == strconv.FormatInt(v, 10) && v >= min && v <= max
}
func onlyQuery(q url.Values, keys ...string) bool {
	for k := range q {
		found := false
		for _, a := range keys {
			if a == k {
				found = true
			}
		}
		if !found {
			return false
		}
	}
	return true
}

type Problem struct {
	Workflow       *workflows.Issue
	workflowIssues []*workflows.Issue
	Status         int
	Code, Message  string
	Issues         []records.FieldError
}

func Failure(err error) Problem {
	var issue *workflows.Issue
	switch {
	case errors.As(err, &issue):
		problem := Problem{Status: 400, Code: "INVALID_RECORD", Message: "Invalid workflow input.", Workflow: issue}
		problem.workflowIssues = diagnostics.Collect[*workflows.Issue](err)
		return problem
	case errors.Is(err, workflows.ErrHTTPRecordTooLarge):
		return Problem{Status: 413, Code: "HTTP_RECORD_TOO_LARGE", Message: "The record exceeds the HTTP request size limit. Select fewer fields."}
	case errors.Is(err, records.ErrQueryTooLarge):
		return Problem{Status: 413, Code: "QUERY_ROW_TOO_LARGE", Message: "The query result exceeds a size limit."}
	case errors.Is(err, errTooLarge):
		return Problem{Status: 413, Code: "REQUEST_TOO_LARGE", Message: "Record request exceeds the size limit."}
	case errors.Is(err, errMedia):
		return Problem{Status: 415, Code: "UNSUPPORTED_MEDIA_TYPE", Message: "Content-Type must be application/json."}
	case errors.Is(err, records.ErrInvalid):
		details := records.ValidationIssues(err)
		message := "Invalid record or relation values."
		if len(details) > 0 {
			message = details[0].Error()
		}
		code := "INVALID_RECORD"
		for _, issue := range details {
			if issue.Code == "required" || issue.Code == "invalid_when" || issue.Code == "invalid_value" {
				code = "VALIDATION_FAILED"
				break
			}
		}
		return Problem{Status: 400, Code: code, Message: message, Issues: details}
	case errors.Is(err, records.ErrForbidden):
		return Problem{Status: 403, Code: "RECORD_FORBIDDEN", Message: "Access to this record operation is forbidden."}
	case errors.Is(err, records.ErrNotFound):
		return Problem{Status: 404, Code: "RECORD_NOT_FOUND", Message: "Record or relation not found."}
	case errors.Is(err, pipelines.ErrModelRevision):
		return Problem{Status: 409, Code: "PIPELINE_MODEL_CONFLICT", Message: "The pipeline model has changed."}
	case errors.Is(err, pipelines.ErrWIP):
		return Problem{Status: 409, Code: "PIPELINE_CAPACITY", Message: "The pipeline has reached its work in progress limit."}
	case errors.Is(err, records.ErrVersionConflict):
		return Problem{Status: 409, Code: "RECORD_VERSION_CONFLICT", Message: "The record version has changed."}
	case errors.Is(err, records.ErrReplayKeyConflict):
		return Problem{Status: 409, Code: "IDEMPOTENCY_KEY_CONFLICT", Message: "The idempotency key belongs to a different command."}
	case errors.Is(err, records.ErrRestoreUnique):
		return Problem{Status: 409, Code: "RECORD_RESTORE_UNIQUE_CONFLICT", Message: "A unique value would be duplicated by this restoration."}
	case errors.Is(err, records.ErrCascadeLimit):
		return Problem{Status: 409, Code: "CASCADE_LIMIT", Message: "More than 2048 records would change. Split the operation."}
	case errors.Is(err, records.ErrInUse):
		return Problem{Status: 409, Code: "RECORD_IN_USE", Message: "The record still has required dependencies."}
	case errors.Is(err, planning.ErrOutsideHours):
		return Problem{Status: 409, Code: "BOOKING_OUTSIDE_HOURS", Message: "The interval falls outside working hours."}
	case errors.Is(err, planning.ErrBusy):
		return Problem{Status: 409, Code: "BOOKING_BUSY", Message: "The selected resources are busy."}
	case errors.Is(err, records.ErrConflict):
		return Problem{Status: 409, Code: "RECORD_CONFLICT", Message: "The record identity or concurrent operation conflicts with existing data."}
	default:
		return Problem{Status: 503, Code: "RECORDS_UNAVAILABLE", Message: "Record storage is unavailable."}
	}
}
