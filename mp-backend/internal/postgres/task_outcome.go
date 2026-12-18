package postgres

import (
	"errors"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type taskOutcomeColumn struct {
	field, target, sql string
}

// Keep this hint in the task page query, even when the caller only wants
// status. A nonzero value is the related row's ordinary read mask. No target
// identifier or existing outcome needs to travel in the projection.
func (t *recordTx) taskOutcomeColumns(plan *selection) ([]taskOutcomeColumn, error) {
	readable := func(object, field, key string) bool {
		return t.cat.AttributeUse(object, key).Visible && records.ReadableField(t.cat, t.actor, object, field) &&
			t.decisions[object].PermitsValue("read", metadata.AnyScope, field, key)
	}
	if !readable("Task", "status", "status") || !readable("Task", "outcome", "outcome") {
		return nil, nil
	}
	var columns []taskOutcomeColumn
	for _, source := range [...]taskOutcomeColumn{{field: "board", target: "TaskBoard"}, {field: "taskType", target: "TaskType"}} {
		key := source.field + "Id"
		if !readable("Task", source.field, key) {
			continue
		}
		if err := t.allow(source.target, "read"); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return nil, err
		}
		if !readable(source.target, "requireOutcome", "requireOutcome") {
			continue
		}
		d := t.decisions[source.target]
		mask := t.scopeExpr(source.target, d, d.RequiredScopes("read"), &plan.args)
		source.sql = `CASE WHEN o.` + attr(key) + ` IS NOT NULL AND coalesce(btrim(o.` + attr("outcome") + `),'')=''
 THEN COALESCE((SELECT target.scopes FROM (
    SELECT o.id, ` + mask + ` AS scopes FROM ` + objectTable(source.target) + ` o
    JOIN ` + lifecycle + ` l ON l.id=o.id
    WHERE ` + activeKeyPredicate(source.target, "o") + activeClause(source.target) + ` AND o.` + attr("requireOutcome") + `
 ) target WHERE target.id=o.` + attr(key) + `),0) ELSE 0 END`
		columns = append(columns, source)
	}
	return columns, nil
}

func (t *recordTx) projectTaskOutcome(row *records.Row, scanned *recordPageRow, columns []taskOutcomeColumn) {
	readable := func(field, key string) bool {
		visible := row.RuleStates[field].Visible
		return (visible == nil || *visible) && t.decisions["Task"].PermitsValue("read", scanned.scopes, field, key)
	}
	if _, ok := row.Values["status"]; !ok || !readable("status", "status") || !readable("outcome", "outcome") {
		return
	}
	for i, col := range columns {
		mask := scanned.outcome[i]
		if mask == 0 || !readable(col.field, col.field+"Id") ||
			!t.decisions[col.target].PermitsValue("read", mask, "requireOutcome", "requireOutcome") {
			continue
		}
		if row.RuleStates == nil {
			row.RuleStates = make(map[string]records.RuleState)
		}
		state := row.RuleStates["status"]
		state.RequiresOutcome = true
		row.RuleStates["status"] = state
		return
	}
}
