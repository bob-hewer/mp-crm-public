package postgres

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"net/netip"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func revokeSubject(ctx context.Context, tx pgx.Tx, id string) error {
	// A revocation and its credential change must commit together. Refuse a
	// missing or replaced session table, including during maintenance.
	if _, err := (&SessionRepository{}).checkData(ctx, tx, false); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE mpcrm_web_sessions SET revoked_at=clock_timestamp()
 WHERE subject_id=$1 AND revoked_at IS NULL`, id)
	return err
}

func (r *AccountRepository) RevokeSessions(ctx context.Context, p iam.Principal) error {
	id, ok := humanPrincipal(p)
	if !ok {
		return iam.ErrInvalidCredential
	}
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		// Invalidate a concurrent sign-in that has verified the old version but
		// has not yet inserted its session.
		tag, err := tx.Exec(ctx, `UPDATE `+accountCredentials+` SET version=version+1 WHERE user_id=$1 AND blocked_at IS NULL`, id)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return iam.ErrInvalidCredential
		}
		return revokeSubject(ctx, tx, p.SubjectID)
	})
}

func lockAccountAdmin(ctx context.Context, tx pgx.Tx, actor iam.Principal, target string) error {
	if _, ok := humanPrincipal(actor); !ok || !records.ValidID(target) || target == actor.SubjectID || target == iam.SystemUserID {
		return access.ErrForbidden
	}
	return lockAdministrator(ctx, tx, actor, access.ErrForbidden)
}

// Approval links must stay invalid if their issuer is later unblocked
// or appointed administrator again.
func withdrawAccountApprovals(ctx context.Context, tx pgx.Tx, issuer string) error {
	if _, err := tx.Exec(ctx, `UPDATE `+accountCredentials+` SET reset_digest=NULL,reset_issuer=NULL,reset_expires=NULL WHERE reset_issuer=$1`, issuer); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `DELETE FROM `+invitations+` WHERE issuer=$1`, issuer)
	return err
}

func (r *AccountRepository) SetAccountBlocked(ctx context.Context, p iam.Principal, target string, blocked bool) error {
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := lockAccountAdmin(ctx, tx, p, target); err != nil {
			return err
		}
		var old bool
		err := tx.QueryRow(ctx, `SELECT c.blocked_at IS NOT NULL FROM `+accountCredentials+` c JOIN `+accountUsers+` u ON u.id=c.user_id
 WHERE c.user_id=$1 AND u.`+attr("userType")+`='user' FOR UPDATE OF c`, target).Scan(&old)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrNotFound
		}
		if err != nil || old == blocked {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE `+accountCredentials+` SET version=version+1,
 blocked_at=CASE WHEN $2 THEN clock_timestamp() END,
 reset_digest=NULL,reset_issuer=NULL,reset_expires=NULL WHERE user_id=$1`, target, blocked)
		if err != nil {
			return err
		}
		if blocked {
			if err = withdrawAccountApprovals(ctx, tx, target); err != nil {
				return err
			}
		}
		return revokeSubject(ctx, tx, target)
	})
}

func (r *AccountRepository) IssuePasswordReset(ctx context.Context, p iam.Principal, target string) (string, time.Time, error) {
	key := rand.Text()
	digest := sha256.Sum256([]byte(key))
	var deadline time.Time
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := lockAccountAdmin(ctx, tx, p, target); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `UPDATE `+accountCredentials+` c SET reset_digest=$1,reset_issuer=$2,reset_expires=clock_timestamp()+interval '1 hour'
 FROM `+accountUsers+` u WHERE u.id=c.user_id AND c.user_id=$3 AND u.`+attr("userType")+`='user'
 AND c.blocked_at IS NULL RETURNING reset_expires`, digest[:], p.SubjectID, target).Scan(&deadline)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrNotFound
		}
		return err
	})
	if err != nil {
		return "", time.Time{}, err
	}
	return key, deadline.UTC(), nil
}

func (r *AccountRepository) ResetPassword(ctx context.Context, key, password string) error {
	if key == "" || len(key) > 128 {
		return iam.ErrInvalidCredential
	}
	digest := sha256.Sum256([]byte(key))
	var subject, issuer string
	var version int64
	err := r.pool.QueryRow(ctx, `SELECT c.user_id::text,c.version,c.reset_issuer::text FROM `+activeHuman+`
 WHERE c.reset_digest=$1 AND c.reset_expires>clock_timestamp()`, digest[:]).Scan(&subject, &version, &issuer)
	if errors.Is(err, pgx.ErrNoRows) {
		return iam.ErrInvalidCredential
	}
	if err != nil {
		return err
	}
	verifier, err := iam.HashPassword(ctx, password)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := lockAdministrator(ctx, tx, iam.Principal{SubjectID: issuer}, iam.ErrInvalidCredential); err != nil {
			return err
		}
		return setPassword(ctx, tx, subject, version, verifier, digest[:])
	})
}

func (r *AccountRepository) ChangePassword(ctx context.Context, p iam.Principal, ip netip.Addr, current, next string) error {
	id, ok := humanPrincipal(p)
	if !ok {
		return iam.ErrInvalidCredential
	}
	var login string
	err := r.pool.QueryRow(ctx, `SELECT u.`+attr("login")+` FROM `+activeHuman+` WHERE u.id=$1`, id).Scan(&login)
	if errors.Is(err, pgx.ErrNoRows) {
		return iam.ErrInvalidCredential
	}
	if err != nil {
		return err
	}
	proof, err := r.AttemptPasswordLogin(ctx, ip, login, func(subject, hash string) (bool, error) {
		if subject != p.SubjectID {
			return false, nil
		}
		return iam.VerifyPassword(ctx, current, hash)
	})
	if err != nil {
		return err
	}
	verifier, err := iam.HashPassword(ctx, next)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		return setPassword(ctx, tx, p.SubjectID, proof.Version, verifier, nil)
	})
}

func setPassword(ctx context.Context, tx pgx.Tx, subject string, version int64, verifier string, reset []byte) error {
	// A second use, reissue, expiration or concurrent credential change must
	// lose even if it passed the preliminary check before hashing.
	tag, err := tx.Exec(ctx, `UPDATE `+accountCredentials+` c SET verifier=$1,version=c.version+1,
 reset_digest=NULL,reset_issuer=NULL,reset_expires=NULL
 FROM `+accountUsers+` u WHERE u.id=c.user_id AND u.`+attr("userType")+`='user' AND c.user_id=$2 AND c.version=$3 AND c.blocked_at IS NULL
 AND ($4::bytea IS NULL OR (c.reset_digest=$4 AND c.reset_expires>clock_timestamp()))`, verifier, subject, version, reset)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return iam.ErrInvalidCredential
	}
	return revokeSubject(ctx, tx, subject)
}
