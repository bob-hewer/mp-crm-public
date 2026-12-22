package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

const taskColumnRules = recordNamespace + ".task_column_rules"

// A named column is a record. Its administrator-only configuration must
// never be projected as record values, searchable text or field history.
func reconcileTaskColumnRules(ctx context.Context, tx pgx.Tx) error {
	var installed bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_catalog.pg_attribute
 WHERE attrelid=$1::regclass AND attname='task_column_rules_store' AND NOT attisdropped)`, accountRegistration).Scan(&installed); err != nil {
		return err
	}
	if !installed {
		_, err := tx.Exec(ctx, `CREATE TABLE `+taskColumnRules+`(
 stage_id uuid NOT NULL REFERENCES `+accountIdentities+`(id) ON DELETE CASCADE,
 property text NOT NULL, value jsonb NOT NULL,
 PRIMARY KEY(stage_id,property));
 ALTER TABLE `+accountRegistration+` ADD COLUMN task_column_rules_store regclass;
 UPDATE `+accountRegistration+` SET task_column_rules_store='`+taskColumnRules+`'::regclass WHERE singleton;
 ALTER TABLE `+accountRegistration+` ALTER COLUMN task_column_rules_store SET NOT NULL`)
		return err
	}
	var present bool
	if err := tx.QueryRow(ctx, "SELECT task_column_rules_store IS NOT DISTINCT FROM pg_catalog.to_regclass($1) FROM "+accountRegistration+" WHERE singleton", taskColumnRules).Scan(&present); err != nil {
		return err
	}
	if !present {
		return errors.New("task column rules storage was lost or replaced")
	}
	return nil
}

// Patches replace only the submitted property. An explicitly empty list
// clears that property. Disabled directions cannot be erased by a stale UI.
func (t *recordTx) saveTaskColumnRules(ref records.Ref, patch *records.ColumnRules) error {
	if ref.Object != "TaskStage" || patch.Entry == nil && patch.Exit == nil && patch.EntryAutomations == nil && patch.ExitAutomations == nil && patch.DisabledTargets == nil && patch.Required == nil && patch.ExitRequired == nil {
		return records.ErrInvalid
	}
	if err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden); err != nil {
		return err
	}
	if !t.kanban.EntryConditions && patch.Entry != nil || !t.kanban.ExitConditions && patch.Exit != nil ||
		!t.kanban.EntryAutomations && patch.EntryAutomations != nil || !t.kanban.ExitAutomations && patch.ExitAutomations != nil || !t.kanban.Transitions && patch.DisabledTargets != nil ||
		!t.kanban.EntryRequired && patch.Required != nil || !t.kanban.ExitRequired && patch.ExitRequired != nil {
		return records.ErrConflict
	}
	rules, err := expressions.BindColumn(t.cat, "Task", *patch, t.kanban)
	if err != nil {
		return fieldIssue(endpoint{ref, ""}, "invalid_condition")
	}
	for _, side := range [][]records.WorkflowBinding{rules.EntryAutomations, rules.ExitAutomations} {
		for _, binding := range side {
			d, err := t.columnProcess(binding.Key)
			if err != nil {
				return err
			}
			if d.Object != "Task" || binding.Phase == "before" && !t.canPrepare(d.Definition) {
				return records.ErrConflict
			}
		}
	}
	if len(rules.DisabledTargets) > 0 {
		targets := sortedKeys(rules.DisabledTargets)
		for _, target := range targets {
			if !records.ValidID(target) || target == ref.ID {
				return records.ErrInvalid
			}
		}
		var valid bool
		err := t.QueryRow(t.ctx, "SELECT count(*)=$3 FROM "+objectTable("TaskStage")+" s JOIN "+objectTable("TaskStage")+" d ON d."+attr("boardId")+"=s."+attr("boardId")+
			" WHERE s.id=$1 AND "+activeKeyPredicate("TaskStage", "d")+" d.id=ANY($2::text[]::uuid[])", ref.ID, targets, len(targets)).Scan(&valid)
		if err != nil {
			return err
		}
		if !valid {
			return records.ErrInvalid
		}
	}
	for _, item := range []struct {
		property string
		raw      json.RawMessage
		clear    bool
	}{
		{"required", patch.Required, len(rules.Required) == 0},
		{"exitRequired", patch.ExitRequired, len(rules.ExitRequired) == 0},
		{"entry", patch.Entry, rules.Entry == nil},
		{"exit", patch.Exit, rules.Exit == nil},
		{"entryAutomations", patch.EntryAutomations, len(rules.EntryAutomations) == 0},
		{"exitAutomations", patch.ExitAutomations, len(rules.ExitAutomations) == 0},
		{"disabledTargets", patch.DisabledTargets, len(rules.DisabledTargets) == 0},
	} {
		if item.raw == nil {
			continue
		}
		if item.clear {
			_, err = t.Exec(t.ctx, "DELETE FROM "+taskColumnRules+" WHERE stage_id=$1 AND property=$2", ref.ID, item.property)
		} else {
			_, err = t.Exec(t.ctx, "INSERT INTO "+taskColumnRules+" (stage_id,property,value) VALUES ($1,$2,$3) ON CONFLICT(stage_id,property) DO UPDATE SET value=EXCLUDED.value", ref.ID, item.property, item.raw)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// Fetch a direction once for all affected tasks. No rule-store query is
// issued for a disabled property, an empty side or a pure reorder.
func (t *recordTx) readTaskColumnRules(entries, exits []string) (map[string]records.ColumnRules, error) {
	result := map[string]records.ColumnRules{}
	for _, side := range []struct {
		enabled  bool
		property string
		ids      []string
	}{
		{t.kanban.EntryRequired, "required", entries},
		{t.kanban.ExitRequired, "exitRequired", exits},
		{t.kanban.EntryConditions, "entry", entries},
		{t.kanban.ExitConditions, "exit", exits},
		{t.kanban.EntryAutomations, "entryAutomations", entries},
		{t.kanban.ExitAutomations, "exitAutomations", exits},
		{t.kanban.Transitions, "disabledTargets", exits},
	} {
		if !side.enabled || len(side.ids) == 0 {
			continue
		}
		rows, err := t.Query(t.ctx, "SELECT stage_id::text,value FROM "+taskColumnRules+" WHERE property=$1 AND stage_id=ANY($2::text[]::uuid[])", side.property, side.ids)
		if err != nil {
			return nil, err
		}
		var id string
		var value json.RawMessage
		_, err = pgx.ForEachRow(rows, []any{&id, &value}, func() error {
			rules := result[id]
			switch side.property {
			case "required":
				rules.Required = value
			case "exitRequired":
				rules.ExitRequired = value
			case "entry":
				rules.Entry = value
			case "exit":
				rules.Exit = value
			case "entryAutomations":
				rules.EntryAutomations = value
			case "exitAutomations":
				rules.ExitAutomations = value
			case "disabledTargets":
				rules.DisabledTargets = value
			}
			result[id] = rules
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return result, nil
}

func (t *recordTx) bindTaskColumns(changes []columnChange) ([]columnChange, error) {
	var entries, exits []string
	for _, change := range changes {
		if change.to != "" {
			entries = append(entries, change.to)
		}
		if change.from != "" {
			exits = append(exits, change.from)
		}
	}
	sources, err := t.readTaskColumnRules(entries, exits)
	if err != nil {
		return nil, err
	}
	bound := map[string]expressions.ColumnConditions{}
	for id, source := range sources {
		rules, err := expressions.BindColumn(t.cat, "Task", source, t.kanban)
		if err != nil {
			return nil, records.ErrForbidden
		}
		bound[id] = rules
	}
	result := changes[:0]
	for _, change := range changes {
		change.bind(bound[change.from], bound[change.to])
		if !change.Empty() || len(change.required) > 0 {
			result = append(result, change)
		}
	}
	return result, nil
}
