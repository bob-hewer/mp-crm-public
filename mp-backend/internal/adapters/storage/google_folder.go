package storageadapter

import (
	"context"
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
func (p *GoogleDrive) googleFolderAccess(ctx context.Context, c storage.Config) error {
	g, err := p.newGoogleClient(ctx, c, "drive.metadata.readonly")
	if err != nil {
		return storage.ErrUnavailable
	}
	id := c.Options["root_folder_id"]
	doc, err := g.folder(ctx, id, driveFolderFields)
	if err != nil {
		return storage.ErrUnavailable
	}
	drive, _ := doc["driveId"].(string)
	if doc["id"] != id || drive == "" && !c.OAuth || !listableDriveFolder(doc) {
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
			files, next, err := googlePage(page, "files", params.Get("pageToken"), 2)
			if err != nil {
				return err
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
			if next == "" {
				break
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

// Drive can return an empty page with a continuation token. Accept omitted
// items, but reject malformed pages so a partial lookup cannot prove uniqueness.
func googlePage(page map[string]any, key, cursor string, limit int) ([]any, string, error) {
	raw, present := page[key]
	items, ok := raw.([]any)
	if (present && !ok) || len(items) > limit || page["incompleteSearch"] == true {
		return nil, "", storage.ErrUnavailable
	}
	token, present := page["nextPageToken"]
	next, ok := token.(string)
	if present && (!ok || !validGoogleCursor(next) || (next != "" && next == cursor)) {
		return nil, "", storage.ErrUnavailable
	}
	return items, next, nil
}
