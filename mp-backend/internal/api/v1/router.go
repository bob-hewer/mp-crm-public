// Package v1 serves the stable HTTP API for integrations.
package v1

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/diagnostics"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage/httpapi"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

// APIKeys resolves a bearer credential to its owner and the key's restrictions.
type APIKeys interface {
	AuthenticateKey(context.Context, string) (iam.Principal, error)
}

type versionResponse struct {
	Version string `json:"version"`
}

type errorDetail struct {
	Diagnostic *diagnostics.Event   `json:"diagnostic,omitempty"`
	Workflow   *workflows.Issue     `json:"issue,omitempty"`
	Action     string               `json:"action,omitempty"`
	Issues     []records.FieldError `json:"issues,omitempty"`
	Code       string               `json:"code"`
	Message    string               `json:"message"`
}

type errorResponse struct {
	Error errorDetail `json:"error"`
}

// NewRouter expects the mounting listener to strip the /api/v1 prefix.
func NewRouter(keys APIKeys) http.Handler { return NewRecordRouter(keys, nil) }
func NewRecordRouter(keys APIKeys, repo *recordhttp.Handler) http.Handler {
	return NewStorageRouter(keys, repo, httpapi.Public{})
}
func NewStorageRouter(keys APIKeys, repo *recordhttp.Handler, storage httpapi.Public) http.Handler {
	responses := httpapi.PublicResponses{JSON: writeJSON, Error: writeError, Unauthorized: unauthorized}
	version := requireKey(keys, func(w http.ResponseWriter, _ *http.Request, _ iam.Principal) {
		writeJSON(w, http.StatusOK, versionResponse{Version: "v1"})
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/openapi.json" || r.URL.Path == "/tags" {
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", http.MethodGet)
				writeError(w, 405, "METHOD_NOT_ALLOWED", "Method not allowed.")
				return
			}
			if r.URL.Path == "/tags" {
				requireKey(keys, serveTags(repo)).ServeHTTP(w, r)
			} else {
				requireKey(keys, serveOpenAPI(repo)).ServeHTTP(w, r)
			}
			return
		}
		if method, action, ok := storage.Match(r.URL.Path, responses); ok {
			if !slices.Contains(strings.Split(method, ", "), r.Method) {
				w.Header().Set("Allow", method)
				writeError(w, 405, "METHOD_NOT_ALLOWED", "Method not allowed.")
				return
			}
			requireKey(keys, action).ServeHTTP(w, r)
			return
		}
		if route, ok := recordhttp.Match(r.URL.Path); ok && repo != nil && !route.BrowserOnly() {
			if !slices.Contains(strings.Split(route.Methods, ", "), r.Method) {
				w.Header().Set("Allow", route.Methods)
				writeError(w, 405, "METHOD_NOT_ALLOWED", "Method not allowed.")
				return
			}
			requireKey(keys, func(w http.ResponseWriter, r *http.Request, p iam.Principal) {
				result, err := repo.Execute(w, r, p, route)
				if err != nil {
					writeRecordError(w, route.Action(r.Method), err)
					return
				}
				if result.WriteStream(w, r) {
					return
				}
				if result.Status == 204 {
					w.Header().Set("Cache-Control", "no-store")
					w.WriteHeader(204)
					return
				}
				writeJSON(w, result.Status, result.Body)
			}).ServeHTTP(w, r)
			return
		}
		switch {
		case r.URL.Path != "/":
			writeError(w, http.StatusNotFound, "NOT_FOUND", "Route not found.")
		case r.Method != http.MethodGet:
			w.Header().Set("Allow", http.MethodGet)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed.")
		default:
			version.ServeHTTP(w, r)
		}
	})
}

// RFC 6750 section 2.1 permits one or more spaces and a single b64token.
// A comma-joined pair of Authorization values cannot match this grammar.
var bearer = regexp.MustCompile(`^(?i:Bearer) +([A-Za-z0-9._~+/-]+=*)$`)

// Pass the entire IAM principal to the operation so domain services can apply
// both the owner's permissions and the key's scopes for protected data.
func requireKey(keys APIKeys, next func(http.ResponseWriter, *http.Request, iam.Principal)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		values := r.Header.Values("Authorization")
		if len(values) != 1 {
			unauthorized(w)
			return
		}
		token := bearer.FindStringSubmatch(strings.Trim(values[0], " \t"))
		if token == nil {
			unauthorized(w)
			return
		}
		if keys != nil {
			p, err := keys.AuthenticateKey(r.Context(), token[1])
			switch {
			case errors.Is(err, iam.ErrInvalidCredential):
				unauthorized(w)
				return
			case err == nil:
				if strings.TrimSpace(p.SubjectID) == "" || strings.TrimSpace(p.KeyID) == "" {
					unauthorized(w)
					return
				}
				next(w, r, p)
				return
			}
		}
		writeError(w, http.StatusServiceUnavailable, "AUTH_UNAVAILABLE", "API key authentication is unavailable.")
	})
}

func unauthorized(w http.ResponseWriter) {
	w.Header().Set("WWW-Authenticate", "Bearer")
	writeError(w, http.StatusUnauthorized, "UNAUTHORIZED", "A valid Bearer API key is required.")
}

func writeRecordError(w http.ResponseWriter, action string, err error) {
	if errors.Is(err, iam.ErrInvalidCredential) {
		unauthorized(w)
		return
	}
	problem := recordhttp.Failure(err)
	event := problem.Diagnostic(w.Header().Get(recordhttp.EventHeader), action)
	// Match integration discovery even for nested collection cells. Human
	// captions can describe internal processes that the key cannot inspect.
	if event != nil {
		for i := range event.Reasons {
			if event.Reasons[i].Target.Scope == "workflow" {
				event.Reasons[i].Label = ""
			}
		}
	}
	writeJSON(w, problem.Status, errorResponse{Error: errorDetail{Diagnostic: event, Action: action, Code: problem.Code, Message: problem.Message, Issues: problem.Issues, Workflow: problem.Workflow}})
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, errorResponse{Error: errorDetail{Code: code, Message: message}})
}

func writeJSON(w http.ResponseWriter, status int, dto any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(dto)
}
