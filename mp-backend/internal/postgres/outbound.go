package postgres

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const webhookSubscriptions = recordNamespace + ".webhook_subscriptions"

func reconcileWebhooks(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='webhook_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if _, err := tx.Exec(ctx, `CREATE TABLE `+webhookSubscriptions+`(
 id uuid PRIMARY KEY,
 key_id uuid NOT NULL REFERENCES `+recordKeys+`(id) ON DELETE CASCADE,
 object_key text NOT NULL,
 actions text[] NOT NULL CHECK(cardinality(actions) BETWEEN 1 AND 4 AND actions <@ ARRAY['create','update','delete','restore']::text[] AND array_position(actions,NULL) IS NULL),
 origin text NOT NULL, endpoint_digest bytea NOT NULL CHECK(octet_length(endpoint_digest)=32),
 sealed bytea NOT NULL,
 UNIQUE(key_id,object_key,endpoint_digest));
 CREATE INDEX ON `+webhookSubscriptions+`(object_key);
 ALTER TABLE `+accountRegistration+` ADD COLUMN webhook_store oid;
 UPDATE `+accountRegistration+` SET webhook_store='`+webhookSubscriptions+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN webhook_store SET NOT NULL`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(webhook_store=pg_catalog.to_regclass($1)::oid,false)
 FROM `+accountRegistration+` WHERE singleton`, webhookSubscriptions).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("webhook subscriptions were lost or replaced")
	}
	return nil
}

// Issuing a destination has the same authority as obtaining an API key.
// Resolve the API user's grants separately from the human manager's.
func (r *RecordRepository) CreateWebhook(ctx context.Context, p access.Principal, sub integrations.Subscription, digest, sealed []byte) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := requirePublishedSettings(ctx, t.Tx, t.cat, p, "apiKeys", "update", records.ErrForbidden); err != nil {
			return err
		}
		if err := t.checkWebhookKey(sub); err != nil {
			return err
		}
		// The serializable record transaction also protects this capacity
		// check from two concurrent inserts for the final available slot.
		tag, err := t.Exec(ctx, `INSERT INTO `+webhookSubscriptions+`(id,key_id,object_key,actions,origin,endpoint_digest,sealed)
 SELECT $1,$2,$3,$4,$5,$6,$7 WHERE (SELECT count(*) FROM `+webhookSubscriptions+` WHERE key_id=$2)<$8`,
			sub.ID, sub.KeyID, sub.Object, sub.Actions, sub.Origin, digest, sealed, integrations.MaxSubscriptions)
		if err == nil && tag.RowsAffected() == 0 {
			return records.ErrConflict
		}
		return err
	})
}

func (r *RecordRepository) ListWebhooks(ctx context.Context, p access.Principal, keyID string) ([]integrations.Subscription, error) {
	items := []integrations.Subscription{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := requirePublishedSettings(ctx, t.Tx, t.cat, p, "apiKeys", "update", records.ErrForbidden); err != nil {
			return err
		}
		rows, err := t.Query(ctx, "SELECT id::text,object_key,actions,origin FROM "+webhookSubscriptions+" WHERE key_id=$1 ORDER BY id", keyID)
		if err != nil {
			return err
		}
		sub := integrations.Subscription{KeyID: keyID}
		_, err = pgx.ForEachRow(rows, []any{&sub.ID, &sub.Object, &sub.Actions, &sub.Origin}, func() error {
			items = append(items, sub)
			return nil
		})
		return err
	})
	return items, err
}

func (r *RecordRepository) DeleteWebhook(ctx context.Context, p access.Principal, id string) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := requirePublishedSettings(ctx, t.Tx, t.cat, p, "apiKeys", "update", records.ErrForbidden); err != nil {
			return err
		}
		_, err := t.Exec(ctx, "DELETE FROM "+webhookSubscriptions+" WHERE id=$1", id)
		return err
	})
}

// Do not require a job schema on a database without outbound subscriptions.
// The append below checks each exact object/action pair in this same snapshot.
func readWebhookInterest(reads *pgx.Batch, objects, actions []string, interested *bool) {
	reads.Queue(`SELECT EXISTS (SELECT FROM `+webhookSubscriptions+`
 WHERE object_key=ANY($1::text[]) AND actions && $2::text[])`, objects, actions).
		QueryRow(func(row pgx.Row) error { return row.Scan(interested) })
}

// A fresh journal insert is the unique producer. Use RETURNING directly so
// the commit lock covers no second journal lookup or queue round trip.
const enqueueWebhookEvents = `, queued AS (
 INSERT INTO mpcrm_jobs.jobs(group_id,kind,subject_id,dedup_key,payload)
 SELECT '` + integrations.OutboundGroup + `','` + integrations.OutboundKind + `',k.user_id::text,s.id::text||':'||h.event_id::text,
 pg_catalog.json_build_object('subscriptionId',s.id,'keyId',k.id,'eventId',h.event_id)
 FROM inserted h
 JOIN ` + webhookSubscriptions + ` s ON s.object_key=h.object_key AND h.action=ANY(s.actions)
 JOIN ` + recordKeys + ` k ON k.id=s.key_id AND k.revoked_at IS NULL
 ORDER BY h.event_id,s.id
)`

func (r *RecordRepository) WebhookTarget(ctx context.Context, job jobs.Job, req integrations.DeliveryRequest) (integrations.DeliveryTarget, bool, error) {
	actor := access.Principal{KeyID: req.KeyID, SubjectID: job.SubjectID, KeyScopes: []string{iam.RecordReadScope}}
	var target integrations.DeliveryTarget
	var visible bool
	err := r.run(ctx, actor, func(t *recordTx) error {
		target.ID, target.KeyID = req.SubscriptionID, req.KeyID
		var row historyRow
		err := t.QueryRow(ctx, `SELECT s.object_key,s.actions,s.origin,s.sealed,h.record_id::text,
 h.version,h.action,h.changed_at,h.actor_id::text,h.values_before,h.values_after
 FROM `+webhookSubscriptions+` s JOIN `+recordChanges+` h ON h.object_key=s.object_key AND h.action=ANY(s.actions)
 WHERE s.id=$1 AND s.key_id=$2 AND h.event_id=$3 FOR SHARE OF s,h`,
			req.SubscriptionID, req.KeyID, req.EventID).Scan(&target.Object, &target.Actions, &target.Origin, &target.Sealed,
			&row.ID, &row.Version, &row.Action, &row.At, &row.ActorID, &row.before, &row.after)
		if err != nil {
			return err
		}
		row.Object, row.EventID = target.Object, req.EventID
		// The history projector checks the live key and scopes, the current
		// row, both read grants and each referenced identity from this event.
		view, err := t.historyView(records.Ref{Object: row.Object, ID: row.ID})
		if err != nil {
			return err
		}
		targets, err := view.visibleTargets([]historyRow{row})
		if err != nil {
			return err
		}
		target.Event, visible, err = view.item(row, targets, records.HistoryQuery{})
		if err != nil || !visible {
			return err
		}
		return LockJobTx(ctx, t.Tx, job)
	})
	if errors.Is(err, records.ErrForbidden) || errors.Is(err, iam.ErrInvalidCredential) || errors.Is(err, records.ErrNotFound) {
		return integrations.DeliveryTarget{}, false, nil
	}
	return target, visible && err == nil, err
}

func (t *recordTx) checkWebhookKey(sub integrations.Subscription) error {
	ctx := t.ctx
	actor, err := queryKeyPrincipal(ctx, t.Tx, keyPrincipalQuery()+" AND k.id=$1 FOR SHARE OF k,u,i", sub.KeyID, iam.SystemUserID)
	if errors.Is(err, iam.ErrInvalidCredential) {
		return records.ErrNotFound
	}
	if err != nil {
		return err
	}
	if !slices.Contains(actor.KeyScopes, iam.RecordReadScope) {
		return records.ErrForbidden
	}
	membership, err := loadActorMembership(ctx, t.Tx, actor)
	if err != nil {
		return err
	}
	d, ok := t.cat.RecordPermissions(sub.Object, *membership)
	if !ok || !t.cat.ObjectUse(sub.Object).Visible || !d.AllowsObject(sub.Object, "read") || !d.AllowsObject(sub.Object, "read_feed") {
		return records.ErrForbidden
	}
	return nil
}

// Workflow data is supplied by the process. The destination itself is usable
// only by the owning API principal or an administrator and cannot be redirected.
func (r *RecordRepository) WorkflowDestination(ctx context.Context, p access.Principal, id string) (integrations.Destination, error) {
	var dest integrations.Destination
	dest.ID = id
	err := r.run(ctx, p, func(t *recordTx) error {
		if p.KeyID == "" {
			if err := lockAdministrator(ctx, t.Tx, p, records.ErrForbidden); err != nil {
				return err
			}
		} else if err := authorizePrincipal(ctx, t.Tx, p, iam.RecordReadScope); err != nil {
			return err
		}
		if err := t.QueryRow(ctx, `SELECT key_id::text,object_key,actions,origin,sealed FROM `+webhookSubscriptions+`
 WHERE id=$1 AND ($2='' OR key_id::text=$2) FOR SHARE`, id, p.KeyID).Scan(&dest.KeyID, &dest.Object, &dest.Actions, &dest.Origin, &dest.Sealed); err != nil {
			return err
		}
		return t.checkWebhookKey(dest.Subscription)
	})
	return dest, err
}
