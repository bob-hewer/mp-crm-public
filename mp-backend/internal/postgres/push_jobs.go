package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/push"
	"mpcrm/internal/core/records"
)

// Read the same effective workspace document as the browser. The key is
// atomic. Only an explicit false mutes this category for existing devices.
func pushCategoryEnabled(ctx context.Context, tx pgx.Tx, recipientID string, category records.NotificationCategory) (bool, error) {
	const selectChannel = `SELECT COALESCE(
 (COALESCE(s.settings->'notifications',d.settings->'notifications')->'categories'->($3::text)->'push')::text <> 'false',true)`
	var enabled bool
	err := tx.QueryRow(ctx, selectChannel+preferenceQuery, recipientID, preferences.Workspace, category).Scan(&enabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return enabled, err
}

func enqueueInboxPush(ctx context.Context, tx pgx.Tx, recipientID, notificationID string, category records.NotificationCategory) error {
	rows, err := tx.Query(ctx, `SELECT id::text FROM `+pushSubscriptions+` WHERE recipient_id=$1
 AND (expires_at IS NULL OR expires_at>statement_timestamp()) ORDER BY id`, recipientID)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	enabled, err := pushCategoryEnabled(ctx, tx, recipientID, category)
	if err != nil || !enabled {
		return err
	}
	for _, id := range ids {
		if err := enqueuePush(ctx, tx, recipientID, push.Request{SubscriptionID: id, NotificationID: notificationID}, time.Time{}); err != nil {
			return err
		}
	}
	return nil
}

func enqueuePush(ctx context.Context, tx pgx.Tx, owner string, req push.Request, expires time.Time) error {
	data, err := json.Marshal(req)
	if err != nil {
		return err
	}
	kind := push.WakeKind
	if !expires.IsZero() {
		kind = push.ExpireKind
	}
	_, err = EnqueueJobTx(ctx, tx, jobs.Request{Group: push.Group, Kind: kind, SubjectID: owner,
		DedupKey: req.SubscriptionID + ":" + req.NotificationID, Payload: data, NotBefore: expires})
	return err
}

// Resolve the live subscription last, after any potentially slow ACL lookup.
// A revoked or replaced registration is a successful skip.
func (r *RecordRepository) PushTarget(ctx context.Context, j jobs.Job, id string) (push.Target, bool, error) {
	var target push.Target
	sub := &target.Subscription
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := LockJobTx(ctx, tx, j); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `SELECT s.endpoint,s.p256dh,s.auth,k.public_key,k.private_key
 FROM `+pushSubscriptions+` s CROSS JOIN `+pushVAPID+` k
 WHERE s.id=$1 AND s.recipient_id=$2 AND (s.expires_at IS NULL OR s.expires_at>statement_timestamp()) AND k.singleton`,
			id, j.SubjectID).Scan(&sub.Endpoint, &sub.Keys.P256dh, &sub.Keys.Auth, &target.PublicKey, &target.PrivateKey)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return push.Target{}, false, nil
	}
	return target, err == nil, err
}

// Expiration timers and 404/410 responses have the same guarded effect.
// Count accepted pushes only. A retired subscription is a skipped wake-up.
func (r *RecordRepository) RetirePush(ctx context.Context, j jobs.Job, id string) (jobs.Step, error) {
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	step := jobs.Step{Done: true}
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := reserveJobFinish(ctx, tx, j); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `DELETE FROM `+pushSubscriptions+` WHERE id=$1 AND recipient_id=$2
 AND ($3 OR expires_at<=statement_timestamp())`, id, j.SubjectID, j.Kind == push.WakeKind)
		if err != nil {
			return err
		}
		if j.Kind == push.ExpireKind {
			step.Processed = tag.RowsAffected()
		}
		return finishReservedJobTx(ctx, tx, j, step)
	})
	if err != nil {
		return jobs.Step{}, err
	}
	step.Committed = true
	return step, nil
}
