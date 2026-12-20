package postgres

import (
	"context"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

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
		rows, err := t.Query(ctx, `SELECT id::text,revision,label,object_key,active FROM `+outgoingRules+`
    WHERE $1='' OR strpos(lower(label),lower($1))>0 ORDER BY created_at DESC,id LIMIT $2 OFFSET $3`, search, limit+1, offset)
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
			if err := rows.Scan(&item.ID, &item.Revision, &item.Label, &item.Object, &item.Active); err != nil {
				return err
			}
			page.Items = append(page.Items, item)
		}
		return rows.Err()
	})
	return page, err
}

func (r *RecordRepository) Outgoing(ctx context.Context, p access.Principal, id string) (integrations.OutgoingRule, error) {
	var rule integrations.OutgoingRule
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("update"); err != nil {
			return err
		}
		var err error
		rule, _, err = r.loadOutgoing(t, id, false)
		return err
	})
	return rule.Redacted(), err
}

func (r *RecordRepository) SaveOutgoing(ctx context.Context, p access.Principal, id string, revision int64, input integrations.RuleSettings) (integrations.OutgoingRule, error) {
	return r.editOutgoing(ctx, p, id, revision, input, nil)
}

func (r *RecordRepository) ActivateOutgoing(ctx context.Context, p access.Principal, id string, revision int64, active bool) (integrations.OutgoingRule, error) {
	return r.editOutgoing(ctx, p, id, revision, integrations.RuleSettings{}, &active)
}

func (r *RecordRepository) editOutgoing(ctx context.Context, p access.Principal, id string, revision int64, input integrations.RuleSettings, activate *bool) (integrations.OutgoingRule, error) {
	var rule integrations.OutgoingRule
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("update"); err != nil {
			return err
		}
		actor := p.SubjectID
		var previousStart string
		if id == "" {
			if revision != 0 || activate != nil {
				return records.ErrInvalid
			}
			rule.ID = records.NewID()
		} else {
			previous, publisher, err := r.loadOutgoing(t, id, true)
			if err != nil {
				return err
			}
			if previous.Revision != revision {
				return records.ErrConflict
			}
			rule = previous
			previousStart = previous.Trigger.StartAt
			if activate != nil {
				// A switch never upgrades the rule to the authority of another editor.
				actor = publisher
				input = previous.RuleSettings
				input.Active = *activate
			}
		}
		if err := input.ApplySaved(rule); err != nil {
			return err
		}
		rule.RuleSettings = input
		rule.Revision++
		if activate == nil || *activate {
			if err := t.validateOutgoing(rule, r.workflowRequests); err != nil {
				return err
			}
		}
		sealed, err := r.outgoing.SealRule(rule, actor)
		if err != nil {
			return err
		}
		statement := `INSERT INTO ` + outgoingRules + `(id,revision,actor,label,active,object_key,scope,trigger,sealed)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`
		if id != "" {
			statement = `UPDATE ` + outgoingRules + ` SET revision=$2,actor=$3,label=$4,active=$5,object_key=$6,scope=$7,trigger=$8,sealed=$9 WHERE id=$1`
		}
		_, err = t.Exec(ctx, statement, rule.ID, rule.Revision, actor, rule.Label, rule.Active, rule.Object, rule.Scope, rule.Trigger, sealed)
		if err != nil || !rule.Active || !rule.Trigger.Scheduled() {
			return err
		}
		ticket := outgoingTicket{RuleID: rule.ID, Revision: rule.Revision, Source: "schedule"}
		return t.scheduleOutgoing(ticket, actor, rule.Trigger, t.evaluationTime, previousStart == rule.Trigger.StartAt)
	})
	return rule.Redacted(), err
}

func (r *RecordRepository) DeleteOutgoing(ctx context.Context, p access.Principal, id string, revision int64) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.outgoingAccess("update"); err != nil {
			return err
		}
		tag, err := t.Exec(ctx, "DELETE FROM "+outgoingRules+" WHERE id=$1 AND revision=$2", id, revision)
		if err == nil && tag.RowsAffected() != 1 {
			return records.ErrConflict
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
		rows, err := t.Query(ctx, `SELECT j.id::text,j.created_at,coalesce(j.checkpoint->>'state',j.state),
   coalesce((j.checkpoint->>'status')::integer,0)
   FROM mpcrm_jobs.jobs j JOIN `+outgoingRules+` r ON r.id=$1
   WHERE j.group_id=$2 AND j.kind=$3 AND j.payload->>'ruleId'=r.id::text
   ORDER BY j.created_at DESC,j.id DESC LIMIT 50`, id, integrations.OutboundGroup, integrations.OutgoingKind)
		if err != nil {
			return err
		}
		var item integrations.Delivery
		_, err = pgx.ForEachRow(rows, []any{&item.ID, &item.At, &item.State, &item.Status}, func() error { items = append(items, item); return nil })
		return err
	})
	return items, err
}
