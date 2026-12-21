package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

type AdminProvider interface {
	Prepare(context.Context, storage.Config) (storage.Config, error)
	WithSettingsAccess(context.Context, access.Principal, string, func(storage.Administration) error) error
}

// Admin keeps storage forms and operations independent from browser sessions,
// origin checks, JSON decoding limits and the browser's response envelope.
type Admin struct {
	OAuth             *storage.OAuthFlows
	Session           func(*http.Request) [32]byte
	Probe             func(context.Context, string) (bool, error)
	Status            func(context.Context, string) ([]storage.PurposeStatus, error)
	Folders           storage.FolderBrowser
	Provider          AdminProvider
	CanAccessResource func(context.Context, access.Principal, string, string, string) (bool, error)
	SettingsAction    func(string) string
	Decode            func(http.ResponseWriter, *http.Request, any, string, int64) bool
	JSON              func(http.ResponseWriter, int, any)
	Error             func(http.ResponseWriter, int, string)
}

const storagePrefix = "/admin/storage/"

type connectionView struct {
	OAuth bool   `json:"oauth,omitempty"`
	ID    string `json:"id"`
	Name  string `json:"name"`
	Type  string `json:"type"`
}

func publicConnection(c storage.Connection) connectionView {
	return connectionView{c.OAuth, c.ID, c.Name, c.Type}
}

type storageBinding struct {
	Purpose   string  `json:"purpose"`
	PrimaryID string  `json:"primaryId"`
	ReplicaID *string `json:"replicaId"`
}

func (a Admin) Match(path string) (string, func(http.ResponseWriter, *http.Request, access.Principal), bool) {
	rest, ok := strings.CutPrefix(path, storagePrefix)
	if !ok {
		return "", nil, false
	}
	parts := strings.Split(rest, "/")
	method := ""
	switch {
	case rest == "oauth":
		method = "GET"
	case rest == "oauth/start" || rest == "oauth/resume" || rest == "oauth/save" || rest == "oauth/cancel":
		method = "POST"
	case rest == "folders/list" || rest == "folders/create":
		method = "POST"
	case rest == "connections":
		method = "GET, POST"
	case rest == "assignments" || rest == "status":
		method = "GET"
	case len(parts) == 2 && parts[0] == "assignments" && storage.ValidPurpose(parts[1]):
		method = "PUT"
	case len(parts) == 2 && parts[0] == "connections" && (parts[1] == "local" || identity.Valid(parts[1])):
		method = "DELETE"
	case len(parts) == 3 && parts[0] == "connections" && (parts[1] == "local" || identity.Valid(parts[1])) && parts[2] == "status":
		method = "GET"
	case len(parts) == 3 && parts[0] == "connections" && identity.Valid(parts[1]) && parts[2] == "credentials":
		method = "PUT"
	default:
		return "", nil, false
	}
	return method, func(w http.ResponseWriter, r *http.Request, p access.Principal) { a.serve(w, r, p, parts) }, true
}

