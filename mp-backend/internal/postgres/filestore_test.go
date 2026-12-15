package postgres

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
)

func TestFileStoreAdminMutationRechecksAndLocksGrant(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	s, err := db.OpenFileStore(ctx, bytes.Repeat([]byte{7}, 32), storage.NewAdapters(&storageadapter.Local{}))
	if err != nil {
		t.Fatal(err)
	}
	s = s.WithCatalog(repo.snapshot)
	accounts := db.Accounts()
	invite, err := accounts.IssueInvitation(ctx, admin, "storageordinary", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = iam.NewRegistration(accounts).Register(ctx, "storageordinary", "ordinary storage password", &invite); err != nil {
		t.Fatal(err)
	}
	ordinary, _, err := accounts.Credential(ctx, "storageordinary")
	if err != nil {
		t.Fatal(err)
	}
	var called bool
	create := func(a storage.Administration) error {
		called = true
		_, err := a.CreateConnection(ctx, "second", storage.Config{Type: "local", Root: "second"})
		return err
	}
	if err = s.WithSettingsAccess(ctx, iam.Principal{SubjectID: ordinary}, "update", create); !errors.Is(err, access.ErrForbidden) || called {
		t.Fatal("ordinary member reached mutation", err)
	}
	// A previously successful web precheck must remain valid until this change
	// commits. Check the same grant from an independent database connection.
	var id string
	rollback := errors.New("cancel administrative change")
	err = s.WithSettingsAccess(ctx, admin, "update", func(a storage.Administration) error {
		c, err := a.CreateConnection(ctx, "second", storage.Config{Type: "local", Root: "second"})
		if err != nil {
			return err
		}
		id = c.ID
		if err = a.RotateConnection(ctx, id, storage.Config{Type: "local", Root: "second"}); err != nil {
			return err
		}
		if err = a.SetAssignment(ctx, storage.Assignment{Purpose: "files", PrimaryID: id}); err != nil {
			return err
		}
		// NOWAIT yields a server-side answer, independent of client deadlines.
		_, err = pool.Exec(ctx, `SELECT user_id FROM `+administrators+` WHERE user_id=$1 FOR UPDATE NOWAIT`, admin.SubjectID)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
			return fmt.Errorf("administrator grant was not locked during mutation: %v", err)
		}
		return rollback
	})
	if !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	if _, err = s.GetConnection(ctx, id); !errors.Is(err, storage.ErrNotFound) {
		t.Fatal("change escaped rolled-back transaction", err)
	}
	a, err := s.GetAssignment(ctx, "files")
	if err != nil || a.PrimaryID != "local" {
		t.Fatal("assignment escaped rolled-back transaction", a, err)
	}
	allowed, err := accounts.IsAdministrator(ctx, admin)
	if err != nil || !allowed {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `DELETE FROM `+administrators+` WHERE user_id=$1`, admin.SubjectID); err != nil {
		t.Fatal(err)
	}
	if err = s.WithSettingsAccess(ctx, admin, "update", create); !errors.Is(err, access.ErrForbidden) || called {
		t.Fatal("revoked grant reached mutation", err)
	}
}

func TestLoadFileStoreRequiresExplicitServiceMigration(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	rules := storage.NewAdapters(&storageadapter.Local{})
	key := bytes.Repeat([]byte{7}, 32)
	requiresMigration := func() {
		t.Helper()
		if store, err := db.LoadFileStore(ctx, key, rules); store != nil || !errors.Is(err, ErrServiceMigrationRequired) {
			t.Fatalf("want explicit migration, got %v", err)
		}
	}
	requiresMigration()
	var absent bool
	if err := pool.QueryRow(ctx, `SELECT to_regnamespace('mpcrm_filestore') IS NULL`).Scan(&absent); err != nil || !absent {
		t.Fatal("load installed the file schema", err)
	}
	if _, err := db.OpenFileStore(ctx, key, rules); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DROP TABLE mpcrm_filestore.pending_uploads; ALTER TABLE mpcrm_filestore.files DROP COLUMN folder_id, DROP COLUMN blob_key`); err != nil {
		t.Fatal(err)
	}
	requiresMigration()
	if err := pool.QueryRow(ctx, `SELECT to_regclass('mpcrm_filestore.pending_uploads') IS NULL AND NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid='mpcrm_filestore.files'::regclass AND attname IN ('folder_id','blob_key') AND NOT attisdropped)`).Scan(&absent); err != nil || !absent {
		t.Fatal("load applied storage schema migrations", err)
	}
	if _, err := db.OpenFileStore(ctx, key, rules); err != nil {
		t.Fatal(err)
	}
	ready, err := db.LoadFileStore(ctx, key, rules)
	if err != nil {
		t.Fatal(err)
	}
	if a, err := ready.ListAssignments(ctx); err != nil || len(a) != 3 {
		t.Fatal(a, err)
	}
	if _, err := db.LoadFileStore(ctx, make([]byte, 32), rules); err == nil || errors.Is(err, ErrServiceMigrationRequired) {
		t.Fatal("wrong installation key treated as pending migration", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE mpcrm_filestore.repairs DROP COLUMN job_id`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.LoadFileStore(ctx, key, rules); err == nil || errors.Is(err, ErrServiceMigrationRequired) {
		t.Fatal("lost repair job IDs treated as an older queue", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE mpcrm_filestore.repairs ADD COLUMN job_id uuid NOT NULL UNIQUE;
 DELETE FROM mpcrm_filestore.assignments WHERE purpose='logs'`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.LoadFileStore(ctx, key, rules); err == nil || errors.Is(err, ErrServiceMigrationRequired) {
		t.Fatal("lost assignment treated as pending migration", err)
	}
}
