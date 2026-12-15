package storageadapter

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/storage"
)

var _ storage.FolderBrowser = YandexDisk{}

const diskFolderPageSize = 50

// Formerly supported roots can contain up to 128 Unicode letters per segment,
// including names longer than the 255-byte limit for creating a new folder.
func selectableDiskName(name string) bool {
	return storage.ValidFolderName(name) || (name != "" && !strings.Contains(name, "/") && validRoot(name))
}

// Disk accepts Unicode display names. Store a relative path, so every ID we
// offer may be used unmodified to select a connection root or enter a folder.
func validDiskRoot(root string) bool {
	if root == "" {
		return true
	}
	if len(root) > 512 {
		return false
	}
	first, _, _ := strings.Cut(root, "/")
	switch first {
	case "disk:", "app:", "trash:", "vd:":
		return false
	}
	for part := range strings.SplitSeq(root, "/") {
		if !selectableDiskName(part) {
			return false
		}
	}
	return true
}
func diskChild(parent, name string) (storage.Folder, bool) {
	if !selectableDiskName(name) {
		return storage.Folder{}, false
	}
	id := name
	if parent != "" {
		id = parent + "/" + name
	}
	return storage.Folder{ID: id, Name: name}, validDiskRoot(id)
}

func (YandexDisk) ListFolders(ctx context.Context, c storage.Config, parent, cursor string) (storage.FolderPage, error) {
	return (diskClient{}).listFolders(ctx, c, parent, cursor)
}

func (YandexDisk) CreateFolder(ctx context.Context, c storage.Config, parent, name string) (storage.Folder, error) {
	return (diskClient{}).createFolder(ctx, c, parent, name)
}

func diskFolderError(resp *http.Response) error {
	switch resp.StatusCode {
	case http.StatusBadRequest:
		return storage.ErrInvalid
	case http.StatusUnauthorized, http.StatusForbidden:
		return storage.ErrProviderDenied
	case http.StatusNotFound:
		return storage.ErrNotFound
	case http.StatusConflict:
		// Disk also uses HTTP 409 when an ancestor does not exist.
		doc, _ := boundedJSON(resp.Body)
		if doc["error"] == "DiskPathDoesntExistsError" {
			return storage.ErrNotFound
		}
		return storage.ErrConflict
	default:
		return storage.ErrUnavailable
	}
}

func (d diskClient) listFolders(ctx context.Context, c storage.Config, parent, cursor string) (storage.FolderPage, error) {
	var out storage.FolderPage
	if c.Root != "" || !validDiskRoot(parent) {
		return out, storage.ErrInvalid
	}
	var offset int64
	if cursor != "" {
		n, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil || n < 0 || strconv.FormatInt(n, 10) != cursor {
			return out, storage.ErrInvalid
		}
		offset = n
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	c, err := d.verifyAccount(ctx, c)
	if err != nil {
		return out, err
	}
	return d.readFolderPage(ctx, c, parent, offset, nil)
}

// Connection setup filters to selectable roots. Repair uses an already
// validated connection and may descend beyond the setup root's byte limit.
func (d diskClient) readFolderPage(ctx context.Context, c storage.Config, parent string, offset int64, visit func(string) error) (storage.FolderPage, error) {
	var out storage.FolderPage
	resp, err := d.request(ctx, c, http.MethodGet, "/resources", url.Values{"path": {"disk:/" + parent}, "sort": {"name"}, "offset": {strconv.FormatInt(offset, 10)}, "limit": {strconv.Itoa(diskFolderPageSize)}, "fields": {"type,_embedded.items.type,_embedded.items.name,_embedded.offset,_embedded.total"}})
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out, diskFolderError(resp)
	}
	// Project only names and types. The larger limit than the single-resource
	// helper accommodates fifty UTF-8 names while bounding even a malformed reply.
	const maxPageBytes = 128 << 10
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxPageBytes+1))
	var doc struct {
		Type     string `json:"type"`
		Embedded *struct {
			Offset, Total *int64
			Items         []struct{ Type, Name string }
		} `json:"_embedded"`
	}
	if err != nil || len(b) > maxPageBytes || !utf8.Valid(b) || json.Unmarshal(b, &doc) != nil {
		return out, storage.ErrUnavailable
	}
	if doc.Type == "file" {
		return out, storage.ErrNotFound
	}
	page := doc.Embedded
	if doc.Type != "dir" || page == nil || page.Items == nil || len(page.Items) > diskFolderPageSize || page.Offset != nil && *page.Offset != offset || page.Total != nil && *page.Total < 0 {
		return out, storage.ErrUnavailable
	}
	n := int64(len(page.Items))
	if n > math.MaxInt64-offset {
		return out, storage.ErrUnavailable
	}
	next := offset + n
	if visit != nil && (next > maxRecordFolderEntries || page.Total != nil && *page.Total > maxRecordFolderEntries) {
		return out, storage.ErrUnavailable
	}
	if page.Total != nil && next < *page.Total || page.Total == nil && n == diskFolderPageSize {
		if n == 0 {
			return out, storage.ErrUnavailable
		}
		out.NextCursor = strconv.FormatInt(next, 10)
	}
	out.Folders = make([]storage.Folder, 0, len(page.Items))
	for _, item := range page.Items {
		switch item.Type {
		case "file":
			continue
		case "dir":
			if visit != nil {
				if err := visit(item.Name); err != nil {
					return storage.FolderPage{}, err
				}
			} else if f, ok := diskChild(parent, item.Name); ok {
				out.Folders = append(out.Folders, f)
			}
		default:
			return storage.FolderPage{}, storage.ErrUnavailable
		}
	}
	return out, nil
}

func (d diskClient) createFolder(ctx context.Context, c storage.Config, parent, name string) (storage.Folder, error) {
	if c.Root != "" || !validDiskRoot(parent) || !storage.ValidFolderName(name) {
		return storage.Folder{}, storage.ErrInvalid
	}
	folder, ok := diskChild(parent, name)
	if !ok {
		return storage.Folder{}, storage.ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	c, err := d.verifyAccount(ctx, c)
	if err != nil {
		return storage.Folder{}, err
	}
	resp, err := d.request(ctx, c, http.MethodPut, "/resources", url.Values{"path": {"disk:/" + folder.ID}})
	if err != nil {
		return storage.Folder{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		return storage.Folder{}, diskFolderError(resp)
	}
	return folder, nil
}

func (YandexDisk) FindRecordFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return (diskClient{}).findRecordFolder(ctx, c, parent, recordID, expected)
}

func (d diskClient) findRecordFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRecordFolder(ctx, (YandexDisk{}).Validate(c), parent, recordID, expected, func(ctx context.Context, search *recordFolderSearch) error {
		return d.visitRecordFolders(ctx, c, parent, search.consider)
	})
}

func (d diskClient) visitRecordFolders(ctx context.Context, c storage.Config, parent string, visit func(string) error) error {
	verified, err := d.verifyAccount(ctx, c)
	if err != nil {
		return err
	}
	if c.Root != "" {
		parent = c.Root + "/" + parent
	}
	var offset int64
	for offset < maxRecordFolderEntries && ctx.Err() == nil {
		page, err := d.readFolderPage(ctx, verified, parent, offset, visit)
		if err != nil || page.NextCursor == "" {
			return err
		}
		offset, err = strconv.ParseInt(page.NextCursor, 10, 64)
		if err != nil {
			return storage.ErrUnavailable
		}
	}
	return storage.ErrUnavailable
}
