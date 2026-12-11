package postgres

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestAccountRegistrationAndInvitations(t *testing.T) {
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
	repo := db.Accounts()
	reg := iam.NewRegistration(repo)
	const pass = "adequate test password"
	if allowed, err := reg.Available(ctx); err != nil || !allowed {
		t.Fatal(allowed, err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO mpcrm_data.record_identity(id,object_key) VALUES('00000000-0000-4000-8000-000000000033','Example')`); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(ctx, "initialadmin", pass, nil); !errors.Is(err, iam.ErrInvitationRequired) {
		t.Fatal("business data allowed bootstrap", err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM mpcrm_data.record_identity WHERE object_key='Example'`); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(ctx, "initialadmin", "weak", nil); !errors.Is(err, iam.ErrInvalidRegistration) {
		t.Fatal(err)
	}
	results := make(chan error, 4)
	for range cap(results) {
		go func() { results <- reg.Register(ctx, " InitialAdmin ", pass, nil) }()
	}
	successes := 0
	for range cap(results) {
		if err := <-results; err == nil {
			successes++
		} else if !errors.Is(err, iam.ErrInvitationRequired) {
			t.Fatal(err)
		}
	}
	if successes != 1 {
		t.Fatal(successes)
	}
	id, verifier, err := repo.Credential(ctx, "initialadmin")
	if err != nil || id == "" || verifier == pass || verifier == "" {
		t.Fatal("missing/prohibited stored credential", err)
	}
	admin := iam.Principal{SubjectID: id}
	for _, account := range []struct {
		id    string
		human bool
	}{{id, true}, {iam.SystemUserID, false}, {"malformed", false}, {"c018b320-bb50-448c-bb08-57fc42bb8a36", false}} {
		if human, err := repo.IsHumanUser(ctx, account.id); err != nil || human != account.human {
			t.Fatal(account.id, human, err)
		}
	}
	if allowed, err := repo.CanManageMetadata(ctx, admin); err != nil || !allowed {
		t.Fatal(allowed, err)
	}
	for _, p := range []iam.Principal{{}, {SubjectID: iam.SystemUserID}, {SubjectID: id, KeyID: "api-key"}, {SubjectID: "bad"}} {
		if allowed, err := repo.CanManageMetadata(ctx, p); err != nil || allowed {
			t.Fatal(p, allowed, err)
		}
	}
	if _, _, err := repo.Credential(ctx, "unknownaccount"); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	if _, err := repo.IssueInvitation(ctx, iam.Principal{SubjectID: id, KeyID: "api"}, "inviteuser", time.Now().Add(time.Hour)); err == nil {
		t.Fatal("API principal invited a user")
	}
	invite, err := repo.IssueInvitation(ctx, admin, "InviteUser", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(ctx, "wronglogin", pass, &invite); !errors.Is(err, iam.ErrInvalidInvitation) {
		t.Fatal(err)
	}
	if err := reg.Register(ctx, "inviteuser", "weak", &invite); !errors.Is(err, iam.ErrInvalidRegistration) {
		t.Fatal(err)
	}
	if err := reg.Register(ctx, "inviteuser", pass, &invite); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(ctx, "inviteuser", pass, &invite); !errors.Is(err, iam.ErrInvalidInvitation) {
		t.Fatal("invitation replay", err)
	}
	invited, _, err := repo.Credential(ctx, "inviteuser")
	if err != nil {
		t.Fatal(err)
	}
	if allowed, err := repo.CanManageMetadata(ctx, iam.Principal{SubjectID: invited}); err != nil || allowed {
		t.Fatal("invite granted admin", allowed, err)
	}
	if _, err = repo.IssueInvitation(ctx, iam.Principal{SubjectID: invited}, "nextuser0", time.Now().Add(time.Hour)); err == nil {
		t.Fatal("invited user issued invitations")
	}
	stale, err := repo.IssueInvitation(ctx, admin, "lateuser0", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_iam.invitations SET expires_at=now()-interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(ctx, "lateuser0", pass, &stale); !errors.Is(err, iam.ErrInvalidInvitation) {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_data.obj_user SET a_user_type='api' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if ok, err := repo.CanManageMetadata(ctx, admin); err != nil || ok {
		t.Fatal("API account kept manager access", ok, err)
	}
	if human, err := repo.IsHumanUser(ctx, id); err != nil || human {
		t.Fatal("nonhuman browser session survived", err)
	}
	if _, _, err := repo.Credential(ctx, "initialadmin"); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("API credential found", err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM mpcrm_data.obj_user WHERE a_user_type <> 'system'; DELETE FROM mpcrm_data.record_identity WHERE object_key='User' AND id <> '00000000-0000-4000-8000-000000000001'`); err != nil {
		t.Fatal(err)
	}
	if allowed, err := reg.Available(ctx); err != nil || allowed {
		t.Fatal("deleted users reopened registration", allowed, err)
	}
	if err = db.PublishCatalog(ctx, c, false); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"administrators", "invitations", "registration"} {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, fmt.Sprintf("DROP TABLE mpcrm_iam.%s", table)); err != nil {
			t.Fatal(err)
		}
		if err := reconcileAccounts(ctx, tx, false); err == nil {
			t.Fatal("replay recreated or ignored missing", table)
		}
		if err := tx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `DELETE FROM mpcrm_iam.registration`); err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, c, false); err == nil {
		t.Fatal("publication repaired lost seal")
	}
	if open, err := reg.Available(ctx); err == nil || open {
		t.Fatal("lost seal reopened registration")
	}
}
