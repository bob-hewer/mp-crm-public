package postgres

import (
	"errors"
	"fmt"
	"net/netip"
	"testing"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestAccountEmailRegistration(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	db := &Service{sessionPool: pool}
	catalog, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, catalog, true); err != nil {
		t.Fatal(err)
	}
	repo := db.Accounts()
	reg := iam.NewRegistration(repo)
	records := db.Records(func() *metadata.Catalog { return catalog })
	const password = "adequate test password"
	owner := iam.RegistrationIdentity{Login: "First.Admin", Name: "  Иван Иванов  ", Email: "OWNER@example.com"}
	if err := reg.RegisterProfile(ctx, owner, password, nil); err != nil {
		t.Fatal(err)
	}
	id, _, err := repo.Credential(ctx, "first.admin")
	if err != nil {
		t.Fatal(err)
	}
	admin := iam.Principal{SubjectID: id}
	view, err := records.Profile(ctx, admin)
	if err != nil || view.Name != "Иван Иванов" || view.Login != "first.admin" || view.Email != "owner@example.com" {
		t.Fatal("administrator profile", view, err)
	}
	if ok, err := repo.IsAdministrator(ctx, admin); err != nil || !ok {
		t.Fatal("missing initial administrator", err)
	}
	if _, err := repo.IssueInvitation(ctx, admin, owner.Email, time.Now().Add(time.Hour)); !errors.Is(err, iam.ErrInvalidInvitation) {
		t.Fatal("invited existing email alias", err)
	}
	edited, err := records.UpdateProfile(ctx, admin, iam.ProfileChange{Name: "Иван А. Иванов", Version: view.Version})
	if err != nil || edited.Email != view.Email || edited.Login != view.Login || edited.Version != view.Version+1 {
		t.Fatal("name change affected login details", err)
	}
	row, err := records.Get(ctx, admin, "User", admin.SubjectID)
	if err != nil || row.Values["name"] != edited.Name || row.Values["login"] != view.Login {
		t.Fatal("User profile", err)
	}
	if _, visible := row.Values["email"]; visible {
		t.Fatal("private email appeared in User fields")
	}
	var beforeName string
	var disclosed bool
	if err := pool.QueryRow(ctx, `SELECT values_before->'columns'->>'name',
 position($3 IN (values_before::text || values_after::text))>0
 FROM `+recordChanges+` WHERE record_id=$1 AND version=$2`, id, edited.Version, view.Email).Scan(&beforeName, &disclosed); err != nil ||
		beforeName != view.Name || disclosed {
		t.Fatal("name history must preserve the initial name and exclude private email", err)
	}
	ip := netip.MustParseAddr("192.0.2.11")
	other := netip.MustParseAddr("192.0.2.12")
	for _, identifier := range []string{view.Email, view.Login} {
		got, err := repo.AttemptLogin(ctx, ip, identifier, func(subject, verifier string) (bool, error) {
			return iam.VerifyPassword(ctx, password, verifier)
		})
		if err != nil || got != id {
			t.Fatal("sign in by either identifier", err)
		}
	}
	limits := iam.DefaultLoginLimits()
	limits.Name = 2
	guarded := repo.WithLoginLimits(limits)
	bad := func(string, string) (bool, error) { return false, nil }
	if _, err = guarded.AttemptLogin(ctx, ip, view.Email, bad); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	if _, err = guarded.AttemptLogin(ctx, other, view.Login, bad); !errors.Is(err, iam.ErrLoginThrottled) {
		t.Fatal("independent attempts by username and email", err)
	}
	if _, err = guarded.AttemptLogin(ctx, ip, view.Email, func(string, string) (bool, error) {
		t.Fatal("email ignored a pending username cooldown")
		return true, nil
	}); !errors.Is(err, iam.ErrLoginThrottled) {
		t.Fatal(err)
	}

	invite := func(target string) string {
		t.Helper()
		key, err := repo.IssueInvitation(ctx, admin, target, time.Now().Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	conflict := func(err error, field string) {
		t.Helper()
		var problem *iam.RegistrationError
		if !errors.Is(err, iam.ErrRegistrationConflict) || !errors.As(err, &problem) || problem.Field != field {
			t.Fatal("missing field conflict", field, err)
		}
	}
	member := iam.RegistrationIdentity{Login: view.Login, Name: "Invited User", Email: "guest@example.org"}
	key := invite(member.Email)
	conflict(reg.RegisterProfile(ctx, member, password, &key), "login")
	if target, err := reg.PreviewInvitation(ctx, key); err != nil || target.Email != member.Email || target.Login != "" {
		t.Fatal("login conflict consumed invitation", target, err)
	}
	member.Login = "guest.member"
	if err := reg.RegisterProfile(ctx, member, password, &key); err != nil {
		t.Fatal(err)
	}
	if _, err := reg.PreviewInvitation(ctx, key); !errors.Is(err, iam.ErrInvalidInvitation) {
		t.Fatal("consumed invitation was still visible", err)
	}
	guest, _, err := repo.Credential(ctx, member.Email)
	if err != nil || guest == id {
		t.Fatal(err)
	}
	if profile, err := records.Profile(ctx, iam.Principal{SubjectID: guest}); err != nil ||
		profile.Name != member.Name || profile.Login != member.Login || profile.Email != member.Email {
		t.Fatal("invited profile", profile, err)
	}
	key = invite("fixed.username")
	member.Login = "fixed.username"
	conflict(reg.RegisterProfile(ctx, member, password, &key), "email")
	member.Email = "another@example.org"
	if err := reg.RegisterProfile(ctx, member, password, &key); err != nil {
		t.Fatal("email conflict consumed username invitation", err)
	}

	// Two unconsumed invitations may exist for the same email, but only
	// one transaction may bind it, even with different usernames.
	results := make(chan error, 2)
	keys := []string{invite("race@example.org"), invite("RACE@example.org")}
	for i, key := range keys {
		go func() {
			identity := iam.RegistrationIdentity{Login: fmt.Sprintf("member%d.user", i), Name: "Member", Email: "race@example.org"}
			results <- reg.RegisterProfile(ctx, identity, password, &key)
		}()
	}
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil {
		t.Fatal("no successful registration", first)
	}
	conflict(second, "email")
	var count int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM "+accountUsers+" WHERE "+attr("userType")+"='user'").Scan(&count); err != nil || count != 4 {
		t.Fatal("partial account after email conflict", count, err)
	}
}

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
	if allowed, err := repo.IsAdministrator(ctx, admin); err != nil || !allowed {
		t.Fatal(allowed, err)
	}
	for _, p := range []iam.Principal{{}, {SubjectID: iam.SystemUserID}, {SubjectID: id, KeyID: "api-key"}, {SubjectID: "bad"}} {
		if allowed, err := repo.IsAdministrator(ctx, p); err != nil || allowed {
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
	if allowed, err := repo.IsAdministrator(ctx, iam.Principal{SubjectID: invited}); err != nil || allowed {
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
	if ok, err := repo.IsAdministrator(ctx, admin); err != nil || ok {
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
