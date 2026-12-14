package postgres

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func authorizeRecord(ctx context.Context, tx pgx.Tx, p iam.Principal, object, action string) error {
	return (&recordTx{ctx: ctx, Tx: tx, actor: p}).authorizeRecord(object, action)
}

func TestRecordKeyStorageAndTransactionalAuthorization(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, c, true); err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	reg := iam.NewRegistration(accounts)
	if err = reg.Register(ctx, "initialadmin", "adequate test password", nil); err != nil {
		t.Fatal(err)
	}
	adminID, _, err := accounts.Credential(ctx, "initialadmin")
	if err != nil {
		t.Fatal(err)
	}
	admin := iam.Principal{SubjectID: adminID}
	// Simulate the last released IAM schema on an existing, sealed installation.
	if _, err = pool.Exec(ctx, `ALTER TABLE mpcrm_iam.registration DROP COLUMN api_key_store, DROP COLUMN webhook_store; DROP TABLE `+webhookSubscriptions+`; DROP TABLE mpcrm_iam.record_keys`); err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, c, false); err != nil {
		t.Fatal("upgrade", err)
	}
	if available, err := reg.Available(ctx); err != nil || available {
		t.Fatal("setup reopened", available, err)
	}
	for _, scopes := range [][]string{nil, {"metadata:write"}, {"records:read", "records:read"}} {
		if _, err := accounts.IssueRecordKey(ctx, admin, "Client", scopes); !errors.Is(err, iam.ErrInvalidKeyRequest) {
			t.Fatal(scopes, err)
		}
	}
	issued, err := accounts.IssueRecordKey(ctx, admin, "Testing", []string{"records:read"})
	if err != nil {
		t.Fatal(err)
	}
	p, err := accounts.AuthenticateKey(ctx, issued.Token)
	if err != nil || p.KeyID != issued.ID || p.SubjectID != issued.UserID || p.SubjectID == admin.SubjectID {
		t.Fatal(p, err)
	}
	if _, err := accounts.IssueRecordKey(ctx, p, "C", []string{}); !errors.Is(err, iam.ErrKeyForbidden) {
		t.Fatal(err)
	}
	if _, err := accounts.AuthenticateKey(ctx, "not-a-key"); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	var ok bool
	if err = pool.QueryRow(ctx, `SELECT a_user_type='api' AND a_login IS NULL AND a_password_hash IS NULL AND a_created_by_id=$2 FROM mpcrm_data.obj_user WHERE id=$1`, p.SubjectID, adminID).Scan(&ok); err != nil || !ok {
		t.Fatal("api identity", err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if err = authorizeRecord(ctx, tx, p, "Deal", "read"); err != nil {
		t.Fatal(err)
	}
	if err = authorizeRecord(ctx, tx, p, "Deal", "create"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("scope escalation", err)
	}
	fake := p
	fake.KeyScopes = []string{"records:write"}
	if err = authorizeRecord(ctx, tx, fake, "Deal", "create"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("forged scope", err)
	}
	if err = authorizeRecord(ctx, tx, admin, "User", "update"); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("mutated system user", err)
	}
	if err = authorizeRecord(ctx, tx, iam.Principal{SubjectID: p.SubjectID}, "Deal", "read"); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("api user appeared as browser user", err)
	}
	if err = authorizeRecord(ctx, tx, admin, "Deal", "create"); err != nil {
		t.Fatal(err)
	}
	// An authorized operation holds the credential row until its commit.
	cancelCtx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
	err = accounts.RevokeRecordKey(cancelCtx, admin, p.KeyID)
	cancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("revocation bypassed in-flight operation", err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := accounts.RotateRecordKey(ctx, p, p.KeyID); !errors.Is(err, iam.ErrKeyForbidden) {
		t.Fatal("API user rotated its own credential", err)
	}
	rotated, err := accounts.RotateRecordKey(ctx, admin, p.KeyID)
	if err != nil || rotated.ID != issued.ID || rotated.UserID != issued.UserID || rotated.Token == issued.Token || len(rotated.Scopes) != 1 || rotated.Scopes[0] != iam.RecordReadScope {
		t.Fatal("rotation must preserve the identity and scopes", err)
	}
	if _, err = accounts.AuthenticateKey(ctx, issued.Token); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("old token still authenticates", err)
	}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return authorizeRecord(ctx, tx, p, "Deal", "read") })
	if !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("old authentication proof survived rotation", err)
	}
	p, err = accounts.AuthenticateKey(ctx, rotated.Token)
	if err != nil {
		t.Fatal(err)
	}
	if err = accounts.RevokeRecordKey(ctx, admin, p.KeyID); err != nil {
		t.Fatal(err)
	}
	if _, err := accounts.AuthenticateKey(ctx, rotated.Token); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("revoked credential returned", err)
	}
	if _, err := accounts.RotateRecordKey(ctx, admin, p.KeyID); !errors.Is(err, iam.ErrKeyNotFound) {
		t.Fatal("rotation reactivated a revoked key", err)
	}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return authorizeRecord(ctx, tx, p, "Deal", "read") })
	if !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("stale principal accepted", err)
	}
	empty, err := accounts.IssueRecordKey(ctx, admin, "No data", []string{})
	if err != nil {
		t.Fatal(err)
	}
	keys, err := accounts.ListRecordKeys(ctx, admin, "", 1, 0)
	if err != nil || len(keys.Items) != 1 || keys.Items[0].ID != empty.ID || keys.Items[0].RevokedAt != nil ||
		keys.Items[0].Scopes == nil || !keys.More {
		t.Fatal("first page of active and revoked integrations", keys, err)
	}
	keys, err = accounts.ListRecordKeys(ctx, admin, "eST", 10, 0)
	if err != nil || len(keys.Items) != 1 || keys.Items[0].ID != issued.ID || keys.Items[0].UserID != issued.UserID ||
		keys.Items[0].Name != "Testing" || keys.Items[0].RevokedAt == nil || keys.More {
		t.Fatal("revoked integration missing from search", keys, err)
	}
	p, err = accounts.AuthenticateKey(ctx, empty.Token)
	if err != nil {
		t.Fatal(err)
	}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return authorizeRecord(ctx, tx, p, "Deal", "read") })
	if !errors.Is(err, records.ErrForbidden) {
		t.Fatal("empty scopes", err)
	}
	// Only dedicated API users with live credentials authenticate. An ordinary
	// invited account passes identity checks but cannot create or revoke keys.
	invite, err := accounts.IssueInvitation(ctx, admin, "ordinaryuser", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = reg.Register(ctx, "ordinaryuser", "adequate test password", &invite); err != nil {
		t.Fatal(err)
	}
	ordinaryID, _, err := accounts.Credential(ctx, "ordinaryuser")
	if err != nil {
		t.Fatal(err)
	}
	ordinary := iam.Principal{SubjectID: ordinaryID}
	if _, err := accounts.IssueRecordKey(ctx, ordinary, "Client", []string{}); !errors.Is(err, iam.ErrKeyForbidden) {
		t.Fatal("ordinary account issued a key", err)
	}
	if _, err := accounts.ListRecordKeys(ctx, ordinary, "", 10, 0); !errors.Is(err, iam.ErrKeyForbidden) {
		t.Fatal("ordinary account listed integrations", err)
	}
	if err := accounts.RevokeRecordKey(ctx, ordinary, p.KeyID); !errors.Is(err, iam.ErrKeyForbidden) {
		t.Fatal("ordinary account revoked a key", err)
	}
	if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return authorizeRecord(ctx, tx, ordinary, "Deal", "update") }); err != nil {
		t.Fatal("unexpected rejection at the credential boundary", err)
	}
	if _, err = pool.Exec(ctx, `UPDATE mpcrm_data.obj_user SET a_user_type='user' WHERE id=$1`, p.SubjectID); err != nil {
		t.Fatal(err)
	}
	if _, err := accounts.AuthenticateKey(ctx, empty.Token); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("old key accepted for human user", err)
	}
	if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return authorizeRecord(ctx, tx, p, "Deal", "read") }); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("changed user type ignored", err)
	}
	if _, err := pool.Exec(ctx, "DROP TABLE mpcrm_iam.record_keys CASCADE"); err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, c, false); err == nil {
		t.Fatal("lost credential store silently recreated")
	}
}
