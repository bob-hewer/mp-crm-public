package postgres

import (
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

func (t *recordTx) importRecords(object string, rows []map[string]any, offset int64) error {
	plans, err := t.planScalarImports(object, rows)
	if err != nil {
		return err
	}
	if len(plans) > 0 {
		// A constraint error on a set does not identify its source row.
		// Keep the job fence and snapshot while undoing just the tentative
		// inserts, then diagnose the page in its original order.
		sp, err := t.Begin(t.ctx)
		if err != nil {
			return err
		}
		err = t.insertScalarImports(sp, object, plans, offset)
		if err == nil && len(t.calculations) > 0 {
			// The savepoint shares the record transaction. Refresh the whole
			// page once and keep source-row diagnostics on the fallback path.
			changed := make(map[records.Ref]bool, len(plans))
			for _, plan := range plans {
				changed[plan.ref] = true
			}
			err = t.refreshComputations(changed)
		}
		if err == nil {
			if err := sp.Commit(t.ctx); err != nil {
				return err
			}
			for _, plan := range plans {
				change := t.trackChange(plan.ref)
				change.Action = "create"
				for key := range plan.data.Columns {
					change.After.Columns[key] = nil
				}
				t.notifyGraphCommit(plan.ref)
			}
			return nil
		}
		if !importDataError(err) {
			return err
		}
		if rollbackErr := sp.Rollback(t.ctx); rollbackErr != nil {
			return rollbackErr
		}
		// This savepoint is the first record work in an import page. Drop
		// tentative computation baselines before replaying rows individually.
		t.history = nil
	}
	for i, values := range rows {
		if err := t.createImportedRecord(object, values); err != nil {
			return jobs.AtRow(offset+int64(i)+1, recordError(err))
		}
	}
	return nil
}

// Data exceptions, integrity constraints and oversized index entries can
// depend on a particular row. Never replay a transaction or transport failure.
func importDataError(err error) bool {
	var cause *pgconn.PgError
	if !errors.As(err, &cause) {
		return false
	}
	return strings.HasPrefix(cause.Code, "22") || strings.HasPrefix(cause.Code, "23") || cause.Code == "54000"
}

// Rules may edit other records. A relation can depend on previous rows,
// Role creates a publication checkpoint and PlanningResource initializes
// its booking policy in the graph writer. Keep those pages sequential.
func (t *recordTx) planScalarImports(object string, rows []map[string]any) ([]*plannedRecord, error) {
	if len(rows) < 2 || t.pipelines[object] != nil || len(t.columns[object]) != 0 || len(t.dynamic[object]) > 0 || len(t.generators[object]) > 0 || t.rules.BeforeSave != nil || object == "Role" || object == "PlanningResource" {
		return nil, nil
	}
	def := t.defs.Objects[object]
	for field := range def.Relations {
		if records.UnconditionallyRequired(def.Fields[field]) {
			return nil, nil
		}
	}
	plans := make([]*plannedRecord, 0, len(rows))
	for _, values := range rows {
		if err := t.ctx.Err(); err != nil {
			return nil, err
		}
		root := records.Node{Object: object, ID: records.NewID(), Values: values}
		graph, err := records.CommandGraph(t.cat, root, nil)
		if err != nil {
			return nil, nil
		}
		g := t.newGraph(graph.Root().Ref())
		if _, err := g.planGraphNodes(graph); err != nil {
			// A preceding row could fail a database constraint first.
			if errors.Is(err, records.ErrInvalid) || errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				return nil, nil
			}
			return nil, err
		}
		plan := g.nodes[root.ID]
		for key := range plan.data.Columns {
			if _, ft, ok := t.cat.RecordField(object, key); ok && (ft.Component == "image" || ft.Component == "attachments" || ft.Component == "rich_text") {
				return nil, nil
			}
		}
		if len(plan.data.Relations) != 0 {
			return nil, nil
		}
		plans = append(plans, plan)
	}
	return plans, nil
}

func (t *recordTx) insertScalarImports(tx pgx.Tx, object string, plans []*plannedRecord, offset int64) error {
	ids, types := make([]string, len(plans)), make([]string, len(plans))
	input := make([]map[string]any, len(plans))
	columns := make(map[string]bool)
	for i, plan := range plans {
		ids[i], types[i] = plan.ref.ID, object
		input[i] = map[string]any{"id": plan.ref.ID}
		for key, value := range plan.data.Columns {
			columns[key] = true
			input[i][schema.AttributeColumn(key)] = value
		}
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(t.ctx, insertRecordIdentities, ids, types); err != nil {
		return err
	}
	table := objectTable(object)
	cols := []string{"id", attr("createdAt"), attr("createdById"), attr("updatedAt"), attr("updatedById")}
	vals := []string{"v.id", "transaction_timestamp()", "$2", "transaction_timestamp()", "$2"}
	for _, key := range sortedKeys(columns) {
		cols = append(cols, attr(key))
		vals = append(vals, "v."+attr(key))
	}
	// Omitted optional fields have no database default and become NULL.
	// RETURNING gives each row's actual scope even when grants differ by
	// field. Check only the fields that the row submitted.
	args := []any{string(raw), t.actor.SubjectID}
	d := t.decisions[object]
	mask := t.scopeExpr(object, d, d.RequiredScopes("create")|d.Scopes("read"), &args)
	query := "INSERT INTO " + table + " AS o (" + strings.Join(cols, ",") + ") SELECT " + strings.Join(vals, ",") +
		" FROM pg_catalog.jsonb_populate_recordset(NULL::" + table + ", $1::jsonb) v RETURNING o.id::text," + mask
	rows, err := tx.Query(t.ctx, query, args...)
	if err != nil {
		return err
	}
	var id string
	var scope metadata.RowScopes
	matched := make(map[string]metadata.RowScopes, len(plans))
	if _, err := pgx.ForEachRow(rows, []any{&id, &scope}, func() error {
		matched[id] = scope
		return nil
	}); err != nil {
		return err
	}
	for i, plan := range plans {
		scope, ok := matched[plan.ref.ID]
		row := offset + int64(i) + 1
		if !ok || !d.Permits("create", scope, "") || !d.Permits("read", scope, "") {
			return jobs.AtRow(row, records.ErrNotFound)
		}
		if err := t.checkFields(object, d, "create", scope, t.writtenFields(object, plan.data)); err != nil {
			return jobs.AtRow(row, err)
		}
	}
	return nil
}
