package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/utils/jsonutil"
)

const outgoingVersions = recordNamespace + ".outgoing_versions"
const outgoingRules = recordNamespace + ".outgoing_rules"

func checkOutgoingRules(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='outgoing_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if !migrate {
			return migrationNeeded("outgoing webhooks")
		}
		_, err := tx.Exec(ctx, `CREATE TABLE `+outgoingRules+`(
   id uuid PRIMARY KEY, revision bigint NOT NULL CHECK(revision>0), actor uuid NOT NULL,
   label text NOT NULL, active boolean NOT NULL, object_key text NOT NULL, scope text NOT NULL,
   trigger jsonb NOT NULL, sealed bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
   CREATE INDEX ON `+outgoingRules+`(object_key) WHERE active;
   ALTER TABLE `+accountRegistration+` ADD COLUMN outgoing_store oid;
   UPDATE `+accountRegistration+` SET outgoing_store='`+outgoingRules+`'::regclass::oid WHERE singleton;
   ALTER TABLE `+accountRegistration+` ALTER COLUMN outgoing_store SET NOT NULL`)
		if err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(outgoing_store=to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, outgoingRules).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("outgoing webhook storage was lost or replaced")
	}
	var destinations int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM pg_attribute WHERE attrelid=$1::regclass AND attname IN ('primary_since','additional_since','trigger_since','primary_started','additional_started') AND NOT attisdropped`, outgoingRules).Scan(&destinations); err != nil {
		return err
	}
	switch destinations {
	case 0:
		if !migrate {
			return migrationNeeded("webhook destinations")
		}
		_, err := tx.Exec(ctx, `ALTER TABLE `+outgoingRules+` ADD COLUMN primary_since bigint, ADD COLUMN additional_since bigint,
   ADD COLUMN trigger_since bigint, ADD COLUMN primary_started timestamptz NOT NULL DEFAULT clock_timestamp(),
   ADD COLUMN additional_started timestamptz NOT NULL DEFAULT clock_timestamp();
   UPDATE `+outgoingRules+` SET primary_since=revision,trigger_since=revision;
   ALTER TABLE `+outgoingRules+` ALTER COLUMN primary_since SET NOT NULL, ALTER COLUMN trigger_since SET NOT NULL`)
		if err != nil {
			return err
		}
	case 5:
	default:
		return errors.New("incomplete webhook destinations")
	}
	_, err := checkVersionColumns(ctx, tx, migrate, outgoingRules, `ALTER TABLE `+outgoingRules+` ADD COLUMN published_version bigint NOT NULL DEFAULT 0, ADD COLUMN draft_label text, ADD COLUMN draft_object text;
 UPDATE `+outgoingRules+` SET published_version=1`)
	if err != nil {
		return err
	}
	if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='outgoing_versions_store' AND NOT attisdropped)", accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if !migrate {
			return migrationNeeded("outgoing versions")
		}
		_, err := tx.Exec(ctx, `CREATE TABLE `+outgoingVersions+`(
 id uuid NOT NULL REFERENCES `+outgoingRules+` ON DELETE CASCADE, version bigint NOT NULL, revision bigint NOT NULL,
 actor uuid NOT NULL,label text NOT NULL,object_key text NOT NULL,scope text NOT NULL,trigger jsonb NOT NULL,sealed bytea NOT NULL,PRIMARY KEY(id,version));
 INSERT INTO `+outgoingVersions+` SELECT id,published_version,revision,actor,label,object_key,scope,trigger,sealed FROM `+outgoingRules+` WHERE published_version>0;
 ALTER TABLE `+accountRegistration+` ADD COLUMN outgoing_versions_store oid;
 UPDATE `+accountRegistration+` SET outgoing_versions_store='`+outgoingVersions+`'::regclass::oid WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN outgoing_versions_store SET NOT NULL`)
		return err
	}
	if err := tx.QueryRow(ctx, "SELECT coalesce(outgoing_versions_store=to_regclass($1)::oid,false) FROM "+accountRegistration+" WHERE singleton", outgoingVersions).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("outgoing publication history was lost or replaced")
	}
	return nil
}

func (r *RecordRepository) WithOutgoingRules(hooks *integrations.Outbound) *RecordRepository {
	out := *r
	out.outgoing = hooks
	return &out
}

func (t *recordTx) outgoingAccess(action string) error {
	return requirePublishedSettings(t.ctx, t.Tx, t.cat, t.actor, "outgoing", action, records.ErrForbidden)
}

func (t *recordTx) validateOutgoing(rule integrations.OutgoingRule, requests integrations.WorkflowRequests) error {
	if err := rule.Validate(t.cat, requests); err != nil {
		return err
	}
	if rule.Scope == "global" {
		return nil
	}
	if err := t.allow(rule.Object, "read"); err != nil {
		return err
	}
	if field := rule.Trigger.DateField; field != "" {
		if !records.ReadableField(t.cat, t.actor, rule.Object, field) || !t.decisions[rule.Object].PermitsValue("read", metadata.AnyScope, field, field) {
			return records.ErrForbidden
		}
	}
	if rule.Trigger.Pipeline {
		m := t.pipelines[rule.Object]
		if m == nil {
			return records.ErrInvalid
		}
		if !records.ReadableField(t.cat, t.actor, rule.Object, m.Field) ||
			!t.decisions[rule.Object].PermitsValue("read", metadata.AnyScope, m.Field, m.Field) ||
			!t.decisions[rule.Object].PermitsValue("read_feed", metadata.AnyScope, m.Field, m.Field) {
			return records.ErrForbidden
		}
	}
	if rule.HTTP.BodyMode == "changes" || rule.Trigger.Pipeline {
		if err := t.allow(rule.Object, "read_feed"); err != nil {
			return err
		}
	}
	if err := t.checkEventTrigger(rule.Definition()); err != nil {
		return err
	}
	if len(rule.HTTP.BodyFields) > 0 {
		_, err := t.querySelection(rule.Object, &records.Query{Fields: rule.HTTP.BodyFields, Limit: 1})
		return err
	}
	return nil
}

func (r *RecordRepository) ListOutgoing(ctx context.Context, p access.Principal, search string, limit, offset int) (integrations.RulePage, error) {
	page := integrations.RulePage{Items: []integrations.RuleSummary{}}
	if limit < 1 || limit > 100 || offset < 0 || offset > 1_000_000 || utf8.RuneCountInString(search) > 160 || strings.IndexFunc(search, unicode.IsControl) >= 0 {
		return page, records.ErrInvalid
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("read"); err != nil {
			return err
		}
		allowed, err := checkResource(ctx, t.Tx, t.cat, p, "admin", "outgoing", "update", "")
		if err != nil {
			return err
		}
		if allowed {
			page.Origins = r.workflowRequests.Origins
		}
		rows, err := t.Query(ctx, `SELECT id::text,revision,working_version,CASE WHEN active THEN published_version ELSE 0 END,coalesce(draft_label,label),coalesce(draft_object,object_key),active,primary_since=0,additional_since>0 FROM `+outgoingRules+`
    WHERE $1='' OR strpos(lower(coalesce(draft_label,label)),lower($1))>0 ORDER BY created_at DESC,id LIMIT $2 OFFSET $3`, search, limit+1, offset)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			if len(page.Items) == limit {
				page.More = true
				break
			}
			var item integrations.RuleSummary
			if err := rows.Scan(&item.ID, &item.Revision, &item.WorkingVersion, &item.ActiveVersion, &item.Label, &item.Object, &item.Active, &item.PrimaryDisabled, &item.AdditionalActive); err != nil {
				return err
			}
			page.Items = append(page.Items, item)
		}
		return rows.Err()
	})
	return page, err
}

func (r *RecordRepository) Outgoing(ctx context.Context, p access.Principal, id string) (integrations.OutgoingRule, error) {
	return r.OutgoingVersion(ctx, p, id, 0)
}

func (r *RecordRepository) outgoingSnapshot(t *recordTx, id string, version int64) (integrations.OutgoingRule, error) {
	var rule integrations.OutgoingRule
	rule.ID = id
	var actor string
	var sealed []byte
	var trigger storedOutgoingTrigger
	if err := t.QueryRow(t.ctx, "SELECT revision,actor::text,label,object_key,scope,trigger,sealed FROM "+outgoingVersions+" WHERE id=$1 AND version=$2", id, version).Scan(&rule.Revision, &actor, &rule.Label, &rule.Object, &rule.Scope, &trigger, &sealed); err != nil {
		return rule, err
	}
	rule.Trigger, rule.ActionKey = trigger.Trigger, trigger.ActionKey
	if err := r.outgoing.OpenRule(&rule, actor, sealed); err != nil {
		return integrations.OutgoingRule{}, err
	}
	// An upgraded envelope can contain an unrelated unpublished draft.
	rule.Unpublished = nil
	return rule, nil
}

func (r *RecordRepository) OutgoingVersion(ctx context.Context, p access.Principal, id string, version int64) (integrations.OutgoingRule, error) {
	var rule integrations.OutgoingRule
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("update"); err != nil {
			return err
		}
		var err error
		rule, _, err = r.loadOutgoing(t, id, false)
		if err != nil {
			return err
		}
		if version != 0 {
			snapshot, err := r.outgoingSnapshot(t, id, version)
			if err != nil {
				return err
			}
			rule.RuleSettings = snapshot.RuleSettings
			rule.Unpublished = nil
		}
		return t.QueryRow(ctx, "SELECT ARRAY(SELECT version FROM "+outgoingVersions+" WHERE id=$1 ORDER BY version DESC)", id).Scan(&rule.Versions)
	})
	return rule.Redacted(), err
}

func (r *RecordRepository) SaveOutgoing(ctx context.Context, p access.Principal, id string, revision int64, input integrations.RuleSettings) (integrations.OutgoingRule, error) {
	return r.editOutgoing(ctx, p, id, revision, input, nil, "")
}

func (r *RecordRepository) ActivateOutgoing(ctx context.Context, p access.Principal, id string, revision int64, active bool) (integrations.OutgoingRule, error) {
	return r.editOutgoing(ctx, p, id, revision, integrations.RuleSettings{}, &active, "")
}

func (r *RecordRepository) RecoverOutgoing(ctx context.Context, p access.Principal, id string, revision int64, active bool, destination string) (integrations.OutgoingRule, error) {
	if destination != "primary" && destination != "additional" {
		return integrations.OutgoingRule{}, records.ErrInvalid
	}
	return r.editOutgoing(ctx, p, id, revision, integrations.RuleSettings{}, &active, destination)
}

// An edit confined to one recipient preserves the other's queued work.
// A new publisher, rule switch, trigger or shared request starts both afresh.
func (pub outgoingPublication) next(actor string, old integrations.OutgoingRule, input integrations.RuleSettings) outgoingPublication {
	next := outgoingPublication{actor: actor}
	// PostgreSQL jsonb rewrites filter whitespace and object order.
	// Compare decoded values without rounding exact JSON numbers.
	shared := func(s integrations.RuleSettings) map[string]any {
		// Renaming the rule does not change triggers or outgoing requests.
		s.Label = ""
		s.PrimaryDisabled, s.Additional = false, nil
		s.HTTP.Origin, s.HTTP.URL = "", workflows.Binding{}
		raw, err := json.Marshal(s)
		if err != nil {
			return nil
		}
		value, _ := jsonutil.ParseObject(raw)
		return value
	}
	previous := shared(old.RuleSettings)
	same := pub.actor == actor && previous != nil && reflect.DeepEqual(previous, shared(input))
	next.trigger = old.Revision + 1
	if same {
		next.trigger = pub.trigger
	}
	if !input.PrimaryDisabled {
		next.primary = old.Revision + 1
		if same && pub.primary > 0 && input.HTTP.Origin == old.HTTP.Origin && reflect.DeepEqual(input.HTTP.URL, old.HTTP.URL) {
			next.primary = pub.primary
		}
	}
	if a := input.Additional; a != nil {
		next.additional = new(int64)
		if a.Active {
			*next.additional = old.Revision + 1
			if same && pub.additional != nil && *pub.additional > 0 && reflect.DeepEqual(a, old.Additional) {
				*next.additional = *pub.additional
			}
		}
	}
	return next
}

func (r *RecordRepository) editOutgoing(ctx context.Context, p access.Principal, id string, revision int64, input integrations.RuleSettings, activate *bool, restore string) (integrations.OutgoingRule, error) {
	var rule integrations.OutgoingRule
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("update"); err != nil {
			return err
		}
		actor := p.SubjectID
		var pub outgoingPublication
		var previousStart string
		if id == "" {
			if revision != 0 || activate != nil {
				return records.ErrInvalid
			}
			rule.ID = records.NewID()
		} else {
			var err error
			rule, pub, err = r.loadOutgoing(t, id, true)
			if err != nil {
				return err
			}
			if rule.Revision != revision {
				return records.ErrConflict
			}
			previousStart = rule.Trigger.StartAt
			if activate != nil {
				// A switch never upgrades the rule to the authority of another editor.
				actor = pub.actor
				input = rule.RuleSettings
				input.Active = *activate
				switch restore {
				case "primary":
					if !input.PrimaryDisabled {
						return records.ErrInvalid
					}
					input.PrimaryDisabled = false
				case "additional":
					if input.Additional == nil || input.Additional.Active {
						return records.ErrInvalid
					}
					a := *input.Additional
					a.Active = true
					input.Additional = &a
				}
			}
		}
		previous := rule
		if activate == nil {
			previous = rule.WorkingCopy()
		}
		if input.FromVersion != 0 {
			if activate != nil || input.Draft || !input.Active || id == "" {
				return records.ErrInvalid
			}
			var err error
			previous, err = r.outgoingSnapshot(t, id, input.FromVersion)
			if err != nil {
				return err
			}
			input.FromVersion = 0
			rule.WorkingVersion = max(rule.WorkingVersion, rule.PublishedVersion+1)
		}
		if err := input.ApplySaved(previous); err != nil {
			return err
		}
		if rule.ActionKey != "" || input.ActionKey != "" {
			if err := t.subscriptionGrant(); err != nil {
				return err
			}
		}
		draft := input.Draft
		input.Draft = false
		rule.WorkingVersion = max(1, rule.WorkingVersion)
		if activate == nil {
			if rule.WorkingVersion == rule.PublishedVersion {
				a, b := previous.RuleSettings, input
				a.Active = b.Active
				if !reflect.DeepEqual(a, b) {
					rule.WorkingVersion++
				}
			}
			rule.Unpublished = nil
			if draft {
				if input.Active || strings.TrimSpace(input.Label) == "" || input.Object == "User" || input.Trigger.WebhookKey != "" {
					return records.ErrInvalid
				}
				if input.Object != "" {
					if err := t.allow(input.Object, "read"); err != nil {
						return err
					}
				}
				if rule.PublishedVersion > 0 {
					// Deactivate without changing the previous publisher or request.
					copy := input
					rule.Unpublished = &copy
					input = rule.RuleSettings
					input.Active = false
					actor = pub.actor
				}
			}
		}
		if !draft && activate == nil || input.Active && rule.PublishedVersion == 0 {
			rule.PublishedVersion = rule.WorkingVersion
		}
		next := pub.next(actor, rule, input)
		rule.RuleSettings = input
		rule.Revision++
		if !draft && (activate == nil || *activate || restore != "") {
			if err := t.validateOutgoing(rule, r.workflowRequests); err != nil {
				return err
			}
			if rule.ActionKey != "" {
				settings, err := t.subscriptionSettings(rule.ActionKey)
				if err != nil {
					return err
				}
				if err := checkOutgoingSubscriber(settings, rule); err != nil {
					return err
				}
			}
		}
		return r.storeOutgoing(t, rule, pub, next, previousStart)
	})
	return rule.Redacted(), err
}

// Discover subscriptions without opening every rule's sealed request.
// Keep the command and response shapes independent of the storage layout.
type storedOutgoingTrigger struct {
	workflows.Trigger
	ActionKey string `json:"actionKey,omitempty"`
}

func (r *RecordRepository) storeOutgoing(t *recordTx, rule integrations.OutgoingRule, pub, next outgoingPublication, previousStart string) error {
	ctx := t.ctx
	sealed, err := r.outgoing.SealRule(rule, next.actor)
	if err != nil {
		return err
	}
	statement := `INSERT INTO ` + outgoingRules + `(id,revision,actor,label,active,object_key,scope,trigger,sealed,primary_since,additional_since,trigger_since)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`
	if pub.actor != "" {
		statement = `UPDATE ` + outgoingRules + ` SET revision=$2,actor=$3,label=$4,active=$5,object_key=$6,scope=$7,trigger=$8,sealed=$9,
   primary_since=$10,additional_since=$11,trigger_since=$12,
   primary_started=CASE WHEN primary_since=$10 THEN primary_started ELSE clock_timestamp() END,
   additional_started=CASE WHEN additional_since IS NOT DISTINCT FROM $11 THEN additional_started ELSE clock_timestamp() END
   WHERE id=$1`
	}
	trigger := storedOutgoingTrigger{Trigger: rule.Trigger, ActionKey: rule.ActionKey}
	_, err = t.Exec(ctx, statement, rule.ID, rule.Revision, next.actor, rule.Label, rule.Active, rule.Object, rule.Scope, trigger, sealed, next.primary, next.additional, next.trigger)
	if err != nil {
		return err
	}
	var label, object *string
	if rule.Unpublished != nil {
		label, object = &rule.Unpublished.Label, &rule.Unpublished.Object
	}
	if _, err = t.Exec(ctx, "UPDATE "+outgoingRules+" SET working_version=$2,published_version=$3,draft_label=$4,draft_object=$5 WHERE id=$1", rule.ID, rule.WorkingVersion, rule.PublishedVersion, label, object); err != nil {
		return err
	}
	if rule.Active {
		if _, err := t.Exec(ctx, `INSERT INTO `+outgoingVersions+` SELECT id,published_version,revision,actor,label,object_key,scope,trigger,sealed FROM `+outgoingRules+` WHERE id=$1 ON CONFLICT(id,version) DO NOTHING`, rule.ID); err != nil {
			return err
		}
	}
	// Cancel superseded deliveries, including sleeping probes, without
	// erasing their earlier attempts. Claimed work rechecks before I/O.
	var stopped []string
	if pub.primary > 0 && next.primary != pub.primary {
		stopped = append(stopped, rule.ID+":primary")
	}
	if pub.additional != nil && *pub.additional > 0 && (next.additional == nil || *next.additional != *pub.additional) {
		stopped = append(stopped, rule.ID+":additional")
	}
	if len(stopped) > 0 {
		_, err = t.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET state='canceled'
            WHERE group_id=$1 AND kind=$2 AND serial_key=ANY($3) AND state='queued'`, integrations.OutboundGroup, integrations.OutgoingKind, stopped)
	}
	if err != nil || !rule.Active || !rule.Trigger.Scheduled() || next.trigger != rule.Revision {
		return err
	}
	ticket := outgoingTicket{RuleID: rule.ID, Revision: rule.Revision, Source: "schedule"}
	return t.scheduleOutgoing(ticket, next.actor, rule.Trigger, t.evaluationTime, previousStart == rule.Trigger.StartAt)
}

