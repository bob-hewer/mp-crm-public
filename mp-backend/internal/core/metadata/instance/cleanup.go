package instance

import (
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path"
	"slices"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
)

// Retire only individually verified inputs of the accepted migration. Never
// remove a directory: even an apparently empty path may be a nested mount.
func (f *Files) Retire(inputs map[string]string) error {
	dirs := map[string]publication.Collection{
		"definition/objects": publication.ObjectDefinitions, "definition/field-types": publication.FieldTypes,
		metadata.CatalogDirectory: publication.CatalogDefinitions, metadata.MessageDirectory: publication.MessageDefinitions,
		metadata.ObjectACLDirectory: publication.ObjectPolicies, metadata.RoleDefinitionDirectory: publication.RoleDefinitions,
		"acl/admin": publication.AdminPolicies, "acl/files": publication.FilePolicies,
	}
	names := slices.Sorted(maps.Keys(inputs))
	// A changed input anywhere must stop cleanup before the first unlink.
	// Re-open and recheck each path immediately before removing it.
	for _, remove := range []bool{false, true} {
		for _, name := range names {
			collection, ok := dirs[path.Dir(name)]
			key, suffix := strings.CutSuffix(path.Base(name), ".json")
			if !ok || !suffix || !fs.ValidPath(name) || !validSourceKey(collection, key) || !validSaveHash(inputs[name]) {
				return fmt.Errorf("invalid legacy metadata binding %q", name)
			}
			dir, err := openSourceDir(f.directory, collection, false)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return fmt.Errorf("open %s: %w", name, err)
			}
			hash, err := currentSaveHash(dir, path.Base(name))
			if err == nil && hash != "" {
				if hash != inputs[name] {
					err = errors.New("source changed since migration; retained for review")
				} else if remove {
					if err = dir.Remove(path.Base(name)); err == nil {
						err = syncSaveRoot(dir)
					}
				}
			}
			err = errors.Join(err, dir.Close())
			if err != nil {
				return fmt.Errorf("retire %s: %w", name, err)
			}
		}
	}
	return nil
}
