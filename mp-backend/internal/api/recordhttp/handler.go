// Package recordhttp implements the record exchange used by two authenticated HTTP transports.
// Browser cookies, integration keys, CSRF, routing errors and error envelopes belong to their adapters.
package recordhttp

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type Handler struct {
	Repository records.Repository
	Snapshot   func() *metadata.Catalog
}
type Route struct {
	Object, ID, Field, Methods string
	Target                     records.Ref
	draft                      bool
}

var fieldKey = regexp.MustCompile(`^[a-z][A-Za-z0-9]{0,127}$`)

func Match(path string) (Route, bool) {
	var route Route
	remainder, ok := strings.CutPrefix(path, "/records/")
	if !ok {
		return route, false
	}
	parts := strings.Split(remainder, "/")
	if !metadata.ValidObjectKey(parts[0]) {
		return route, false
	}
	route.Object = parts[0]
	switch {
	case len(parts) == 1:
		route.Methods = "GET, POST"
	case len(parts) == 2 && parts[1] == "drafts":
		route.Methods = "POST"
		route.draft = true
	case len(parts) == 2 && records.ValidID(parts[1]):
		route.ID = parts[1]
		route.Methods = "GET, PATCH, DELETE"
	case len(parts) == 4 && records.ValidID(parts[1]) && parts[2] == "relations" && fieldKey.MatchString(parts[3]):
		route.ID, route.Field, route.Methods = parts[1], parts[3], "GET, PUT, DELETE"
	case len(parts) == 6 && records.ValidID(parts[1]) && parts[2] == "relations" && fieldKey.MatchString(parts[3]) && metadata.ValidObjectKey(parts[4]) && records.ValidID(parts[5]):
		route.ID, route.Field, route.Methods = parts[1], parts[3], "PUT, DELETE"
		route.Target = records.Ref{Object: parts[4], ID: parts[5]}
	default:
		return Route{}, false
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

func (h *Handler) Execute(w http.ResponseWriter, r *http.Request, p iam.Principal, route Route) (Result, error) {
	if h == nil || h.Repository == nil {
		return Result{}, records.ErrUnavailable
	}
	if (route.draft || route.Target.ID != "" || r.Method == "DELETE") && r.Body != nil {
		// These commands have no representation in the body. Ignoring one could
		// acknowledge a graph or a change the caller believed had been submitted.
		var b [1]byte
		if n, err := io.ReadFull(r.Body, b[:]); n != 0 || !errors.Is(err, io.EOF) {
			return Result{}, records.ErrInvalid
		}
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return Result{}, records.ErrInvalid
	}
	if route.ID == "" && r.Method == "GET" {
		if !onlyQuery(q, "limit", "offset") {
			return Result{}, records.ErrInvalid
		}
		limit, ok := number(q, "limit", 50, 1, 100)
		if !ok {
			return Result{}, records.ErrInvalid
		}
		offset, ok := number(q, "offset", 0, 0, 1<<31-1)
		if !ok {
			return Result{}, records.ErrInvalid
		}
		rows, e := h.Repository.List(r.Context(), p, route.Object, int(limit), int(offset))
		if rows == nil {
			rows = []records.Row{}
		}
		return Result{200, page{rows, int(limit), int(offset)}}, e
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
	} else if len(q) != 0 {
		return Result{}, records.ErrInvalid
	}
	ctx := r.Context()
	if route.draft {
		id, e := h.Repository.Draft(ctx, p, route.Object)
		return Result{201, map[string]string{"id": id}}, e
	}
	if route.Field != "" {
		return h.relation(ctx, w, r, p, route, version)
	}
	switch r.Method {
	case "GET":
		v, e := h.Repository.Get(ctx, p, route.Object, route.ID)
		return Result{200, v}, e
	case "POST", "PATCH":
		create := r.Method == "POST"
		cmd, e := readChange(w, r, create)
		if e != nil {
			return Result{}, e
		}
		if create {
			v, e := h.Repository.Create(ctx, p, route.Object, cmd)
			return Result{201, v}, e
		}
		v, e := h.Repository.Update(ctx, p, route.Object, route.ID, cmd)
		return Result{200, v}, e
	case "DELETE":
		return Result{204, nil}, h.Repository.Delete(ctx, p, route.Object, route.ID, version)
	}
	return Result{}, records.ErrInvalid
}
func (h *Handler) relation(ctx context.Context, w http.ResponseWriter, r *http.Request, p iam.Principal, path Route, version int64) (Result, error) {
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
	switch r.Method {
	case "GET":
		row, err = h.Repository.Get(ctx, p, path.Object, path.ID)
	case "PUT", "DELETE":
		if path.Target.ID != "" {
			row, err = h.Repository.ChangeLink(ctx, p, path.Object, path.ID, path.Field, path.Target, r.Method == "PUT", version)
			break
		}
		cmd := records.Change{Version: version, Values: empty}
		if r.Method == "PUT" {
			cmd, err = readChange(w, r, false)
			if err != nil {
				return Result{}, err
			}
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
	if r.Method == "DELETE" {
		return Result{204, nil}, nil
	}
	values := map[string]any{}
	for k := range keys {
		if v, exists := row.Values[k]; exists {
			values[k] = v
		}
	}
	row.Values = values
	return Result{200, row}, nil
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
	Status        int
	Code, Message string
}

func Failure(err error) Problem {
	switch {
	case errors.Is(err, errTooLarge):
		return Problem{413, "REQUEST_TOO_LARGE", "Record request exceeds the size limit."}
	case errors.Is(err, errMedia):
		return Problem{415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json."}
	case errors.Is(err, records.ErrInvalid):
		var field *records.FieldError
		if errors.As(err, &field) {
			return Problem{400, "INVALID_RECORD", field.Error()}
		}
		return Problem{400, "INVALID_RECORD", "Invalid record or relation values."}
	case errors.Is(err, records.ErrForbidden):
		return Problem{403, "RECORD_FORBIDDEN", "Access to this record operation is forbidden."}
	case errors.Is(err, records.ErrNotFound):
		return Problem{404, "RECORD_NOT_FOUND", "Record or relation not found."}
	case errors.Is(err, records.ErrConflict):
		return Problem{409, "RECORD_CONFLICT", "Record version, identity or unique value conflicts with existing data."}
	default:
		return Problem{503, "RECORDS_UNAVAILABLE", "Record storage is unavailable."}
	}
}
