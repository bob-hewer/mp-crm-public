package metadata

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	core "mpcrm/internal/core/metadata"
)

// Older installations stored object policies alongside role memberships. Stage
// their file overrides before the SQL publication retires the legacy stores.
// PostgreSQL re-reads those stores under its publication lock before cutover.
func (s *Service) importLegacyACL(ctx context.Context, disk *core.Catalog) (map[string]json.RawMessage, string, error) {
	if s.LegacyACL == nil {
		return nil, "", nil
	}
	legacy, err := s.LegacyACL(ctx)
	if err != nil || legacy == nil {
		return nil, "", err
	}
	base, err := s.current(ctx)
	if err != nil {
		return nil, "", err
	}
	if base == "" {
		return nil, "", errors.New("legacy record ACL has no accepted publication")
	}
	changes := map[string]json.RawMessage{}
	for key, policy := range legacy {
		effective, exists := disk.ObjectACL(key)
		if !exists {
			return nil, "", fmt.Errorf("cannot import ACL for missing object %q", key)
		}
		want, err := disk.ACLOverride(key, core.NormalizeLegacyACL(policy, effective))
		if err != nil {
			return nil, "", fmt.Errorf("cannot import %s ACL: %w", key, err)
		}
		have, err := disk.ACLOverride(key, effective)
		if err != nil {
			return nil, "", err
		}
		if bytes.Equal(want, have) {
			continue
		}
		if s.directory == "" {
			return nil, "", errors.New("legacy record ACL requires a writable instance metadata directory")
		}
		root, err := openSaveRoot(s.directory)
		if err != nil {
			return nil, "", err
		}
		_, err = root.Lstat("acl/" + key + ".json")
		root.Close()
		if err == nil {
			return nil, "", fmt.Errorf("legacy ACL and instance file acl/%s.json disagree; reconcile them before upgrading", key)
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, "", err
		}
		changes[key] = want
	}
	return changes, base, nil
}
