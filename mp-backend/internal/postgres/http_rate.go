package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/workflows"
)

const httpQuotas = recordNamespace + ".http_quotas"

func checkHTTPQuotas(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='http_quota_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if !migrate {
			return migrationNeeded("HTTP address quotas")
		}
		_, err := tx.Exec(ctx, `CREATE TABLE `+httpQuotas+`(
    endpoint_digest bytea PRIMARY KEY CHECK(octet_length(endpoint_digest)=32), next_at timestamptz NOT NULL);
    CREATE INDEX ON `+httpQuotas+`(next_at);
    ALTER TABLE `+accountRegistration+` ADD COLUMN http_quota_store oid;
    UPDATE `+accountRegistration+` SET http_quota_store='`+httpQuotas+`'::regclass::oid WHERE singleton;
    ALTER TABLE `+accountRegistration+` ALTER COLUMN http_quota_store SET NOT NULL`)
		return err
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(http_quota_store=to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, httpQuotas).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("HTTP address quota storage was lost or replaced")
	}
	return nil
}

func databaseTime(t *recordTx) (time.Time, error) {
	var now time.Time
	err := t.QueryRow(t.ctx, "SELECT clock_timestamp()").Scan(&now)
	return now, err
}

func httpAddress(payload workflows.HTTPPayload) []byte {
	address := payload.URL
	if address == payload.Origin {
		address += "/"
	}
	digest := sha256.Sum256([]byte(address))
	return digest[:]
}

// The subscription owns the signed URL. Use its private digest, without
// decrypting it in the worker. The transport still authorizes every send
// and owns the failure outcome for a missing or revoked subscription.
func (t *recordTx) workflowAddress(destination string, payload workflows.HTTPPayload) ([]byte, error) {
	if payload.Origin != "" {
		return httpAddress(payload), nil
	}
	var origin string
	var digest []byte
	err := t.QueryRow(t.ctx, `SELECT origin,endpoint_digest FROM `+webhookSubscriptions+`
 WHERE id=$1 AND ($2='' OR key_id::text=$2)`, destination, t.actor.KeyID).Scan(&origin, &digest)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	// Older subscriptions can omit the trailing slash for the root path.
	root := sha256.Sum256([]byte(origin))
	if bytes.Equal(digest, root[:]) {
		return httpAddress(workflows.HTTPPayload{Origin: origin, URL: origin}), nil
	}
	return digest, nil
}

// The authorization transaction is serializable. Conflicting reservations
// rerun before I/O. A deferred job does not reserve a future slot, so stale
// jobs cannot accumulate unused credit or resume in a burst after downtime.
func (r *RecordRepository) reserveHTTP(t *recordTx, digest []byte, interval time.Duration) (time.Time, error) {
	now, err := r.httpClock(t)
	if err != nil {
		return time.Time{}, err
	}
	var until time.Time
	err = t.QueryRow(t.ctx, `SELECT next_at FROM `+httpQuotas+` WHERE endpoint_digest=$1 AND next_at>$2`, digest, now).Scan(&until)
	if !errors.Is(err, pgx.ErrNoRows) {
		return until, err
	}
	if interval == 0 {
		return time.Time{}, nil
	}
	_, err = t.Exec(t.ctx, `INSERT INTO `+httpQuotas+`(endpoint_digest,next_at) VALUES($1,$2)
 ON CONFLICT(endpoint_digest) DO UPDATE SET next_at=excluded.next_at`, digest, now.Add(interval))
	return time.Time{}, err
}

// Extend a receiver pause without shortening a longer pause or pacing interval
// recorded by another in-flight attempt. No response text enters the queue.
func (r *RecordRepository) pauseHTTP(t *recordTx, digest []byte, response workflows.HTTPResponse) (time.Time, error) {
	now, err := r.httpClock(t)
	if err != nil {
		return time.Time{}, err
	}
	var until time.Time
	err = t.QueryRow(t.ctx, `INSERT INTO `+httpQuotas+` AS q(endpoint_digest,next_at) VALUES($1,$2)
 ON CONFLICT(endpoint_digest) DO UPDATE SET next_at=greatest(q.next_at,excluded.next_at)
 RETURNING next_at`, digest, response.RetryAt(now)).Scan(&until)
	return until, err
}

// Reuse the same job and delivery identity. Neither a local wait nor a 429
// consumes the continuation's transport failure budget.
func (s *continuation) waitForHTTP(t *recordTx, until time.Time, delivery string) error {
	if s.Status != "waiting" {
		if err := s.remember(t, "waiting", "", delivery); err != nil {
			return err
		}
	}
	s.Status, s.WakeAt = "waiting", &until
	return s.save(t)
}
