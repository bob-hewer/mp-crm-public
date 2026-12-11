package postgres

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestCreateCannotPersistHiddenMissingRequiredScalar(t *testing.T) {
	_, pool, p := recordFixture(t, nil)
	// Hidden is factory-owned. Publishing it from an instance override would
	// correctly discard the attempted setting before the record test runs.
	dir := t.TempDir()
	if err := os.CopyFS(dir, resources.Factory()); err != nil {
		t.Fatal(err)
	}
	definition := []byte(`{"fields":{"name":{"type":"short_text"},"stage":{"type":"enum","settings":{"options":["ready"],"hidden":true,"required":true,"defaultValue":"ready"}}}}`)
	if err := os.WriteFile(filepath.Join(dir, "definition", "objects", "Batch.json"), definition, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "protection", "objects", "Batch.json"), []byte(`{"visible":true,"objectUse":{"visible":true,"relatable":true}}`), 0600); err != nil {
		t.Fatal(err)
	}
	c, err := metadata.Load(os.DirFS(dir), nil)
	if err != nil {
		t.Fatal(err)
	}
	service := &Service{sessionPool: pool}
	if err = service.PublishCatalog(t.Context(), c, true); err != nil {
		t.Fatal(err)
	}
	f := service.Records(func() *metadata.Catalog { return c })
	id := records.NewID()
	_, err = f.Create(t.Context(), p, "Batch", records.Change{ID: id, Values: map[string]any{"name": "new"}})
	if !errors.Is(err, records.ErrInvalid) || len(records.ValidationIssues(err)) != 0 {
		t.Fatal("hidden field persisted or exposed", err)
	}
	var stored bool
	if err = pool.QueryRow(t.Context(), "SELECT EXISTS (SELECT FROM mpcrm_data.record_identity WHERE id=$1)", id).Scan(&stored); err != nil || stored {
		t.Fatal("invalid draft persisted", stored, err)
	}
}
