package postgres

import (
	"context"
	"errors"
	"net/netip"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func TestAccountCredentialLifecycle(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	accounts := db.Accounts()
	sessionRepo := db.SessionRepository()
	if err := sessionRepo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	sessions := iam.NewSessionManager(sessionRepo, nil, time.Hour, false)
	const name = "member.login"
	const initial = "initial test password"
	const changed = "changed test password"
	const restored = "restored test password"
	invite, err := accounts.IssueInvitation(ctx, admin, name, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = iam.NewRegistration(accounts).Register(ctx, name, initial, &invite); err != nil {
		t.Fatal(err)
	}
	id, hash, err := accounts.Credential(ctx, name)
	if err != nil || hash == "" {
		t.Fatal(err)
	}
	var exposed bool
	if err = pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+accountUsers+` WHERE `+attr("passwordHash")+` IS NOT NULL)`).Scan(&exposed); err != nil || exposed {
		t.Fatal("credential remained in User", err)
	}
	member := iam.Principal{SubjectID: id}
	if _, _, err := accounts.IssuePasswordReset(ctx, member, admin.SubjectID); !errors.Is(err, access.ErrForbidden) {
		t.Fatal(err)
	}
	if err = accounts.SetAccountBlocked(ctx, admin, admin.SubjectID, true); !errors.Is(err, access.ErrForbidden) {
		t.Fatal(err)
	}
	ip := netip.MustParseAddr("192.0.2.65")
	login := func(pass string, expected error) iam.Grant {
		t.Helper()
		l := iam.NewPasswordLogin(accounts, sessions.Issue)
		c, err := l.PrepareLogin(ctx, ip)
		if err != nil {
			t.Fatal(err)
		}
		g, err := l.Login(ctx, ip, c.Token, name, pass)
		if !errors.Is(err, expected) {
			t.Fatal(err, expected)
		}
		return g
	}
	check := func(g iam.Grant, live bool) {
		t.Helper()
		ok, err := accounts.IsCurrentSession(ctx, id, g.Token)
		if err != nil || ok != live {
			t.Fatal(ok, live, err)
		}
		s, err := sessions.CheckSession(ctx, g.Token)
		if live && (err != nil || s.Principal.SubjectID != id || s.CSRFToken != g.CSRFToken) || !live && !errors.Is(err, iam.ErrInvalidCredential) {
			t.Fatal(live, err)
		}
	}
	a, b := login(initial, nil), login(initial, nil)
	rotated, err := sessions.Rotate(ctx, a.Token)
	if err != nil || rotated.Token == a.Token || rotated.CSRFToken == a.CSRFToken || !rotated.ExpiresAt.Equal(a.ExpiresAt) {
		t.Fatal("rotation", err)
	}
	check(a, false)
	check(rotated, true)
	if _, err = sessions.Rotate(ctx, a.Token); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	if err = accounts.ChangePassword(ctx, member, ip, "wrong", changed); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	check(b, true)
	if err = accounts.ChangePassword(ctx, member, ip, initial, changed); err != nil {
		t.Fatal(err)
	}
	check(rotated, false)
	check(b, false)
	login(initial, iam.ErrInvalidCredential)
	session := login(changed, nil)
	issue := func() string {
		t.Helper()
		key, at, err := accounts.IssuePasswordReset(ctx, admin, id)
		if err != nil || key == "" || time.Until(at) < 50*time.Minute {
			t.Fatal("reset issue", err)
		}
		return key
	}
	expired := issue()
	if _, err = pool.Exec(ctx, `UPDATE `+accountCredentials+` SET reset_expires=now()-interval '1 second' WHERE user_id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if err = accounts.ResetPassword(ctx, expired, restored); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	old, fresh := issue(), issue()
	if err = accounts.ResetPassword(ctx, old, restored); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	if err = accounts.ResetPassword(ctx, fresh, "short"); !errors.Is(err, iam.ErrInvalidRegistration) {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- accounts.ResetPassword(ctx, fresh, restored) }()
	}
	first, second := <-results, <-results
	if first == nil {
		first, second = second, first
	}
	if !errors.Is(first, iam.ErrInvalidCredential) || second != nil {
		t.Fatal(first, second)
	}
	check(session, false)
	session = login(restored, nil)
	fresh = issue()
	if err = accounts.SetAccountBlocked(ctx, admin, id, true); err != nil {
		t.Fatal(err)
	}
	check(session, false)
	login(restored, iam.ErrInvalidCredential)
	if ok, err := accounts.IsHumanUser(ctx, id); err != nil || ok {
		t.Fatal(ok, err)
	}
	if err = repo.CanOpenDraft(ctx, member, "Role"); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("blocked actor authorized", err)
	}
	if _, _, err := accounts.IssuePasswordReset(ctx, admin, id); !errors.Is(err, records.ErrNotFound) {
		t.Fatal(err)
	}
	// The administrator dialog resolves the exact login before unblocking.
	// A block disables authentication but keeps the User record discoverable.
	page, err := repo.Query(ctx, admin, "User", records.Query{
		Fields: []string{"name", "login"}, Limit: 2,
		Filter: []byte(`{"field":"login","op":"eq","value":"member.login"}`),
	})
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != id || page.Items[0].Values["login"] != name {
		t.Fatal("account lookup for unlock", err)
	}
	if err = accounts.SetAccountBlocked(ctx, admin, id, false); err != nil {
		t.Fatal(err)
	}
	check(session, false)
	if err = accounts.ResetPassword(ctx, fresh, changed); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	session = login(restored, nil)
	if err = accounts.RevokeSessions(ctx, member); err != nil {
		t.Fatal(err)
	}
	check(session, false)
}

func TestLoginRechecksCredentialBeforeAndDuringSessionIssue(t *testing.T) {
	ctx := t.Context()
	_, pool, p := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	accounts := db.Accounts()
	sessions := db.SessionRepository()
	if err := sessions.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	manager := iam.NewSessionManager(sessions, nil, time.Hour, false)
	ip := netip.MustParseAddr("192.0.2.7")
	const password = "records account password!"
	const next = "new version password!"
	_, err := accounts.AttemptPasswordLogin(ctx, ip, "recordadmin", func(id, hash string) (bool, error) {
		if pool.Stat().AcquiredConns() != 0 {
			t.Fatal("Argon2id retained a database connection")
		}
		if err := accounts.RevokeSessions(ctx, p); err != nil {
			t.Fatal(err)
		}
		return iam.VerifyPassword(ctx, password, hash)
	})
	if !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("stale verified credential accepted", err)
	}
	login := iam.NewPasswordLogin(accounts, func(ctx context.Context, id, source, agent string) (iam.Grant, error) {
		// Simulate a password change after admission was finalized, immediately
		// before the durable session insert.
		if err := accounts.ChangePassword(ctx, p, ip, password, next); err != nil {
			t.Fatal(err)
		}
		return manager.Issue(ctx, id, source, agent)
	})
	challenge, err := login.PrepareLogin(ctx, ip)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = login.Login(ctx, ip, challenge.Token, "recordadmin", password); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("stale session issued", err)
	}
	var count int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_web_sessions`).Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
}

func TestAccountCredentialUpgrade(t *testing.T) {
	ctx := t.Context()
	records, pool, p := recordFixture(t, nil)
	err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE `+accountUsers+` u SET `+attr("passwordHash")+`=c.verifier FROM `+accountCredentials+` c WHERE c.user_id=u.id;
 DROP TABLE `+accountCredentials+`,`+loginAdmissions+`;
 ALTER TABLE `+accountRegistration+` DROP COLUMN credential_stores, DROP COLUMN credential_email_installed`)
		if err != nil {
			return err
		}
		if err = reconcileCredentials(ctx, tx); err != nil {
			return err
		}
		if err = reconcileCredentials(ctx, tx); err != nil {
			return err
		}
		c, err := readCredential(ctx, tx, "recordadmin")
		if err != nil || c.id != p.SubjectID || c.version != 1 {
			return errors.New("legacy account did not migrate")
		}
		var cleared bool
		if err = tx.QueryRow(ctx, `SELECT `+attr("passwordHash")+` IS NULL FROM `+accountUsers+` WHERE id=$1`, p.SubjectID).Scan(&cleared); err != nil || !cleared {
			return errors.New("legacy password field retained")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	// A database from before separate email addresses can have both kinds
	// of login. Preserve private credentials, public names and versions.
	db := &Service{sessionPool: pool}
	accounts := db.Accounts()
	const email = "prior@example.org"
	key, err := accounts.IssueInvitation(ctx, p, email, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = iam.NewRegistration(accounts).Register(ctx, email, "prior account password", &key); err != nil {
		t.Fatal(err)
	}
	id, verifier, err := accounts.Credential(ctx, email)
	if err != nil {
		t.Fatal(err)
	}
	member := iam.Principal{SubjectID: id}
	before, err := records.Profile(ctx, member)
	if err != nil {
		t.Fatal(err)
	}
	before, err = records.UpdateProfile(ctx, member, iam.ProfileChange{Name: "Original Name", Version: before.Version})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE `+accountCredentials+` DROP COLUMN email;
 ALTER TABLE `+accountRegistration+` DROP COLUMN credential_email_installed`); err != nil {
		t.Fatal(err)
	}
	catalog := records.snapshot()
	if err = db.VerifyCatalog(ctx, catalog); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("pre-email schema must require explicit migration", err)
	}
	for range 2 {
		if err = db.PublishCatalog(ctx, catalog, false); err != nil {
			t.Fatal("email migration", err)
		}
		if err = db.VerifyCatalog(ctx, catalog); err != nil {
			t.Fatal(err)
		}
	}
	if after, err := records.Profile(ctx, member); err != nil || after != before || after.Email != email {
		t.Fatal("migration changed existing profile", after, err)
	}
	if after, err := records.Profile(ctx, p); err != nil || after.Email != "" {
		t.Fatal("invented email for an existing username", err)
	}
	if got, hash, err := accounts.Credential(ctx, email); err != nil || got != id || hash != verifier {
		t.Fatal("migration changed account or credential", err)
	}
	const reserved = "fixed.account"
	key, err = accounts.IssueInvitation(ctx, p, reserved, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	identity := iam.RegistrationIdentity{Login: reserved, Name: "Another Name", Email: "PRIOR@example.org"}
	err = iam.NewRegistration(accounts).RegisterProfile(ctx, identity, "another account password", &key)
	var conflict *iam.RegistrationError
	if !errors.Is(err, iam.ErrRegistrationConflict) || !errors.As(err, &conflict) || conflict.Field != "email" {
		t.Fatal("legacy email login was not reserved", err)
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE `+accountCredentials+` DROP COLUMN email`); err != nil {
		t.Fatal(err)
	}
	if err = db.VerifyCatalog(ctx, catalog); err == nil || errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("lost email data must block startup", err)
	}
	if err = db.PublishCatalog(ctx, catalog, false); err == nil {
		t.Fatal("publication recreated a lost email column")
	}
}
