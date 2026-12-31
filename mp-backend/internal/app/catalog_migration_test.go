package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"mpcrm/internal/config"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
)

func TestCatalogDatabaseRestart(t *testing.T) {
	ctx := t.Context()
	conn := testmetadata.Database(t).Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	initial := databaseCatalogService(root, state, db)
	if err := initial.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	digest, err := initial.Submit(ctx, initial.Snapshot().Digest(), map[string]json.RawMessage{"Shipment": json.RawMessage(`{"fields":{"note":{"type":"short_text","settings":{"descriptionEnabled":false,"description":"Keep\nthis"}}},"settings":{"allowCreateManual":false,"searchFields":[]}}`)})
	if err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("wrote working metadata to disk: %v, %v", entries, err)
	}
	fresh := databaseCatalogService(filepath.Join(root, "missing"), state, db)
	if err := fresh.LoadAccepted(ctx); err != nil {
		t.Fatal(err)
	}
	if fresh.Snapshot().Digest() != digest {
		t.Fatal("stale revision")
	}
	obj := fresh.Snapshot().Definitions().Objects["Shipment"]
	if string(obj.Settings["allowCreateManual"]) != "false" || string(obj.Settings["searchFields"]) != "[]" || string(obj.Fields["note"].Settings["descriptionEnabled"]) != "false" {
		t.Fatalf("altered explicit values: %+v", obj)
	}
}
