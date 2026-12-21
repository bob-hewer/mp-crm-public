package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

const outgoingLaunches = recordNamespace + ".outgoing_launches"
const actionTargetCheck = "CONSTRAINT workflow_actions_target CHECK (process IS NULL OR outgoing_id IS NULL)"

// Legacy fixed targets retain their foreign keys. Standalone actions have
// neither target and can be referenced by independently configured triggers.
func checkOutgoingActions(ctx context.Context, tx pgx.Tx, migrate bool) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid=$1::regclass AND attname='outgoing_action_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		if !migrate {
			return migrationNeeded("outgoing webhook actions")
		}
		if _, err := tx.Exec(ctx, `ALTER TABLE `+workflowActions+` ALTER COLUMN process DROP NOT NULL,
    ADD COLUMN outgoing_id uuid REFERENCES `+outgoingRules+` ON DELETE CASCADE,
    ADD `+actionTargetCheck+`;
    CREATE INDEX workflow_actions_outgoing ON `+workflowActions+`(outgoing_id) WHERE outgoing_id IS NOT NULL;
    CREATE TABLE `+outgoingLaunches+` (
     id uuid PRIMARY KEY, rule_id uuid NOT NULL, version bigint NOT NULL,
     actor uuid NOT NULL, credential text NOT NULL, request_key text NOT NULL, fingerprint bytea NOT NULL,
     settings jsonb NOT NULL, frame jsonb NOT NULL, UNIQUE(actor,request_key));
    ALTER TABLE `+accountRegistration+` ADD COLUMN outgoing_action_store oid;
    UPDATE `+accountRegistration+` SET outgoing_action_store='`+outgoingLaunches+`'::regclass::oid WHERE singleton;
    ALTER TABLE `+accountRegistration+` ALTER COLUMN outgoing_action_store SET NOT NULL`); err != nil {
			return err
		}
	}
	var valid bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(outgoing_action_store=to_regclass($1)::oid,false) FROM `+accountRegistration+` WHERE singleton`, outgoingLaunches).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return errors.New("outgoing action receipts were lost or replaced")
	}
	if _, err := tx.Exec(ctx, "SELECT a.outgoing_id,r.rule_id,r.version,r.frame,r.settings FROM "+workflowActions+" a,"+outgoingLaunches+" r LIMIT 0"); err != nil {
		return err
	}
	// Upgrade only the original exclusive-or check. A missing or changed
	// invariant on an installed store is not evidence of an older version.
	var prior, current bool
	if err := tx.QueryRow(ctx, `SELECT
		EXISTS (SELECT FROM pg_constraint WHERE conrelid=$1::regclass AND conname='workflow_actions_check'
			AND contype='c' AND convalidated AND pg_get_expr(conbin,conrelid)='((process IS NULL) <> (outgoing_id IS NULL))'),
		EXISTS (SELECT FROM pg_constraint WHERE conrelid=$1::regclass AND conname='workflow_actions_target'
			AND contype='c' AND convalidated AND pg_get_expr(conbin,conrelid)='((process IS NULL) OR (outgoing_id IS NULL))')`, workflowActions).Scan(&prior, &current); err != nil {
		return err
	}
	if prior == current {
		return errors.New("invalid workflow action target constraint")
	}
	if prior {
		if !migrate {
			return migrationNeeded("standalone workflow actions")
		}
		_, err := tx.Exec(ctx, "ALTER TABLE "+workflowActions+" DROP CONSTRAINT workflow_actions_check, ADD "+actionTargetCheck)
		return err
	}
	return nil
}

func checkOutgoingTarget(rule integrations.OutgoingRule, settings workflows.ActionSettings) error {
	// A selection applies a record-scoped request to every explicit row.
	if settings.Scope == "selection" && rule.Scope == "record" {
		settings.Scope = "record"
	}
	if rule.Scope != settings.Scope {
		return &workflows.Issue{Input: "scope"}
	}
	return settings.CheckTarget(rule.Definition())
}

func (r *RecordRepository) saveOutgoingAction(t *recordTx, key string, edit workflows.ActionEdit) (workflows.ManagedAction, error) {
	out := workflows.ManagedAction{Key: key, ActionEdit: edit}
	if err := t.outgoingAccess("update"); err != nil {
		return out, err
	}
	rule, _, err := r.loadOutgoing(t, edit.OutgoingID, false)
	if err != nil {
		return out, err
	}
	if err := t.validateOutgoing(rule, r.workflowRequests); err != nil {
		return out, err
	}
	if err := checkOutgoingTarget(rule, edit.Settings); err != nil {
		return out, err
	}
	out.OutgoingLabel = rule.Label
	if rule.Active {
		out.Published = rule.Revision
	}
	raw, err := json.Marshal(edit.Settings)
	if err != nil || len(raw) > workflows.MaxBytes {
		return out, records.ErrInvalid
	}
	stmt := "UPDATE " + workflowActions + " SET settings=$3,revision=revision+1 WHERE key=$1 AND outgoing_id=$2 AND revision=$4 RETURNING revision"
	if edit.Revision == 0 {
		stmt = "INSERT INTO " + workflowActions + " (key,outgoing_id,settings,revision) VALUES ($1,$2,$3,$4::bigint+1) ON CONFLICT DO NOTHING RETURNING revision"
	}
	err = t.QueryRow(t.ctx, stmt, key, rule.ID, raw, edit.Revision).Scan(&out.Revision)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, records.ErrConflict
	}
	return out, err
}

func (t *recordTx) outgoingLaunchAccess(object string) error {
	allowed, err := t.readWithWriteScope(object)
	if err != nil {
		return err
	}
	if !allowed {
		return records.ErrForbidden
	}
	return nil
}

func (r *RecordRepository) outgoingActions(t *recordTx, add func(workflows.Action, workflows.ActionSettings)) error {
	rows, err := t.Query(t.ctx, `SELECT a.key,r.id::text,a.settings FROM `+workflowActions+` a JOIN `+outgoingRules+` r ON r.id=a.outgoing_id
 WHERE r.active AND (r.primary_since>0 OR r.additional_since>0) ORDER BY r.id`)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (workflows.ManagedAction, error) {
		var a workflows.ManagedAction
		err := row.Scan(&a.Key, &a.OutgoingID, &a.Settings)
		return a, err
	})
	if err != nil {
		return err
	}
	var rule integrations.OutgoingRule
	for _, item := range items {
		if !actionVisible(t.actor, item.Settings.Placements) {
			continue
		}
		if rule.ID != item.OutgoingID {
			rule, _, err = r.loadOutgoing(t, item.OutgoingID, false)
			if err != nil {
				return err
			}
		}
		if checkOutgoingTarget(rule, item.Settings) != nil {
			continue
		}
		if err := t.outgoingLaunchAccess(rule.Object); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return err
		}
		add(workflows.Action{Key: item.Key, Version: rule.Revision, Outgoing: true}, launchSettings(t.actor, rule.Parameters, item.Settings))
	}
	return nil
}

func (t *recordTx) beginOutgoingAction(rule integrations.OutgoingRule, settings workflows.ActionSettings, frame workflows.Frame, rows []records.Row, ends []int, request string, fp []byte) (workflows.Receipt, error) {
	receipt := workflows.Receipt{ID: records.NewID(), Version: rule.Revision}
	raw, err := json.Marshal(frame)
	if err != nil || len(raw) > workflows.MaxBytes {
		return workflows.Receipt{}, records.ErrInvalid
	}
	tag, err := t.Exec(t.ctx, `INSERT INTO `+outgoingLaunches+` (id,rule_id,version,actor,credential,request_key,fingerprint,settings,frame)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(actor,request_key) DO NOTHING`,
		receipt.ID, rule.ID, rule.Revision, t.actor.SubjectID, t.actor.KeyID, request, fp, settings, raw)
	if err != nil {
		return workflows.Receipt{}, err
	}
	if tag.RowsAffected() == 0 {
		previous, err := t.workflowReceipt(request)
		if err != nil {
			return workflows.Receipt{}, err
		}
		if !previous.matches("", fp) {
			return workflows.Receipt{}, records.ErrReplayKeyConflict
		}
		return previous.Receipt, nil
	}
	return receipt, t.queueOutgoingAction(rule, receipt.ID, rows, ends)
}

func (t *recordTx) outgoingActionBatches(rule integrations.OutgoingRule, publisher string, rows []records.Row) ([]int, error) {
	d := rule.Definition()
	node := d.Nodes[d.Start]
	if !node.NeedsHTTPRecord() {
		ends := make([]int, len(rows))
		for i := range rows {
			ends[i] = i + 1
		}
		return ends, nil
	}
	owner := newRecordTx(t.ctx, t.Tx, t.recordModel, workflowActor(publisher, ""), t.rules)
	if err := owner.allow(rule.Object, "read"); err != nil {
		return nil, err
	}
	return httpBatchEnds(node, len(rows), func(i int) (*workflows.HTTPRecord, error) {
		return owner.outgoingActionRecord(t, rule, rows[i].ID, t.evaluationTime)
	})
}

// Keep one launch identity and the caller's explicit order across both
// recipients. A launch without rows has a single request per recipient.
func (t *recordTx) queueOutgoingAction(rule integrations.OutgoingRule, launchID string, rows []records.Row, ends []int) error {
	ticket := outgoingTicket{RuleID: rule.ID, Revision: rule.Revision, Source: "action", LaunchID: launchID}
	if len(rows) == 0 {
		return t.queueOutgoing(ticket, launchID, nil)
	}
	start := 0
	ticket.Started = t.evaluationTime
	for _, end := range ends {
		row := rows[start]
		ticket.RecordID, ticket.Version = row.ID, row.Version
		if rule.HTTP.BatchSize != nil {
			ticket.Batch = nil
			for _, item := range rows[start:end] {
				ticket.Batch = append(ticket.Batch, item.ID)
			}
		}
		if err := t.queueOutgoing(ticket, launchID+":"+row.ID, nil); err != nil {
			return err
		}
		start = end
	}
	return nil
}

// Recheck both the publisher and the caller in the worker transaction.
func (t *recordTx) outgoingActionFrame(ticket outgoingTicket, rule integrations.OutgoingRule) (*recordTx, workflows.Frame, error) {
	var actor, key string
	var raw []byte
	var settings workflows.ActionSettings
	err := t.QueryRow(t.ctx, "SELECT actor::text,credential,settings,frame FROM "+outgoingLaunches+" WHERE id=$1 AND rule_id=$2 AND version=$3", ticket.LaunchID, ticket.RuleID, ticket.Revision).Scan(&actor, &key, &settings, &raw)
	if err != nil {
		return nil, nil, err
	}
	caller := newRecordTx(t.ctx, t.Tx, t.recordModel, workflowActor(actor, key), t.rules)
	if err := caller.outgoingLaunchAccess(rule.Object); err != nil {
		return nil, nil, err
	}
	var frame workflows.Frame
	if err := decodeWorkflow(raw, &frame); err != nil {
		return nil, nil, err
	}
	if err := caller.checkWorkflowTargets(settings.Parameters, frame, "input"); err != nil {
		return nil, nil, err
	}
	return caller, frame, nil
}
