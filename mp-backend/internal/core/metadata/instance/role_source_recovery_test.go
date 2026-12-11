package instance

import (
	"bytes"
	"context"
	"mpcrm/internal/core/metadata"
	"os"
	"path/filepath"
	"testing"
)

func TestApplyRestoresMissingMaterializedUserAndLogsACL(t *testing.T) {
	dir, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	var accepted string
	s := newTestService(dir, state, func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
		accepted = c.Digest()
		return nil
	}, func(context.Context) (string, error) { return accepted, nil })
	if err := s.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	files := s.Snapshot().SourceFiles()
	for _, p := range []string{"acl/objects/User.json", "acl/files/logs.json"} {
		if len(files[p]) == 0 {
			t.Fatal("missing initial " + p)
		}
		if err := os.Remove(filepath.Join(dir, p)); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"acl/objects/User.json", "acl/files/logs.json"} {
		got, err := os.ReadFile(filepath.Join(dir, p))
		if err != nil || !bytes.Equal(got, files[p]) {
			t.Fatalf("missing accepted ACL %s: %v", p, err)
		}
	}
}
