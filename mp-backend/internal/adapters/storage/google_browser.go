package storageadapter

import (
	"context"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"mpcrm/internal/core/storage"
)

const (
	driveList           = "https://www.googleapis.com/drive/v3/drives"
	browserFolderFields = "id,name,parents,driveId,mimeType,trashed,capabilities(canListChildren,canAddChildren)"
)

var _ storage.FolderBrowser = (*GoogleDrive)(nil)

func (p *GoogleDrive) validSetup(c storage.Config) bool {
	if c.OAuth {
		return c.Type == p.Type() && c.Root == "" && options(c.Options, []string{"refresh_token", "user_id"}, nil)
	}
	return c.Type == p.Type() && c.Root == "" && options(c.Options, []string{"service_account_credentials"}, nil) && serviceCredentials(c.Options["service_account_credentials"])
}
func validGoogleFolderID(s string) bool {
	return folderID.MatchString(s) && s != "root" && s != "appDataFolder"
}
func validGoogleCursor(s string) bool {
	return len(s) <= 4096 && utf8.ValidString(s) && strings.IndexFunc(s, unicode.IsControl) < 0
}

// The shared drive ID returned by drives.list is the file ID of its top-level
// folder. Child pages always re-read the parent under the submitted account.
func (p *GoogleDrive) ListFolders(ctx context.Context, c storage.Config, parent, cursor string) (storage.FolderPage, error) {
	if !p.validSetup(c) || (parent != "" && !validGoogleFolderID(parent)) || !validGoogleCursor(cursor) {
		return storage.FolderPage{}, storage.ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	g, err := p.newGoogleClient(ctx, c, "drive.readonly")
	if err != nil {
		return storage.FolderPage{}, err
	}
	params := url.Values{"pageSize": {"50"}}
	if cursor != "" {
		params.Set("pageToken", cursor)
	}
	endpoint, key := driveList, "drives"
	drive := ""
	readOnly := false
	if parent == "" && !c.OAuth {
		params.Set("fields", "nextPageToken,drives(id,name)")
	} else {
		if parent == "" {
			// drive.file can list app-visible items under the root alias but does
			// not grant drives.list or metadata access to the user's root itself.
			parent = "root"
		} else {
			drive, readOnly, err = g.browserParent(ctx, parent)
			if err != nil {
				return storage.FolderPage{}, err
			}
		}
		endpoint, key = driveFiles, "files"
		params.Set("fields", "nextPageToken,incompleteSearch,files("+browserFolderFields+")")
		if drive != "" {
			params.Set("corpora", "drive")
			params.Set("driveId", drive)
		} else {
			params.Set("corpora", "user")
		}
		params.Set("includeItemsFromAllDrives", "true")
		params.Set("supportsAllDrives", "true")
		params.Set("q", "'"+parent+"' in parents and trashed = false and mimeType = '"+driveFolderMIME+"'")
		params.Set("orderBy", "name_natural")
	}
	page, err := g.get(ctx, endpoint, params)
	if err != nil {
		return storage.FolderPage{}, err
	}
	items, next, err := googlePage(page, key, cursor, 50)
	if err != nil {
		return storage.FolderPage{}, err
	}
	out := storage.FolderPage{ReadOnly: readOnly, Folders: make([]storage.Folder, 0, len(items)), NextCursor: next}
	for _, raw := range items {
		item, ok := raw.(map[string]any)
		if !ok {
			return storage.FolderPage{}, storage.ErrUnavailable
		}
		if parent != "" && !browserChild(item, drive, parent) {
			continue
		}
		folder, ok := browserFolderEntry(item)
		if !ok {
			return storage.FolderPage{}, storage.ErrUnavailable
		}
		out.Folders = append(out.Folders, folder)
	}
	return out, nil
}

func (p *GoogleDrive) CreateFolder(ctx context.Context, c storage.Config, parent, name string) (storage.Folder, error) {
	if !p.validSetup(c) || !(validGoogleFolderID(parent) || c.OAuth && parent == "") || !storage.ValidFolderName(name) {
		return storage.Folder{}, storage.ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	g, err := p.newGoogleClient(ctx, c, "drive")
	if err != nil {
		return storage.Folder{}, err
	}
	drive := ""
	if parent == "" {
		parent = "root"
	} else {
		drive, err = g.writableParent(ctx, parent)
		if err != nil {
			return storage.Folder{}, err
		}
	}
	// Drive permits duplicate display names. Issue one create, using the folder
	// ID as the identity returned to the caller. Never retry an ambiguous POST.
	item, err := g.create(ctx, name, parent)
	if err != nil {
		return storage.Folder{}, err
	}
	folder, ok := browserFolderEntry(item)
	if !ok || folder.Name != name || !browserChild(item, drive, parent) {
		return storage.Folder{}, storage.ErrUnavailable
	}
	return folder, nil
}

func (g googleClient) writableParent(ctx context.Context, id string) (string, error) {
	drive, readOnly, err := g.browserParent(ctx, id)
	if readOnly {
		return "", storage.ErrProviderDenied
	}
	return drive, err
}

func (g googleClient) browserParent(ctx context.Context, id string) (string, bool, error) {
	item, err := g.folder(ctx, id, browserFolderFields)
	if err != nil {
		return "", false, err
	}
	drive, _ := item["driveId"].(string)
	if item["id"] != id || !(validGoogleFolderID(drive) || g.oauth && drive == "") || item["mimeType"] != driveFolderMIME || item["trashed"] != false {
		return "", false, storage.ErrNotFound
	}
	caps, _ := item["capabilities"].(map[string]any)
	if caps["canListChildren"] != true {
		return "", false, storage.ErrProviderDenied
	}
	return drive, caps["canAddChildren"] != true, nil
}
func browserChild(item map[string]any, drive, parent string) bool {
	parents, _ := item["parents"].([]any)
	driveID, _ := item["driveId"].(string)
	if driveID != drive || len(parents) != 1 || !listableDriveFolder(item) {
		return false
	}
	// The root alias resolves to a provider ID in the returned parent list.
	parentID, _ := parents[0].(string)
	return parentID == parent || parent == "root" && validGoogleFolderID(parentID)
}
func browserFolderEntry(item map[string]any) (storage.Folder, bool) {
	id, _ := item["id"].(string)
	name, _ := item["name"].(string)
	if !validGoogleFolderID(id) || name == "" {
		return storage.Folder{}, false
	}
	return storage.Folder{ID: id, Name: name}, true
}