func (a Admin) serve(w http.ResponseWriter, r *http.Request, p access.Principal, parts []string) {
	if a.CanAccessResource == nil || a.SettingsAction == nil || a.Provider == nil {
		a.Error(w, 503, "storage_unavailable")
		return
	}
	action := a.SettingsAction(r.Method)
	allowed, err := a.CanAccessResource(r.Context(), p, "admin", "storage", action)
	if err != nil {
		a.Error(w, 503, "storage_unavailable")
		return
	}
	if !allowed {
		a.Error(w, 403, "storage_forbidden")
		return
	}
	ctx := r.Context()
	authorized := func(fn func(storage.Administration) error) error {
		return a.Provider.WithSettingsAccess(ctx, p, action, fn)
	}
	switch {
	case parts[0] == "oauth":
		a.authorization(w, r, parts[len(parts)-1], authorized)
	case parts[len(parts)-1] == "status":
		if r.URL.RawQuery != "" || r.ContentLength != 0 {
			a.Error(w, 400, "invalid_storage")
			return
		}
		// Release the authorization transaction before contacting providers.
		if err := authorized(func(storage.Administration) error { return nil }); err != nil {
			a.storageError(w, err)
			return
		}
		if parts[0] == "connections" {
			if a.Probe == nil {
				a.Error(w, 503, "storage_unavailable")
				return
			}
			reachable, err := a.Probe(ctx, parts[1])
			if err != nil {
				a.storageError(w, err)
				return
			}
			a.JSON(w, 200, struct {
				ID        string `json:"id"`
				Reachable bool   `json:"reachable"`
			}{parts[1], reachable})
			return
		}
		if a.Status == nil {
			a.Error(w, 503, "storage_unavailable")
			return
		}
		report, err := a.Status(ctx, "")
		if err != nil {
			a.storageError(w, err)
			return
		}
		a.JSON(w, 200, report)
	case parts[0] == "folders":
		a.folderSetup(w, r, parts[1], authorized)
	case parts[0] == "connections" && r.Method == "GET":
		var values []storage.Connection
		err := authorized(func(admin storage.Administration) error {
			var err error
			values, err = admin.ListConnections(ctx)
			return err
		})
		if err != nil {
			a.storageError(w, err)
			return
		}
		list := make([]connectionView, 0, len(values))
		for _, c := range values {
			list = append(list, publicConnection(c))
		}
		a.JSON(w, 200, list)
	case r.Method == "POST":
		var req struct {
			Name string `json:"name"`
			storage.Config
		}
		if !a.input(w, r, &req, "invalid_connection", 64<<10, []string{"name", "type"}, []string{"name", "type", "root", "options"}) {
			return
		}
		cfg, ok := a.prepareConnection(w, r, req.Config)
		if !ok {
			return
		}
		var c storage.Connection
		err := authorized(func(admin storage.Administration) error {
			var err error
			c, err = admin.CreateConnection(ctx, req.Name, cfg)
			return err
		})
		if err != nil {
			a.storageError(w, err)
			return
		}
		a.JSON(w, 201, publicConnection(c))
	case r.Method == "DELETE":
		if err := authorized(func(admin storage.Administration) error { return admin.DeleteConnection(ctx, parts[1]) }); err != nil {
			a.storageError(w, err)
			return
		}
		w.WriteHeader(204)
	case parts[0] == "connections":
		var cfg storage.Config
		if !a.input(w, r, &cfg, "invalid_connection", 64<<10, []string{"type"}, []string{"type", "root", "options"}) {
			return
		}
		prepared, ok := a.prepareConnection(w, r, cfg)
		if !ok {
			return
		}
		if err := authorized(func(admin storage.Administration) error { return admin.RotateConnection(ctx, parts[1], prepared) }); err != nil {
			a.storageError(w, err)
			return
		}
		w.WriteHeader(204)
	case r.Method == "GET":
		var values []storage.Assignment
		err := authorized(func(admin storage.Administration) error {
			var err error
			values, err = admin.ListAssignments(ctx)
			return err
		})
		if err != nil {
			a.storageError(w, err)
			return
		}
		list := make([]storageBinding, 0, len(values))
		for _, assignment := range values {
			b := storageBinding{Purpose: assignment.Purpose, PrimaryID: assignment.PrimaryID}
			if assignment.ReplicaID != "" {
				b.ReplicaID = &assignment.ReplicaID
			}
			list = append(list, b)
		}
		a.JSON(w, 200, list)
	default:
		var req struct {
			PrimaryID string  `json:"primaryId"`
			ReplicaID *string `json:"replicaId"`
		}
		if !a.input(w, r, &req, "invalid_assignment", 16<<10, []string{"primaryId", "replicaId"}, []string{"primaryId", "replicaId"}) {
			return
		}
		assignment := storage.Assignment{Purpose: parts[1], PrimaryID: req.PrimaryID}
		if req.ReplicaID != nil {
			if *req.ReplicaID == "" {
				a.Error(w, 400, "invalid_assignment")
				return
			}
			assignment.ReplicaID = *req.ReplicaID
		}
		if err := authorized(func(admin storage.Administration) error { return admin.SetAssignment(ctx, assignment) }); err != nil {
			a.storageError(w, err)
			return
		}
		w.WriteHeader(204)
	}
}

func (a Admin) storageError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, access.ErrForbidden):
		a.Error(w, 403, "storage_forbidden")
	case errors.Is(err, storage.ErrNotFound):
		a.Error(w, 404, "storage_not_found")
	case errors.Is(err, storage.ErrConflict):
		a.Error(w, 409, "storage_conflict")
	case errors.Is(err, storage.ErrInvalid):
		a.Error(w, 400, "invalid_storage")
	default:
		a.Error(w, 503, "storage_unavailable")
	}
}

func (a Admin) prepareConnection(w http.ResponseWriter, r *http.Request, c storage.Config) (storage.Config, bool) {
	prepared, err := a.Provider.Prepare(r.Context(), c)
	if err != nil {
		if errors.Is(err, storage.ErrUnavailable) {
			a.Error(w, 503, "provider_unavailable")
		} else {
			a.Error(w, 400, "invalid_connection")
		}
		return storage.Config{}, false
	}
	return prepared, true
}
