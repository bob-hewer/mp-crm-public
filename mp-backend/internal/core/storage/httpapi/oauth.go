package httpapi

import (
	"net/http"
	"net/url"
	"strings"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

func (a Admin) OAuthCallback(w http.ResponseWriter, r *http.Request, signedIn bool) {
	result := "failed"
	query, err := url.ParseQuery(r.URL.RawQuery)
	if signedIn && a.OAuth != nil && err == nil && len(query["state"]) == 1 && len(query["code"]) <= 1 && len(query["error"]) <= 1 {
		kind := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, storagePrefix+"oauth/"), "/callback")
		result = a.OAuth.Return(a.Session(r), kind, query.Get("state"), query.Get("code"), query.Get("error"))
	}
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Location", "/crm/storage-connections#oauth="+result)
	w.WriteHeader(http.StatusSeeOther)
}

func (a Admin) authorization(w http.ResponseWriter, r *http.Request, op string, authorized func(func(storage.Administration) error) error) {
	if r.URL.RawQuery != "" || a.OAuth == nil || a.Session == nil {
		a.Error(w, 400, "invalid_storage")
		return
	}
	if err := authorized(func(storage.Administration) error { return nil }); err != nil {
		a.storageError(w, err)
		return
	}
	session := a.Session(r)
	switch op {
	case "oauth":
		a.JSON(w, 200, a.OAuth.Available())
	case "start":
		var req struct{ Type, Name, ConnectionID string }
		if !a.input(w, r, &req, "invalid_storage", 2048, []string{"type"}, []string{"type", "name", "connectionId"}) {
			return
		}
		if len(req.Name) > 128 || req.ConnectionID != "" && !identity.Valid(req.ConnectionID) {
			a.Error(w, 400, "invalid_storage")
			return
		}
		target, err := a.OAuth.Start(session, req.Type, req.Name, req.ConnectionID)
		if err != nil {
			a.folderError(w, err)
			return
		}
		a.JSON(w, 200, map[string]string{"url": target})
	case "resume":
		var req struct{ ReturnID string }
		if !a.input(w, r, &req, "invalid_storage", 1024, []string{"returnId"}, []string{"returnId"}) {
			return
		}
		out, err := a.OAuth.Resume(r.Context(), session, req.ReturnID)
		if err != nil {
			a.folderError(w, err)
			return
		}
		a.JSON(w, 200, out)
	case "cancel", "save":
		var req struct {
			DraftID      string
			Name, Folder *string
		}
		required := []string{"draftId"}
		allowed := required
		if op == "save" {
			allowed = append(allowed, "name", "folder")
		}
		if !a.input(w, r, &req, "invalid_storage", 4096, required, allowed) {
			return
		}
		var err error
		switch {
		case op == "cancel":
			err = a.OAuth.Cancel(session, req.DraftID)
		case req.Name == nil && req.Folder == nil:
			err = a.OAuth.Save(r.Context(), session, req.DraftID, "", "", authorized)
		case req.Name != nil && strings.TrimSpace(*req.Name) != "" && req.Folder != nil:
			// A new connection requires an explicit folder selection.
			// The empty string selects the Yandex Disk root.
			err = a.OAuth.Save(r.Context(), session, req.DraftID, *req.Name, *req.Folder, authorized)
		default:
			a.Error(w, 400, "invalid_storage")
			return
		}
		if err != nil {
			a.folderError(w, err)
			return
		}
		w.WriteHeader(204)
	}
}
