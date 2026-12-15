package instance

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"reflect"
	"strings"

	core "mpcrm/internal/core/metadata"
	"mpcrm/internal/utils/jsonutil"
)

func openLegacyACLDir(directory string) (*os.Root, error) {
	root, err := openSaveRoot(directory)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return saveChildDir(root, "acl", false)
}

// Move old instance policies without changing their bytes or replacing a newer
// source. Publish the new file exclusively and sync it before removing its old
// name. A retry finds either the old file, matching copies, or the completed
// move. The publisher recovers v2 journals before entering here.
func migrateObjectACLDirectory(directory string) error {
	if directory == "" {
		return nil
	}
	old, err := openLegacyACLDir(directory)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer old.Close()
	entries, err := fs.ReadDir(old.FS(), ".")
	if err != nil {
		return err
	}
	var names []string
	for _, e := range entries {
		if key, ok := strings.CutSuffix(e.Name(), ".json"); ok && core.ValidObjectKey(key) {
			names = append(names, e.Name())
		}
	}
	if len(names) == 0 {
		return nil
	}
	next, err := saveChildDir(old, "objects", true)
	if err != nil {
		return err
	}
	defer next.Close()
	var missing []string
	for _, name := range names {
		exists, err := checkObjectACLCopies(old, next, name, false)
		if err != nil {
			return err
		}
		if !exists {
			missing = append(missing, name)
		}
	}
	for _, name := range names {
		// If we crashed before the destination link was durable the old
		// document still exists, so this private sibling can be regenerated.
		if err := removeSaveTemporary(next, ".mpcrm-acl-move-"+name); err != nil {
			return err
		}
	}
	for _, name := range missing {
		raw, mode, err := readMigrationACLFile(old, name, false)
		if err != nil {
			return err
		}
		tmp := ".mpcrm-acl-move-" + name
		if err := writeSaveTemporary(next, tmp, raw, mode); err != nil {
			return err
		}
		if err := next.Link(tmp, name); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		if err := removeSaveTemporary(next, tmp); err != nil {
			return err
		}
	}
	if err := syncSaveRoot(next); err != nil {
		return err
	}
	for _, name := range names {
		ok, err := checkObjectACLCopies(old, next, name, true)
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("%s/%s disappeared during ACL migration", core.ObjectACLDirectory, name)
		}
		if err := old.Remove(name); err != nil {
			return err
		}
	}
	return syncSaveRoot(old)
}

func checkObjectACLCopies(old, next *os.Root, name string, finalize bool) (exists bool, err error) {
	read := func(root *os.Root) (map[string]any, error) {
		b, _, err := readMigrationACLFile(root, name, finalize && root == next)
		if err != nil {
			return nil, err
		}
		return jsonutil.ParseObject(b)
	}
	before, err := read(old)
	if err != nil {
		return false, fmt.Errorf("acl/%s: %w", name, err)
	}
	after, err := read(next)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("%s/%s: %w", core.ObjectACLDirectory, name, err)
	}
	if !reflect.DeepEqual(before, after) {
		return false, fmt.Errorf("acl/%s and %s/%s disagree; reconcile them before upgrading", name, core.ObjectACLDirectory, name)
	}
	return true, nil
}

func readMigrationACLFile(root *os.Root, name string, syncFile bool) ([]byte, os.FileMode, error) {
	file, err := openSaveFile(root, name)
	if err != nil {
		return nil, 0, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, 0, err
	}
	b, err := io.ReadAll(file)
	if err == nil && syncFile {
		// A matching destination may have been written by a host editor.
		err = file.Sync()
	}
	return b, info.Mode().Perm(), err
}
