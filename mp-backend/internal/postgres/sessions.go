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
	pool *pgxpool.Pool
}

const sessionSchema = `
CREATE TABLE IF NOT EXISTS mpcrm_web_sessions (
	digest       text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
	subject_id   text NOT NULL CHECK (subject_id <> ''),
	csrf_token   text NOT NULL CHECK (csrf_token <> ''),
	created_at   timestamptz NOT NULL,
	last_seen_at timestamptz NOT NULL,
	expires_at   timestamptz NOT NULL,
 lifetime_ns  bigint NOT NULL CHECK (lifetime_ns > 0),
 sliding      boolean NOT NULL,
	revoked_at   timestamptz,
	ip           text NOT NULL,
	user_agent   text NOT NULL,
	CHECK (expires_at > created_at),
	CHECK (last_seen_at >= created_at)
);
CREATE INDEX IF NOT EXISTS mpcrm_web_sessions_by_subject ON mpcrm_web_sessions (subject_id);
CREATE INDEX IF NOT EXISTS mpcrm_web_sessions_by_expiry ON mpcrm_web_sessions (expires_at)
	WHERE revoked_at IS NULL;
`

func (s *Service) OpenSessionRepository(ctx context.Context) (*SessionRepository, error) {
	err := pgx.BeginFunc(ctx, s.sessionPool, func(tx pgx.Tx) error {
		// Concurrent startups must finish inspecting/creating the same schema in order.
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('mpcrm_web_sessions.schema', 0))"); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, sessionSchema)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &SessionRepository{pool: s.sessionPool}, nil
}

const sessionColumns = "digest, subject_id, csrf_token, created_at, last_seen_at, expires_at, lifetime_ns, sliding, ip, user_agent"
const activeSessions = "revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP"

func (repo *SessionRepository) Create(ctx context.Context, r iam.SessionRecord) error {
	_, err := repo.pool.Exec(ctx, "INSERT INTO mpcrm_web_sessions ("+sessionColumns+") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
		r.Digest, r.SubjectID, r.CSRFToken, r.CreatedAt, r.LastSeenAt, r.ExpiresAt, int64(r.Lifetime), r.Sliding, r.IP, r.UserAgent)
	return err
}

func scanSession(row pgx.Row) (iam.SessionRecord, error) {
	var r iam.SessionRecord
	var lifetimeNS int64
	err := row.Scan(&r.Digest, &r.SubjectID, &r.CSRFToken, &r.CreatedAt, &r.LastSeenAt, &r.ExpiresAt, &lifetimeNS, &r.Sliding, &r.IP, &r.UserAgent)
	r.Lifetime = time.Duration(lifetimeNS)
	return r, err
}

func (repo *SessionRepository) Find(ctx context.Context, digest string) (iam.SessionRecord, error) {
	row := repo.pool.QueryRow(ctx, "SELECT "+sessionColumns+" FROM mpcrm_web_sessions WHERE digest = $1 AND "+activeSessions, digest)
	r, err := scanSession(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return iam.SessionRecord{}, iam.ErrInvalidCredential
	}
	if err != nil {
		return iam.SessionRecord{}, err
	}
	if r.Digest != digest {
		return iam.SessionRecord{}, errors.New("session digest mismatch")
	}
	return r, nil
}

func (repo *SessionRepository) Active(ctx context.Context, visit func(iam.SessionRecord) error) error {
	rows, err := repo.pool.Query(ctx, "SELECT "+sessionColumns+" FROM mpcrm_web_sessions WHERE "+activeSessions)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		r, err := scanSession(rows)
		if err != nil {
			return err
		}
		if err := visit(r); err != nil {
			return err
		}
	}
	return rows.Err()
}

// Revoke is idempotent and preserves the first revocation time for audit.
func (repo *SessionRepository) Revoke(ctx context.Context, digest string) error {
	_, err := repo.pool.Exec(ctx, "UPDATE mpcrm_web_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE digest = $1 AND revoked_at IS NULL", digest)
	return err
}

func (repo *SessionRepository) Touch(ctx context.Context, digest string, seen, expires time.Time) error {
	// Check wall time after the lock is acquired. A touch queued behind another
	// transaction must not revive a session that expired during the wait.
	tag, err := repo.pool.Exec(ctx, `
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
