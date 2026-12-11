package postgres

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

// Both storage owners must be able to install in the same initially empty
// database. IAM's independent guard must retain its identity across CRM DDL.
func TestCRMPublicationPreservesSessionsAndExistingRecords(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	service := &Service{sessionPool: pool}
	load := func(source string) *metadata.Catalog {
		t.Helper()
		var fsys fstest.MapFS
		if source != "" {
			fsys = fstest.MapFS{"definition/objects/Project.json": {Data: []byte(source)}}
		}
		c, err := metadata.Load(resources.Factory(), fsys)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	if got, err := service.CatalogPublication(ctx); err != nil || got != "" {
		t.Fatal("expected no prior publication", got, err)
	}
	first := load("")
	if err := service.PublishCatalog(ctx, first, true); err != nil {
		t.Fatal(err)
	}
	repo := service.SessionRepository()
	if err := repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	before, err := repo.Identity(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// Each install seeds exactly one technical identity. It has no password and
	// must not enter the count of human accounts used by registration adapters.
	var humans int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_data.obj_user WHERE a_user_type='user'`).Scan(&humans); err != nil || humans != 0 {
		t.Fatal(humans, err)
	}
	next := load(`{"fields":{"name":{"type":"short_text"}}}`)
	if err = service.PublishCatalogExpected(ctx, next, false, first.Digest()); err != nil {
		t.Fatal(err)
	}
	var count int
	if err = pool.QueryRow(ctx, "SELECT count(*) FROM mpcrm_data.publication_state").Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
	if current, err := service.CatalogPublication(ctx); err != nil || current != next.Digest() {
		t.Fatal("current publication", current, err)
	}
	if err = service.PublishCatalogExpected(ctx, next, false, first.Digest()); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal("stale publication not reported as conflict", err)
	}
	configured := load(`{"fields":{"name":{"type":"short_text","settings":{"maxLength":5}}}}`)
	if err = service.PublishCatalogExpected(ctx, configured, false, next.Digest()); err != nil {
		t.Fatal("field configuration rejected", err)
	}
	// Both types use SQL text. The semantic check must still keep their field identities intact.
	incompatible := load(`{"fields":{"name":{"type":"long_text"}}}`)
	if err = service.PublishCatalogExpected(ctx, incompatible, false, configured.Digest()); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal("semantic rejection was not classified as an invalid change", err)
	}
	if err = service.PublishCatalog(ctx, first, false); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal("missing object was not rejected as an invalid change", err)
	}
	if err = service.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	after, err := repo.Identity(ctx)
	if err != nil || after != before {
		t.Fatal(after, err)
	}
	if _, err = pool.Exec(ctx, "DROP SCHEMA mpcrm_data CASCADE"); err != nil {
		t.Fatal(err)
	} // fresh database owned by this test
	if err = service.PublishCatalog(ctx, next, false); err == nil {
		t.Fatal("lost schema silently recreated")
	}
	if err = service.PublishCatalogExpected(ctx, next, false, next.Digest()); err == nil || errors.Is(err, metadata.ErrInvalidChange) || errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal("lost installation misclassified as a client request error", err)
	}
	var exists bool
	if err = pool.QueryRow(ctx, "SELECT to_regnamespace('mpcrm_data') IS NOT NULL").Scan(&exists); err != nil || exists {
		t.Fatal("failed publication left partial schema", exists, err)
	}
}

func TestCatalogSourcesFollowAcceptedPublication(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	load := func(file string) *metadata.Catalog {
		t.Helper()
		var custom fstest.MapFS
		if file != "" {
			custom = fstest.MapFS{"definition/objects/Project.json": {Data: []byte(file)}}
		}
		c, err := metadata.Load(resources.Factory(), custom)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	check := func(wantDigest string, want map[string][]byte) {
		t.Helper()
		digest, files, err := db.CatalogSourceFiles(ctx)
		if err != nil || digest != wantDigest || !reflect.DeepEqual(files, want) {
			t.Fatalf("cached sources = %q, %q, %v; want %q, %q", digest, files, err, wantDigest, want)
		}
	}
	check("", nil)
	first := load("").WithSourceFiles(nil)
	if err := db.PublishCatalog(ctx, first, true); err != nil {
		t.Fatal(err)
	}
	// An existing installation can have a valid publication but no source snapshot yet.
	check(first.Digest(), nil)
	empty := map[string][]byte{}
	if err := db.PublishCatalog(ctx, first.WithSourceFiles(empty), false); err != nil {
		t.Fatal(err)
	}
	check(first.Digest(), empty)
	const filename = "definition/objects/Project.json"
	const raw = "{\n  \"RevisionVersion\": 1, \"fields\": {}\n}\n"
	files := map[string][]byte{filename: []byte(raw)}
	next := load(`{"fields":{}}`).WithSourceFiles(files)
	if err := db.PublishCatalogExpected(ctx, next, false, first.Digest()); err != nil {
		t.Fatal(err)
	}
	check(next.Digest(), files)
	if err := db.PublishCatalogExpected(ctx, next.WithSourceFiles(empty), false, first.Digest()); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal(err)
	}
	check(next.Digest(), files)
	// Cause a failure in the final acceptance write, after source reconciliation.
	if _, err := pool.Exec(ctx, `CREATE FUNCTION mpcrm_data.reject_acceptance() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RAISE EXCEPTION 'fixture refused acceptance'; END $$;
		CREATE TRIGGER reject_acceptance BEFORE UPDATE ON mpcrm_data.publication_state
		FOR EACH ROW EXECUTE FUNCTION mpcrm_data.reject_acceptance()`); err != nil {
		t.Fatal(err)
	}
	failed := load(`{"fields":{"note":{"type":"short_text"}}}`).WithSourceFiles(empty)
	if err := db.PublishCatalogExpected(ctx, failed, false, next.Digest()); err == nil || !strings.Contains(err.Error(), "fixture refused acceptance") {
		t.Fatalf("expected refusal after reconciliation, got %v", err)
	}
	check(next.Digest(), files)
	if _, err := pool.Exec(ctx, "DROP TRIGGER reject_acceptance ON mpcrm_data.publication_state"); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, next.WithSourceFiles(nil), false); err != nil {
		t.Fatal(err)
	}
	check(next.Digest(), files)
	// A mismatched cached digest can never supply bytes for active files.
	if _, err := pool.Exec(ctx, "UPDATE "+catalogSources+" SET digest='stale'"); err != nil {
		t.Fatal(err)
	}
	check(next.Digest(), nil)
	if err := db.PublishCatalog(ctx, next, false); err != nil {
		t.Fatal(err)
	}
	check(next.Digest(), files)
	if err := db.PublishCatalog(ctx, failed.WithSourceFiles(nil), false); err != nil {
		t.Fatal(err)
	}
	check(failed.Digest(), nil)
}