func (r *RecordRepository) DeleteOutgoing(ctx context.Context, p access.Principal, id string, revision int64) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("update"); err != nil {
			return err
		}
		var subscribed bool
		err := t.QueryRow(ctx, "DELETE FROM "+outgoingRules+" WHERE id=$1 AND revision=$2 RETURNING trigger ? 'actionKey'", id, revision).Scan(&subscribed)
		if errors.Is(err, pgx.ErrNoRows) {
			return records.ErrConflict
		}
		if err == nil && subscribed {
			return t.subscriptionGrant()
		}
		return err
	})
}

func (r *RecordRepository) OutgoingHistory(ctx context.Context, p access.Principal, id string) ([]integrations.Delivery, error) {
	items := []integrations.Delivery{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("read"); err != nil {
			return err
		}
		// Retain the current probe even when over 50 newer events have
		// piled up. Bound both lookups with the recipient indexes.
		rows, err := t.Query(ctx, `SELECT j.id::text,j.created_at,d.destination,
   CASE WHEN j.state IN ('running','failed','canceled') THEN j.state ELSE coalesce(nullif(j.checkpoint->>'state',''),j.state) END,
   coalesce((j.checkpoint->>'status')::integer,0),j.checkpoint->'attempts',
   CASE WHEN j.state='queued' AND j.checkpoint IS NOT NULL THEN j.due END
   FROM `+outgoingRules+` r CROSS JOIN (VALUES ('primary'),('additional')) d(destination)
   CROSS JOIN LATERAL (
     SELECT id,created_at,checkpoint,state,due FROM mpcrm_jobs.jobs WHERE id IN (
        (SELECT id FROM mpcrm_jobs.jobs
          WHERE group_id=$2 AND kind=$3 AND serial_key=r.id::text||':'||d.destination
          ORDER BY created_at DESC,id DESC LIMIT 50)
        UNION
        SELECT id FROM mpcrm_jobs.jobs
          WHERE group_id=$2 AND kind=$3 AND serial_key=r.id::text||':'||d.destination
            AND state IN ('queued','running') AND checkpoint IS NOT NULL
     )
     ORDER BY (state IN ('queued','running') AND checkpoint IS NOT NULL) DESC,created_at DESC,id DESC LIMIT 50
   ) j WHERE r.id=$1 ORDER BY (j.state IN ('queued','running') AND j.checkpoint IS NOT NULL) DESC,j.created_at DESC,j.id DESC`, id, integrations.OutboundGroup, integrations.OutgoingKind)
		if err != nil {
			return err
		}
		var item integrations.Delivery
		_, err = pgx.ForEachRow(rows, []any{&item.ID, &item.At, &item.Destination, &item.State, &item.Status, &item.Attempts, &item.NextAt}, func() error { item.Report(); items = append(items, item); return nil })
		return err
	})
	return items, err
}
