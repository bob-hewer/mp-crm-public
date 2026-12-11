package instance

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestPublishCatalogOnlyInstallsAcceptedDefinitions(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(t.TempDir(), "state")
	var mayCreate []bool
	var fail bool
	var accepted string
	store := func(_ context.Context, c *metadata.Catalog, firstAllowed bool, _ string) error {
		mayCreate = append(mayCreate, firstAllowed)
		if fail {
			return errors.New("db rejected migration")
		}
		accepted = c.Digest()
		return nil
	}
	svc := newTestService(dir, state, store, func(context.Context) (string, error) { return accepted, nil })
	if err := svc.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	first := svc.Snapshot()
	if first == nil {
		t.Fatal("no active catalog")
	}
	if err := os.MkdirAll(filepath.Join(dir, "definition", "objects"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "definition", "objects", "Invoice.json")
	if err := os.WriteFile(path, []byte(`{"fields":{"name":{"type":"short_text"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	fail = true
	if err := svc.Publish(t.Context()); err == nil || svc.Snapshot() != first {
		t.Fatal("rejected publication replaced active model", err)
	}
	fail = false
	if err := svc.Publish(t.Context()); err != nil || svc.Snapshot().Digest() == first.Digest() {
		t.Fatal("new model did not activate", err)
	}
	if len(mayCreate) != 3 || !mayCreate[0] || mayCreate[1] || mayCreate[2] {
		t.Fatalf("unexpected bootstrap permissions: %v", mayCreate)
	}
	restarted := newTestService(dir, state, store, nil)
	if err := restarted.Publish(t.Context()); err != nil || mayCreate[3] {
		t.Fatal("restart forgot installed state", err)
	}
	published, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertSource(t, published, 1, []byte(`{"fields":{"name":{"type":"short_text"}}}`))
	last := svc.Snapshot().Digest()
	if err := os.WriteFile(path, []byte(`{}`+"broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := svc.Publish(t.Context()); err != nil || len(mayCreate) != 5 || svc.Snapshot().Digest() != last {
		t.Fatal("failed to restore malformed source from accepted publication", err)
	}
	if raw, err := os.ReadFile(path); err != nil || !bytes.Equal(raw, published) {
		t.Fatalf("recovered source changed: %s (%v)", raw, err)
	}
	// A new file has no accepted preimage to repair it from.
	unknown := filepath.Join(filepath.Dir(path), "Unknown.json")
	if err := os.WriteFile(unknown, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := svc.Publish(t.Context()); err == nil || len(mayCreate) != 5 || svc.Snapshot().Digest() != last {
		t.Fatal("malformed new file reached storage", err)
	}
}
func TestExplicitCustomDirMustExist(t *testing.T) {
	svc := newTestService(filepath.Join(t.TempDir(), "missing"), t.TempDir(), nil, nil)
	if err := svc.Publish(t.Context()); err == nil {
		t.Fatal("invalid override path silently ignored")
	}
}

func newTestService(dir, state string, apply func(context.Context, *metadata.Catalog, bool, string) error, current func(context.Context) (string, error)) *publication.Service {
	return publication.New(resources.Factory(), NewFiles(dir, state), publication.Acceptance{Apply: apply, Current: current}, nil)
}
