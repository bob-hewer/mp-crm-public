package postgres

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"errors"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/push"
	"mpcrm/internal/iam"
)

const (
	pushVAPID         = recordNamespace + ".push_vapid"
	pushSubscriptions = recordNamespace + ".push_subscriptions"
)

// Losing a key would silently invalidate every browser's existing grant.
// Bind both tables to the installation and verify the pair on publication.
func reconcilePush(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='push_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if _, err := tx.Exec(ctx, `CREATE TABLE `+pushSubscriptions+`(
 id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 recipient_id uuid NOT NULL REFERENCES `+accountUsers+`(id) ON DELETE CASCADE,
 endpoint text NOT NULL UNIQUE,
 p256dh text NOT NULL, auth text NOT NULL, expires_at timestamptz);
 CREATE INDEX ON `+pushSubscriptions+`(recipient_id,expires_at);
 CREATE TABLE `+pushVAPID+`(
 singleton boolean PRIMARY KEY CHECK(singleton), public_key text NOT NULL, private_key text NOT NULL);
 ALTER TABLE `+accountRegistration+` ADD COLUMN push_store oid[];
 UPDATE `+accountRegistration+` SET push_store=ARRAY['`+pushVAPID+`'::regclass::oid,'`+pushSubscriptions+`'::regclass::oid] WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN push_store SET NOT NULL`); err != nil {
			return err
		}
		private, public, err := webpush.GenerateVAPIDKeys()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO "+pushVAPID+" VALUES(true,$1,$2)", public, private); err != nil {
			return err
		}
	}
	var public, private string
	if err := tx.QueryRow(ctx, `SELECT public_key,private_key FROM `+pushVAPID+` k JOIN `+accountRegistration+` a USING(singleton)
 WHERE singleton AND push_store=ARRAY[pg_catalog.to_regclass($1)::oid,pg_catalog.to_regclass($2)::oid]`, pushVAPID, pushSubscriptions).Scan(&public, &private); err != nil {
		return err
	}
	raw, err := base64.RawURLEncoding.DecodeString(private)
	if err != nil {
		return errors.New("invalid push key")
	}
	key, err := ecdh.P256().NewPrivateKey(raw)
	if err != nil || base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()) != public {
		return errors.New("invalid push key pair")
	}
	return nil
}

func (r *RecordRepository) withPushAccount(ctx context.Context, p iam.Principal, fn func(pgx.Tx) error) error {
	if _, ok := humanPrincipal(p); !ok {
		return iam.ErrInvalidCredential
	}
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := authorizePrincipal(ctx, tx, p, ""); err != nil {
			return err
		}
		return fn(tx)
	})
}

func (r *RecordRepository) PushPublicKey(ctx context.Context, p iam.Principal) (string, error) {
	var key string
	err := r.withPushAccount(ctx, p, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT public_key FROM "+pushVAPID+" WHERE singleton").Scan(&key)
	})
	return key, err
}

func (r *RecordRepository) PushEnabled(ctx context.Context, p iam.Principal, endpoint string) (bool, error) {
	if !push.ValidEndpoint(endpoint) {
		return false, push.ErrInvalid
	}
	var enabled bool
	err := r.withPushAccount(ctx, p, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM `+pushSubscriptions+` WHERE recipient_id=$1 AND endpoint=$2
 AND (expires_at IS NULL OR expires_at>statement_timestamp()))`, p.SubjectID, endpoint).Scan(&enabled)
	})
	return enabled, err
}

func (r *RecordRepository) UnsubscribePush(ctx context.Context, p iam.Principal, endpoint string) error {
	if !push.ValidEndpoint(endpoint) {
		return push.ErrInvalid
	}
	return r.withPushAccount(ctx, p, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "DELETE FROM "+pushSubscriptions+" WHERE recipient_id=$1 AND endpoint=$2", p.SubjectID, endpoint)
		return err
	})
}

func (r *RecordRepository) SubscribePush(ctx context.Context, p iam.Principal, s push.Subscription) error {
	if !s.Valid() {
		return push.ErrInvalid
	}
	return r.withPushAccount(ctx, p, func(tx pgx.Tx) error {
		// Lock just this recipient's capacity check, including their first device.
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('mpcrm.push.'||$1::uuid::text,0))", p.SubjectID); err != nil {
			return err
		}
		var expires *time.Time
		if s.ExpirationTime != nil {
			when := time.UnixMilli(*s.ExpirationTime).UTC()
			expires = &when
		}
		var current bool
		var others int
		if err := tx.QueryRow(ctx, `SELECT $3::timestamptz IS NULL OR $3>statement_timestamp(),count(*)
 FROM `+pushSubscriptions+` WHERE recipient_id=$1 AND endpoint<>$2 AND (expires_at IS NULL OR expires_at>statement_timestamp())`,
			p.SubjectID, s.Endpoint, expires).Scan(&current, &others); err != nil {
			return err
		}
		if !current {
			return push.ErrInvalid
		}
		if others >= push.MaxSubscriptions {
			return push.ErrConflict
		}
		// A refresh replaces the generation. Late responses to a previous
		// generation cannot delete this registration, even after an account switch.
		var id string
		err := tx.QueryRow(ctx, `INSERT INTO `+pushSubscriptions+` AS s(recipient_id,endpoint,p256dh,auth,expires_at)
 VALUES($1,$2,$3,$4,$5)
 ON CONFLICT(endpoint) DO UPDATE SET recipient_id=excluded.recipient_id,p256dh=excluded.p256dh,
 auth=excluded.auth,expires_at=excluded.expires_at,
 id=CASE WHEN (s.recipient_id,s.p256dh,s.auth,s.expires_at) IS DISTINCT FROM
 (excluded.recipient_id,excluded.p256dh,excluded.auth,excluded.expires_at) THEN excluded.id ELSE s.id END
 WHERE s.recipient_id=excluded.recipient_id OR (s.p256dh=excluded.p256dh AND s.auth=excluded.auth)
 RETURNING id::text`, p.SubjectID, s.Endpoint, s.Keys.P256dh, s.Keys.Auth, expires).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return push.ErrConflict
		}
		if err != nil || expires == nil {
			return err
		}
		return enqueuePush(ctx, tx, p.SubjectID, push.Request{SubscriptionID: id}, *expires)
	})
}
