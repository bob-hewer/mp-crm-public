package postgres

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/iam"
)

const (
	accountCredentials = accountNamespace + ".credentials"
	loginAdmissions    = accountNamespace + ".login_admissions"
)

var activeHuman = accountUsers + " u JOIN " + accountIdentities + " i ON i.id=u.id AND i.object_key='User' AND u." + attr("userType") + "='user' JOIN " + accountCredentials + " c ON c.user_id=u.id AND c.blocked_at IS NULL"

// Upgrade legacy User rows once in the publication transaction. No credential
// remains in a metadata-defined field, even if its presentation later changes.
func reconcileCredentials(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass
 AND attname='credential_stores' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+accountCredentials+`(
 user_id uuid PRIMARY KEY REFERENCES `+accountUsers+` ON DELETE CASCADE,
 verifier text NOT NULL CHECK(verifier<>''),version bigint NOT NULL DEFAULT 1 CHECK(version>0),
 blocked_at timestamptz,reset_digest bytea UNIQUE CHECK(octet_length(reset_digest)=32),
 reset_issuer uuid,reset_expires timestamptz,
 CHECK((reset_digest IS NULL)=(reset_expires IS NULL) AND (reset_digest IS NULL)=(reset_issuer IS NULL)));
 CREATE TABLE `+loginAdmissions+`(digest bytea PRIMARY KEY CHECK(octet_length(digest)=32),token uuid NOT NULL,deadline timestamptz NOT NULL);
 CREATE INDEX ON `+loginAdmissions+`(deadline);
 INSERT INTO `+accountCredentials+`(user_id,verifier) SELECT id,`+attr("passwordHash")+` FROM `+accountUsers+`
 WHERE `+attr("userType")+`='user' AND `+attr("passwordHash")+` IS NOT NULL;
 UPDATE `+accountUsers+` SET `+attr("passwordHash")+`=NULL WHERE `+attr("passwordHash")+` IS NOT NULL;
 ALTER TABLE `+accountRegistration+` ADD COLUMN credential_stores oid[];
 UPDATE `+accountRegistration+` SET credential_stores=ARRAY['`+accountCredentials+`'::regclass::oid,'`+loginAdmissions+`'::regclass::oid] WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN credential_stores SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT credential_stores=ARRAY[pg_catalog.to_regclass($1)::oid,pg_catalog.to_regclass($2)::oid]
 FROM `+accountRegistration+` WHERE singleton`, accountCredentials, loginAdmissions).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("credential tables missing or replaced")
	}
	return reconcileCredentialEmails(ctx, tx)
}

// Keep sign-in addresses out of generic User projections and history. The
// installation marker distinguishes an earlier schema from lost email data.
func reconcileCredentialEmails(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='credential_email_installed' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		// Old normalized email logins keep both their login and account ID.
		// Use the same unique index for them and all subsequent registrations.
		if _, err := tx.Exec(ctx, `ALTER TABLE `+accountCredentials+` ADD COLUMN email text
 CHECK (email=lower(email COLLATE "C") AND position('@' IN email)>1);
 UPDATE `+accountCredentials+` c SET email=lower(u.`+attr("login")+` COLLATE "C")
 FROM `+accountUsers+` u WHERE c.user_id=u.id AND u.`+attr("login")+` LIKE '%@%';
 ALTER TABLE `+accountCredentials+` ADD CONSTRAINT credentials_email_key UNIQUE(email);
 ALTER TABLE `+accountRegistration+` ADD COLUMN credential_email_installed boolean NOT NULL DEFAULT true CHECK (credential_email_installed)`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(
 SELECT FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_constraint c
 ON c.conrelid=a.attrelid AND c.conkey=ARRAY[a.attnum]
 WHERE a.attrelid=$1::regclass AND a.attname='email' AND NOT a.attisdropped
 AND a.atttypid='text'::regtype AND c.contype='u' AND c.conname='credentials_email_key')`, accountCredentials).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("credential email storage or uniqueness constraint missing")
	}
	return nil
}

type credentialSnapshot struct {
	id, verifier string
	version      int64
}

// Both identifiers share one admission key and one failure counter, even
// while the account is disabled. Unknown addresses keep their own counter.
func canonicalLogin(ctx context.Context, db rowReader, identifier string) (string, error) {
	if !strings.Contains(identifier, "@") {
		return identifier, nil
	}
	var login string
	err := db.QueryRow(ctx, `SELECT u.`+attr("login")+` FROM `+accountCredentials+` c
 JOIN `+accountUsers+` u ON u.id=c.user_id WHERE c.email=$1`, identifier).Scan(&login)
	if errors.Is(err, pgx.ErrNoRows) {
		return identifier, nil
	}
	return login, err
}

func readCredential(ctx context.Context, db rowReader, login string) (credentialSnapshot, error) {
	var c credentialSnapshot
	err := db.QueryRow(ctx, `SELECT u.id::text,c.verifier,c.version FROM `+activeHuman+`
 WHERE u.`+attr("login")+`=$1 AND u.id<>$2`, login, iam.SystemUserID).Scan(&c.id, &c.verifier, &c.version)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, iam.ErrInvalidCredential
	}
	return c, err
}

// Check the authoritative session in the same round trip as account state.
// A cached entry cannot bridge a revocation and an immediate unblock.
func (r *AccountRepository) IsCurrentSession(ctx context.Context, subject, token string) (bool, error) {
	id, ok := humanPrincipal(iam.Principal{SubjectID: subject})
	if !ok || token == "" {
		return false, nil
	}
	var valid bool
	err := r.pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+activeHuman+`
 JOIN mpcrm_web_sessions s ON s.subject_id=u.id::text
 WHERE u.id=$1 AND s.digest=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())`, id, iam.SessionDigest(token)).Scan(&valid)
	return valid, err
}
