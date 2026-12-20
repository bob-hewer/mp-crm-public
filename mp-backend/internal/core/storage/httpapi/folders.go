package httpapi

import (
	"errors"
	"net/http"

	"mpcrm/internal/core/storage"
)

// Folder setup accepts only unsaved credentials. Browsing does not load or
// alter a connection, and creating a folder does not assign it to a purpose.
func (a Admin) folderSetup(w http.ResponseWriter, r *http.Request, op string, authorized func(func(storage.Administration) error) error) {
	if r.URL.RawQuery != "" {
		a.Error(w, 400, "invalid_folder")
		return
	}
	var req struct {
		DraftID *string            `json:"draftId"`
		Type    *string            `json:"type"`
		Options map[string]*string `json:"options"`
		Parent  string             `json:"parent"`
		Name    string             `json:"name"`
		Cursor  string             `json:"cursor"`
	}
	required := []string{}
	allowed := []string{"type", "options", "parent", "draftId"}
	if op == "list" {
		allowed = append(allowed, "cursor")
	} else {
		allowed = append(allowed, "name")
		required = append(required, "name")
	}
	if !a.input(w, r, &req, "invalid_folder", 64<<10, required, allowed) {
		return
	}
	cfg := storage.Config{Options: make(map[string]string, len(req.Options))}
	for key, v := range req.Options {
		if v == nil {
			a.Error(w, 400, "invalid_folder")
			return
		}
		cfg.Options[key] = *v
	}
	// The transaction authenticates the current grant. Release its connection
	// before contacting an external provider, even for a slow or failed request.
	if err := authorized(func(storage.Administration) error { return nil }); err != nil {
		a.storageError(w, err)
		return
	}
	if req.DraftID != nil {
		if req.Type != nil || req.Options != nil || a.OAuth == nil || a.Session == nil {
			a.Error(w, 400, "invalid_folder")
			return
		}
		var err error
		cfg, err = a.OAuth.Draft(a.Session(r), *req.DraftID)
		if err != nil {
			a.storageError(w, err)
			return
		}
	} else if req.Type == nil || *req.Type == "" || req.Options == nil {
		a.Error(w, 400, "invalid_folder")
		return
	} else {
		cfg.Type = *req.Type
	}
	if a.Folders == nil {
		a.Error(w, 503, "storage_unavailable")
		return
	}
	ctx := r.Context()
	if op == "list" {
		page, err := a.Folders.ListFolders(ctx, cfg, req.Parent, req.Cursor)
		if err != nil {
			a.folderError(w, err)
			return
		}
		if page.Folders == nil {
			page.Folders = []storage.Folder{}
		}
		a.JSON(w, 200, page)
		return
	}
	folder, err := a.Folders.CreateFolder(ctx, cfg, req.Parent, req.Name)
	if err != nil {
		a.folderError(w, err)
		return
	}
	a.JSON(w, 201, folder)
}

func (a Admin) folderError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, storage.ErrProviderDenied):
		a.Error(w, 403, "provider_forbidden")
	case errors.Is(err, storage.ErrUnavailable):
		a.Error(w, 503, "provider_unavailable")
	default:
		a.storageError(w, err)
	}
}
