package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
)

const accountNamespace = "mpcrm_iam"
const accountRegistration = accountNamespace + ".registration"
const administrators = accountNamespace + ".administrators"
const invitations = accountNamespace + ".invitations"

// Account data uses the published User record. The registration seal, grants
// and invitation digests belong to IAM and survive ordinary account deletion.
var accountUsers = pgx.Identifier{migrations.Namespace, schema.ObjectTable("User")}.Sanitize()
var accountIdentities = pgx.Identifier{migrations.Namespace, schema.IdentityTable}.Sanitize()

func reconcileAccounts(ctx context.Context, tx pgx.Tx, first bool) error {
	if first {
		_, err := tx.Exec(ctx, `CREATE SCHEMA `+accountNamespace+`;
CREATE TABLE `+accountRegistration+` (singleton boolean PRIMARY KEY CHECK(singleton), sealed boolean NOT NULL);
INSERT INTO `+accountRegistration+` VALUES(true,false);
CREATE TABLE `+administrators+` (user_id uuid PRIMARY KEY REFERENCES `+accountUsers+`(id) ON DELETE CASCADE);
CREATE TABLE `+invitations+` (digest bytea PRIMARY KEY CHECK(octet_length(digest)=32), login text NOT NULL, expires_at timestamptz NOT NULL, issuer uuid NOT NULL REFERENCES `+accountUsers+`(id) ON DELETE CASCADE)`)
		if err != nil {
			return fmt.Errorf("install account repository: %w", err)
		}
	}
	// Whole-system transfer is a one-time installation operation even
	// when the archive leaves the catalog and identity count unchanged.
	var hasTransferSeal bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='archive_restored' AND NOT attisdropped)`, accountRegistration).Scan(&hasTransferSeal); err != nil {
		return err
	}
	if !hasTransferSeal {
		if _, err := tx.Exec(ctx, "ALTER TABLE "+accountRegistration+" ADD COLUMN archive_restored boolean NOT NULL DEFAULT false"); err != nil {
			return err
		}
	}
	return checkAccountStores(ctx, tx, true)
}

func checkAccountStores(ctx context.Context, tx pgx.Tx, migrate bool) error {
	// Verify that the singleton and both private relations are still present on
	// replay. Only a genuinely new CRM installation can create an open seal.
	var sealed bool
	err := tx.QueryRow(ctx, `SELECT sealed FROM `+accountRegistration+` WHERE singleton AND (SELECT count(*) FROM `+accountRegistration+`)=1`).Scan(&sealed)
	if err != nil {
		return fmt.Errorf("verify account registration seal: %w", err)
	}
	_, err = tx.Exec(ctx, `SELECT a.user_id,i.digest,i.login,i.expires_at,i.issuer FROM `+administrators+` a CROSS JOIN `+invitations+` i LIMIT 0`)
	if err != nil {
		return err
	}
	if err := checkRecordKeys(ctx, tx, migrate); err != nil {
		return err
	}
	if err := reconcilePreferences(ctx, tx); err != nil {
		return err
	}
	if err := reconcileCredentials(ctx, tx); err != nil {
		return err
	}
	return reconcileLoginGuard(ctx, tx)
}

type AccountRepository struct {
	preferences preferences.Cache
	catalog     catalogSnapshot
	pool        *pgxpool.Pool
	loginLimits iam.LoginLimits
}

func (s *Service) Accounts() *AccountRepository {
	return &AccountRepository{pool: s.sessionPool, loginLimits: iam.DefaultLoginLimits()}
}

var _ iam.RegistrationStore = (*AccountRepository)(nil)

type rowReader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}
type accountTransaction struct{ tx pgx.Tx }

func registrationState(ctx context.Context, db rowReader) (iam.RegistrationState, error) {
	var state iam.RegistrationState
	err := db.QueryRow(ctx, `SELECT NOT sealed,
 NOT EXISTS(SELECT FROM `+accountUsers+` WHERE `+schema.AttributeColumn("userType")+`='user'),
 NOT EXISTS(SELECT FROM `+accountIdentities+` WHERE object_key<>'User' AND (object_key<>'Role' OR id<>$1))
 FROM `+accountRegistration+` WHERE singleton`, metadata.GeneralRoleID).Scan(&state.NeverCompleted, &state.NoUsers, &state.NoBusinessData)
	return state, err
}
func (r *AccountRepository) State(ctx context.Context) (iam.RegistrationState, error) {
	return registrationState(ctx, r.pool)
}
func (a accountTransaction) State(ctx context.Context) (iam.RegistrationState, error) {
	return registrationState(ctx, a.tx)
}
func (r *AccountRepository) WithRegistrationLock(ctx context.Context, fn func(iam.RegistrationTx) error) error {
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		// Every CRM record needs an identity. This lock conflicts with ordinary
		// INSERT/UPDATE/DELETE even when there are no business rows to lock yet.
		if _, err := tx.Exec(ctx, `LOCK TABLE `+accountIdentities+`, `+accountUsers+` IN SHARE ROW EXCLUSIVE MODE`); err != nil {
			return err
		}
		var sealed bool
		if err := tx.QueryRow(ctx, `SELECT sealed FROM `+accountRegistration+` WHERE singleton FOR UPDATE`).Scan(&sealed); err != nil {
			return err
		}
		return fn(accountTransaction{tx})
	})
}
func (a accountTransaction) SealRegistration(ctx context.Context) error {
	tag, err := a.tx.Exec(ctx, `UPDATE `+accountRegistration+` SET sealed=true WHERE singleton`)
	if err == nil && tag.RowsAffected() != 1 {
		return errors.New("registration seal missing")
	}
	return err
}

func (a accountTransaction) createHuman(ctx context.Context, identity iam.RegistrationIdentity, verifier string) (string, error) {
	var id string
	if err := a.tx.QueryRow(ctx, `INSERT INTO `+accountIdentities+` (id, object_key) VALUES(pg_catalog.gen_random_uuid(),'User') RETURNING id::text`).Scan(&id); err != nil {
		return "", err
	}
	col := schema.AttributeColumn
	_, err := a.tx.Exec(ctx, `INSERT INTO `+accountUsers+` (id,`+col("name")+`,`+col("userType")+`,`+col("login")+`,`+col("createdAt")+`,`+col("updatedAt")+`,`+col("createdById")+`,`+col("updatedById")+`)
 VALUES ($1,$2,'user',$3,now(),now(),$4,$4)`, id, identity.Name, identity.Login, iam.SystemUserID)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return "", &iam.RegistrationError{Field: "login", Err: iam.ErrRegistrationConflict}
	}
	if err != nil {
		return "", err
	}
	_, err = a.tx.Exec(ctx, `INSERT INTO `+accountCredentials+` (user_id,verifier,email)
 VALUES($1,$2,nullif($3,''))`, id, verifier, identity.Email)
	if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "credentials_email_key" {
		return "", &iam.RegistrationError{Field: "email", Err: iam.ErrRegistrationConflict}
	}
	return id, err
}

func (a accountTransaction) CreateAdministrator(ctx context.Context, identity iam.RegistrationIdentity, verifier string) error {
	id, err := a.createHuman(ctx, identity, verifier)
	if err != nil {
		return err
	}
	_, err = a.tx.Exec(ctx, `INSERT INTO `+administrators+` (user_id) VALUES($1)`, id)
	return err
}

func (r *AccountRepository) InvitationTarget(ctx context.Context, key string) (string, error) {
	digest := sha256.Sum256([]byte(key))
	var target string
	err := r.pool.QueryRow(ctx, `SELECT login FROM `+invitations+`
 WHERE digest=$1 AND expires_at>clock_timestamp()`, digest[:]).Scan(&target)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", iam.ErrInvalidInvitation
	}
	return target, err
}

func (a accountTransaction) CreateInvitedAccount(ctx context.Context, identity iam.RegistrationIdentity, verifier, key string) error {
	digest := sha256.Sum256([]byte(key))
	// Each stored target is either an email or a username. Recheck the
	// binding and expiry here, after hashing and under the registration lock.
	tag, err := a.tx.Exec(ctx, `DELETE FROM `+invitations+`
 WHERE digest=$1 AND (login=$2 OR login=nullif($3,'')) AND expires_at>clock_timestamp()`,
		digest[:], identity.Login, identity.Email)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return iam.ErrInvalidInvitation
	}
	_, err = a.createHuman(ctx, identity, verifier)
	return err
}

// Credential is used only by the browser password verifier after normalization.
func (r *AccountRepository) Credential(ctx context.Context, normalizedLogin string) (string, string, error) {
	return lookupCredential(ctx, r.pool, normalizedLogin)
}

func lookupCredential(ctx context.Context, db rowReader, normalizedLogin string) (string, string, error) {
	login, err := canonicalLogin(ctx, db, normalizedLogin)
	if err != nil {
		return "", "", err
	}
	c, err := readCredential(ctx, db, login)
	return c.id, c.verifier, err
}
func humanPrincipal(p iam.Principal) (pgtype.UUID, bool) {
	var id pgtype.UUID
	if p.SubjectID == "" || p.SubjectID == iam.SystemUserID || p.KeyID != "" || len(p.KeyScopes) != 0 {
		return id, false
	}
	err := id.Scan(p.SubjectID)
	return id, err == nil
}

// IsHumanUser rechecks the published account type for an existing browser session.
func (r *AccountRepository) IsHumanUser(ctx context.Context, subjectID string) (bool, error) {
	id, valid := humanPrincipal(iam.Principal{SubjectID: subjectID})
	if !valid {
		return false, nil
	}
	var found bool
	err := r.pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM `+activeHuman+` WHERE u.id=$1 AND u.id<>$2)`, id, iam.SystemUserID).Scan(&found)
	return found, err
}
func adminQuery() string {
	return `SELECT FROM ` + activeHuman + ` JOIN ` + administrators + ` a ON a.user_id=u.id WHERE a.user_id=$1 AND u.id<>$2`
}

