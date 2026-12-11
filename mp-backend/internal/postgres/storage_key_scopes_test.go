package postgres

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
)

func TestStorageScopesUpgradeRetainsOldCredentials(t *testing.T) {
	_, pool, admin := recordFixture(t, nil)
	ctx := t.Context()
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "prior", []string{"records:read"})
	if err != nil {
		t.Fatal(err)
	}
	// Reproduce the previous released constraint on a disposable installation.
	if _, err = pool.Exec(ctx, "ALTER TABLE "+recordKeys+" DROP CONSTRAINT record_keys_storage_scopes, ADD CONSTRAINT record_keys_scopes_check CHECK (scopes <@ ARRAY['records:read','records:write']::text[] AND array_position(scopes,NULL) IS NULL)"); err != nil {
		t.Fatal(err)
	}
	if err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return reconcileRecordKeys(ctx, tx) }); err != nil {
		t.Fatal(err)
	}
	if _, err = accounts.AuthenticateKey(ctx, key.Token); err != nil {
		t.Fatal(err)
	}
	for _, purpose := range []string{"files", "backups", "logs"} {
		if _, err := accounts.IssueRecordKey(ctx, admin, purpose, []string{storage.KeyScope(purpose, "read"), storage.KeyScope(purpose, "write")}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = accounts.IssueRecordKey(ctx, admin, "invalid", []string{"storage:all:write"}); !errors.Is(err, iam.ErrInvalidKeyRequest) {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, "UPDATE "+recordKeys+" SET scopes=ARRAY['storage:all:write'] WHERE id=$1", key.ID); err == nil {
		t.Fatal("database accepted an unknown scope")
	}
}
