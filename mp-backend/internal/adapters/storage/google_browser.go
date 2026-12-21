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
	// Collection selectors cannot collide with real folder IDs. Only an
	// unsaved Google OAuth draft can browse them.
	sharedWithMe        = "@shared-with-me"
	sharedDrives        = "@shared-drives"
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
	collection := c.OAuth && (parent == sharedWithMe || parent == sharedDrives)
	if !p.validSetup(c) || (parent != "" && !collection && !validGoogleFolderID(parent)) || !validGoogleCursor(cursor) {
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
	directory := googleDirectory{readOnly: collection}
	if parent == sharedDrives || parent == "" && !c.OAuth {
		params.Set("fields", "nextPageToken,drives(id,name)")
	} else {
		filter := "sharedWithMe = true"
		if parent != sharedWithMe {
			directory, err = g.browserParent(ctx, parent)
			if err != nil {
				return storage.FolderPage{}, err
			}
			filter = "'" + directory.id + "' in parents"
		}
		endpoint, key = driveFiles, "files"
		params.Set("fields", "nextPageToken,incompleteSearch,files("+browserFolderFields+")")
		if directory.drive != "" {
			params.Set("corpora", "drive")
			params.Set("driveId", directory.drive)
		} else {
			params.Set("corpora", "user")
		}
		params.Set("includeItemsFromAllDrives", "true")
		params.Set("supportsAllDrives", "true")
		params.Set("q", filter+" and trashed = false and mimeType = '"+driveFolderMIME+"'")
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
	out := storage.FolderPage{ReadOnly: directory.readOnly, Folders: make([]storage.Folder, 0, len(items)), NextCursor: next}
	for _, raw := range items {
		item, ok := raw.(map[string]any)
		if !ok {
			return storage.FolderPage{}, storage.ErrUnavailable
		}
		if parent == sharedWithMe {
			// An invitation can grant access without visibility of the parent.
			if !listableDriveFolder(item) {
				continue
			}
		} else if key == "files" && !directory.contains(item) {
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
	directory, err := g.writableParent(ctx, parent)
	if err != nil {
		return storage.Folder{}, err
	}
	// Drive permits duplicate display names. Issue one create, using the folder
	// ID as the identity returned to the caller. Never retry an ambiguous POST.
	item, err := g.create(ctx, name, directory.id)
	if err != nil {
		return storage.Folder{}, err
	}
	folder, ok := browserFolderEntry(item)
	if !ok || folder.Name != name || !directory.contains(item) {
		return storage.Folder{}, storage.ErrUnavailable
	}
	return folder, nil
}

type googleDirectory struct {
	id, drive string
	readOnly  bool
}

func (g googleClient) writableParent(ctx context.Context, id string) (googleDirectory, error) {
	parent, err := g.browserParent(ctx, id)
	if parent.readOnly {
		return googleDirectory{}, storage.ErrProviderDenied
	}
	return parent, err
}

func (g googleClient) browserParent(ctx context.Context, id string) (googleDirectory, error) {
	// Resolve the My Drive alias before comparing or writing parent IDs.
	if id == "" && g.oauth {
		id = "root"
	}
	item, err := g.folder(ctx, id, browserFolderFields)
	if err != nil {
		return googleDirectory{}, err
	}
	actual, _ := item["id"].(string)
	drive, _ := item["driveId"].(string)
	if !validGoogleFolderID(actual) || item["mimeType"] != driveFolderMIME || item["trashed"] != false {
		return googleDirectory{}, storage.ErrNotFound
	}
	if id == "root" {
		if drive != "" {
			return googleDirectory{}, storage.ErrNotFound
		}
	} else if actual != id || !(validGoogleFolderID(drive) || g.oauth && drive == "") {
		return googleDirectory{}, storage.ErrNotFound
	}
	caps, _ := item["capabilities"].(map[string]any)
	if caps["canListChildren"] != true {
		return googleDirectory{}, storage.ErrProviderDenied
	}
	return googleDirectory{id: actual, drive: drive, readOnly: caps["canAddChildren"] != true}, nil
}

func (d googleDirectory) contains(item map[string]any) bool {
	parents, _ := item["parents"].([]any)
	drive, _ := item["driveId"].(string)
	return drive == d.drive && len(parents) == 1 && parents[0] == d.id && listableDriveFolder(item)
}

func browserFolderEntry(item map[string]any) (storage.Folder, bool) {
	id, _ := item["id"].(string)
	name, _ := item["name"].(string)
	if !validGoogleFolderID(id) || name == "" {
		return storage.Folder{}, false
	}
	return storage.Folder{ID: id, Name: name}, true
}