// Keep a live human administrator grant locked until the protected mutation commits.
func lockAdministrator(ctx context.Context, tx pgx.Tx, p iam.Principal, denied error) error {
	id, ok := humanPrincipal(p)
	if !ok {
		return denied
	}
	var allowed bool
	err := tx.QueryRow(ctx, "SELECT EXISTS ("+adminQuery()+" FOR SHARE OF a,u,i,c)", id, iam.SystemUserID).Scan(&allowed)
	if err != nil {
		return err
	}
	if !allowed {
		return denied
	}
	return nil
}

func (r *AccountRepository) IsAdministrator(ctx context.Context, p iam.Principal) (bool, error) {
	id, ok := humanPrincipal(p)
	if !ok {
		return false, nil
	}
	var allowed bool
	err := r.pool.QueryRow(ctx, `SELECT EXISTS (`+adminQuery()+`)`, id, iam.SystemUserID).Scan(&allowed)
	return allowed, err
}

// IssueInvitation is a service operation for ordinary human membership. It
// grants no administrator rights. Only the bearer receives the original key.
func (r *AccountRepository) IssueInvitation(ctx context.Context, issuer iam.Principal, login string, expiresAt time.Time) (string, error) {
	id, ok := humanPrincipal(issuer)
	if !ok {
		return "", iam.ErrInvalidCredential
	}
	name, err := iam.NormalizeLogin(login)
	if err != nil {
		return "", err
	}
	key := rand.Text()
	digest := sha256.Sum256([]byte(key))
	// Keep the administrator grant and active account locked until the
	// digest is durable. Ordinary registration consumes it in its own transaction.
	err = pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := lockAdministrator(ctx, tx, issuer, records.ErrForbidden); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO `+invitations+` (digest,login,expires_at,issuer)
 SELECT $1,$2,$3,$4 WHERE $3::timestamptz>clock_timestamp() AND NOT EXISTS
 (SELECT FROM `+accountUsers+` WHERE `+schema.AttributeColumn("login")+`=$2)
 AND NOT EXISTS (SELECT FROM `+accountCredentials+` WHERE email=$2)`, digest[:], name, expiresAt, id)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return iam.ErrInvalidInvitation
		}
		_, err = tx.Exec(ctx, "DELETE FROM "+invitations+" WHERE expires_at<=transaction_timestamp()")
		return err
	})
	if err != nil {
		return "", err
	}
	return key, nil
}
