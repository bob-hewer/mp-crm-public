// Package instance owns the on-disk format and recovery of installation-specific
// metadata. Publication drives it through the publication.Instance interface.
package instance

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/utils/statefile"
)

// Files opens pinned source directories, persists installation state and
// bridges SQL commit and filesystem replacement with a recoverable journal.
type Files struct{ directory, stateDir string }

func NewFiles(directory, stateDir string) *Files {
	return &Files{directory: directory, stateDir: stateDir}
}
func (f *Files) HasCustom() bool { return f.directory != "" }
func (f *Files) ReadSources(read func(fs.FS) error) error {
	if !f.HasCustom() {
		return read(nil)
	}
	root, err := openSaveRoot(f.directory)
	if errors.Is(err, os.ErrNotExist) {
		return read(nil)
	}
	if err != nil {
		return err
	}
	defer root.Close()
	return read(root.FS())
}
func (f *Files) PrepareSources() error {
	if err := os.MkdirAll(f.stateDir, 0700); err != nil {
		return err
	}
	return migrateObjectACLDirectory(f.directory)
}
func (f *Files) Pending() (bool, error) { return hasObjectSave(f.stateDir) }
func (f *Files) Recover(accepted string) error {
	return recoverObjectSave(f.directory, f.stateDir, accepted)
}
func (f *Files) Stage(changes publication.Changes, base, next string, verify func() error) error {
	return stageChecked(f.directory, f.stateDir, base, next, changes, verify)
}
func (f *Files) ReadOverride(collection publication.Collection, key string) (json.RawMessage, error) {
	if !validSourceKey(collection, key) {
		return nil, fmt.Errorf("invalid metadata source key %q", key)
	}
	dir, err := openSourceDir(f.directory, collection, false)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	file, err := openSaveFile(dir, key+".json")
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return io.ReadAll(io.LimitReader(file, maxObjectJournalBytes+1))
}
func (f *Files) NeedsInstall() (bool, error) {
	path := filepath.Join(f.stateDir, "installed")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return true, nil
	}
	if err != nil || string(data) != "v1\n" {
		return false, fmt.Errorf("cannot verify CRM installation marker at %s", path)
	}
	return false, nil
}
func (f *Files) MarkInstalled() error { return statefile.CreateMarker(f.stateDir, "installed", "v1") }

var _ publication.Instance = (*Files)(nil)
