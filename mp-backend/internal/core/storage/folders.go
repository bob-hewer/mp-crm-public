package storage

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Folder IDs are provider selectors, never URLs. The client sends them back
// unchanged to enter a folder or select the connection's destination.
type Folder struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}
type FolderPage struct {
	ReadOnly   bool     `json:"readOnly,omitempty"`
	Folders    []Folder `json:"folders"`
	NextCursor string   `json:"nextCursor,omitempty"`
}
type FolderBrowser interface {
	ListFolders(context.Context, Config, string, string) (FolderPage, error)
	CreateFolder(context.Context, Config, string, string) (Folder, error)
}

var ErrProviderDenied = errors.New("storage provider denied access")

func (a *Adapters) folderBrowser(c Config) (FolderBrowser, error) {
	// Setup starts with credentials alone. Existing destinations and assignments
	// are separate and must never be changed by folder navigation.
	if c.Root != "" {
		return nil, ErrInvalid
	}
	p, ok := a.byType[c.Type].(FolderBrowser)
	if !ok {
		return nil, ErrInvalid
	}
	return p, nil
}
func (a *Adapters) ListFolders(ctx context.Context, c Config, parent, cursor string) (FolderPage, error) {
	p, err := a.folderBrowser(c)
	if err != nil {
		return FolderPage{}, err
	}
	if len(cursor) > 4096 || !utf8.ValidString(cursor) || strings.IndexFunc(cursor, unicode.IsControl) >= 0 {
		return FolderPage{}, ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	page, err := p.ListFolders(ctx, c, parent, cursor)
	if err == nil && page.Folders == nil {
		page.Folders = []Folder{}
	}
	return page, err
}
func (a *Adapters) CreateFolder(ctx context.Context, c Config, parent, name string) (Folder, error) {
	p, err := a.folderBrowser(c)
	if err != nil {
		return Folder{}, err
	}
	if !ValidFolderName(name) {
		return Folder{}, ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return p.CreateFolder(ctx, c, parent, name)
}

// ValidFolderName accepts a single folder name, never a path. Providers may impose additional restrictions.
func ValidFolderName(name string) bool {
	return utf8.ValidString(name) && len(name) <= 255 && strings.TrimSpace(name) != "" && name != "." && name != ".." &&
		!strings.ContainsAny(name, "/\\") && strings.IndexFunc(name, unicode.IsControl) < 0
}
