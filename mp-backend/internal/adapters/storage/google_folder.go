package storageadapter

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"mpcrm/internal/core/storage"
)

const (
	googleTokenEndpoint = "https://oauth2.googleapis.com/token"
	driveFiles          = "https://www.googleapis.com/drive/v3/files"
	driveFolderFields   = "id,driveId,mimeType,trashed,capabilities(canListChildren)"
	driveFolderMIME     = "application/vnd.google-apps.folder"
)

// An empty Drive files.list response can mean a missing or inaccessible parent.
// Ask for the configured folder itself, including shared-drive metadata. The
// OAuth exchange and metadata read never follow redirects carrying credentials.
func googleFolderAccess(ctx context.Context, c storage.Config, transport http.RoundTripper) error {
	g, err := newGoogleClient(ctx, c, transport, "drive.metadata.readonly")
	if err != nil {
		return storage.ErrUnavailable
	}
	id := c.Options["root_folder_id"]
	doc, err := g.folder(ctx, id, driveFolderFields)
	if err != nil {
		return storage.ErrUnavailable
	}
	drive, _ := doc["driveId"].(string)
	if doc["id"] != id || drive == "" || !listableDriveFolder(doc) {
		return storage.ErrUnavailable
	}
	if c.Root == "" {
		return nil
	}
	for name := range strings.SplitSeq(c.Root, "/") {
		// Both identifiers and root components are strictly validated before use.
		filter := "'" + id + "' in parents and name = '" + name + "' and trashed = false and mimeType = '" + driveFolderMIME + "'"
		params := url.Values{"q": {filter}, "fields": {"nextPageToken,incompleteSearch,files(" + driveFolderFields + ")"}, "corpora": {"drive"}, "driveId": {drive}, "includeItemsFromAllDrives": {"true"}, "supportsAllDrives": {"true"}, "pageSize": {"2"}}
		id = ""
		for {
			page, err := g.get(ctx, driveFiles, params)
			if err != nil {
				return storage.ErrUnavailable
			}
			files, ok := page["files"].([]any)
			if !ok || page["incompleteSearch"] == true {
				return storage.ErrUnavailable
			}
			for _, entry := range files {
				folder, ok := entry.(map[string]any)
				if !ok || id != "" || folder["driveId"] != drive || !listableDriveFolder(folder) {
					return storage.ErrUnavailable
				}
				id, _ = folder["id"].(string)
				if !folderID.MatchString(id) {
					return storage.ErrUnavailable
				}
			}
			next, _ := page["nextPageToken"].(string)
			if next == "" {
				break
			}
			if next == params.Get("pageToken") {
				return storage.ErrUnavailable
			}
			params.Set("pageToken", next)
		}
		if id == "" {
			return storage.ErrUnavailable
		}
	}
	return nil
}

func listableDriveFolder(doc map[string]any) bool {
	caps, _ := doc["capabilities"].(map[string]any)
	return doc["mimeType"] == driveFolderMIME && doc["trashed"] == false && caps["canListChildren"] == true
}
