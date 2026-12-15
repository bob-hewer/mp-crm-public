package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/iam"
)

type SessionRepository struct {
	pool       *pgxpool.Pool
	expectedID string // Set once at startup, before publishing the repository.
}

func (s *Service) SessionRepository() *SessionRepository {
	return &SessionRepository{pool: s.sessionPool}
}

const sessionColumns = "digest, subject_id, csrf_token, created_at, last_seen_at, expires_at, lifetime_ns, sliding, ip, user_agent"
const activeSessions = "revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP"

func (repo *SessionRepository) Create(ctx context.Context, r iam.SessionRecord) error {
	const insert = "INSERT INTO mpcrm_web_sessions (" + sessionColumns + ") "
	args := []any{r.Digest, r.SubjectID, r.CSRFToken, r.CreatedAt, r.LastSeenAt, r.ExpiresAt, int64(r.Lifetime), r.Sliding, r.IP, r.UserAgent}
	stmt := insert + "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
	if proof, ok := iam.LoginVersion(ctx); ok {
		if proof.SubjectID != r.SubjectID || proof.Version < 1 {
			return iam.ErrInvalidCredential
		}
		// The password can change after the failure counters were committed.
		// Lock the version through creation, so a change either prevents
		// issuance or revokes the newly inserted session in the next commit.
		stmt = insert + `SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10 FROM ` + activeHuman + `
		WHERE u.id=$2::text::uuid AND c.version=$11 FOR SHARE OF u,i,c`
		args = append(args, proof.Version)
	}
	tag, err := repo.write(ctx, stmt, args...)
	if err == nil && tag.RowsAffected() != 1 {
		return iam.ErrInvalidCredential
	}
	return err
}

func (repo *SessionRepository) Rotate(ctx context.Context, old, next, csrf string) (time.Time, error) {
	var expires time.Time
	err := pgx.BeginFunc(ctx, repo.pool, func(tx pgx.Tx) error {
		if _, err := repo.checkData(ctx, tx, false); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `WITH locked AS MATERIALIZED(
		 SELECT digest,expires_at,revoked_at FROM mpcrm_web_sessions WHERE digest=$1 FOR UPDATE)
		 UPDATE mpcrm_web_sessions s SET digest=$2,csrf_token=$3
		 FROM locked WHERE s.digest=locked.digest AND locked.revoked_at IS NULL AND locked.expires_at>clock_timestamp()
		 RETURNING s.expires_at`, old, next, csrf).Scan(&expires)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, iam.ErrInvalidCredential
	}
	return expires, sessionStoreError(err)
}

func scanSession(row pgx.Row) (iam.SessionRecord, error) {
	var r iam.SessionRecord
	var lifetimeNS int64
	err := row.Scan(&r.Digest, &r.SubjectID, &r.CSRFToken, &r.CreatedAt, &r.LastSeenAt, &r.ExpiresAt, &lifetimeNS, &r.Sliding, &r.IP, &r.UserAgent)
	r.Lifetime = time.Duration(lifetimeNS)
	return r, err
}

func (repo *SessionRepository) Find(ctx context.Context, digest string) (iam.SessionRecord, error) {
	var r iam.SessionRecord
	err := pgx.BeginFunc(ctx, repo.pool, func(tx pgx.Tx) error {
		if _, err := repo.checkData(ctx, tx, false); err != nil {
			return err
		}
		row := tx.QueryRow(ctx, "SELECT "+sessionColumns+" FROM mpcrm_web_sessions WHERE digest = $1 AND "+activeSessions, digest)
		var err error
		r, err = scanSession(row)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return iam.SessionRecord{}, iam.ErrInvalidCredential
	}
	if err != nil {
		return iam.SessionRecord{}, sessionStoreError(err)
	}
	if r.Digest != digest {
		return iam.SessionRecord{}, lost("session digest mismatch")
	}
	return r, nil
}

func (repo *SessionRepository) Active(ctx context.Context, visit func(iam.SessionRecord) error) error {
	// Pin the verified table for the entire snapshot so DDL cannot swap the
	// relation between the catalog check and restoration of the cache.
	err := pgx.BeginFunc(ctx, repo.pool, func(tx pgx.Tx) error {
		if _, err := repo.checkData(ctx, tx, true); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT "+sessionColumns+" FROM mpcrm_web_sessions WHERE "+activeSessions)
		if err != nil {
			return sessionStoreError(err)
		}
		defer rows.Close()
		for rows.Next() {
			r, err := scanSession(rows)
			if err != nil {
				return sessionStoreError(err)
			}
			if err := visit(r); err != nil {
				return err
			}
		}
		return sessionStoreError(rows.Err())
	})
	return sessionStoreError(err)
}

// Revoke is idempotent and preserves the first revocation time for audit.
func (repo *SessionRepository) Revoke(ctx context.Context, digest string) error {
	_, err := repo.write(ctx, "UPDATE mpcrm_web_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE digest = $1 AND revoked_at IS NULL", digest)
	return err
}

func (repo *SessionRepository) Touch(ctx context.Context, digest string, seen, expires time.Time) error {
	// Check wall time after the lock is acquired. A touch queued behind another
	// transaction must not revive a session that expired during the wait.
	tag, err := repo.write(ctx, `
		WITH locked AS MATERIALIZED (
			SELECT digest, last_seen_at, expires_at, sliding, revoked_at
			FROM mpcrm_web_sessions WHERE digest = $1 FOR UPDATE
		)
		UPDATE mpcrm_web_sessions AS s SET
			last_seen_at = greatest(locked.last_seen_at, $2),
			expires_at = CASE WHEN locked.sliding THEN greatest(locked.expires_at, $3) ELSE locked.expires_at END
		FROM locked WHERE s.digest = locked.digest AND locked.revoked_at IS NULL
			AND locked.expires_at > $2 AND locked.expires_at > clock_timestamp()`, digest, seen, expires)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return iam.ErrInvalidCredential
	}
	return nil
}
