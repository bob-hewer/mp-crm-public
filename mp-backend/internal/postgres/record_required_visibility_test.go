package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/records"
)

func TestCreateCannotPersistHiddenMissingRequiredScalar(t *testing.T) {
	f, pool, p := recordFixture(t, fstest.MapFS{
		"definition/objects/Batch.json": {Data: []byte(`{"fields":{"name":{"type":"short_text"},"stage":{"type":"enum","settings":{"options":["ready"],"hidden":true,"required":true,"defaultValue":"ready"}}}}`)},
	})
	id := records.NewID()
	_, err := f.Create(t.Context(), p, "Batch", records.Change{ID: id, Values: map[string]any{"name": "new"}})
	if !errors.Is(err, records.ErrInvalid) || len(records.ValidationIssues(err)) != 0 {
		t.Fatal("hidden field persisted or exposed", err)
	}
	var stored bool
	if err = pool.QueryRow(t.Context(), "SELECT EXISTS (SELECT FROM mpcrm_data.record_identity WHERE id=$1)", id).Scan(&stored); err != nil || stored {
		t.Fatal("invalid draft persisted", stored, err)
	}
}
