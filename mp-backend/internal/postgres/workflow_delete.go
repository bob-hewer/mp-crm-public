package postgres

import (
	"context"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
)

// Keep published versions, execution state and their foreign keys intact.
// The key stays reserved so an old reference cannot resolve to a new process.
func (r *RecordRepository) DeleteWorkflow(ctx context.Context, p access.Principal, key string, revision, published int64) error {
	return r.runMutation(ctx, p, "", func(t *recordTx) error {
		if err := lockAdministrator(ctx, t.Tx, p, records.ErrForbidden); err != nil {
			return err
		}
		d, err := t.workflowDraft(key, true)
		if err != nil {
			return err
		}
		// First activation can change the active pointer without editing the draft.
		if d.Revision != revision || d.Published != published {
			return records.ErrConflict
		}
		if err := t.checkWorkflowReferences(key); err != nil {
			return err
		}
		if err := t.cancelWorkflowDates(key); err != nil {
			return err
		}
		_, err = t.Exec(ctx, "UPDATE "+workflowDrafts+" SET deleted_at=statement_timestamp(), active=0, revision=revision+1 WHERE key=$1", key)
		return err
	})
}

func (t *recordTx) cancelWorkflowDates(key string) error {
	_, err := t.Exec(t.ctx, "UPDATE "+workflowRuns+" SET status='cancelled',wake_at=NULL WHERE key=$1 AND status='pending' AND cause LIKE 'date:%'", key)
	return err
}

func (t *recordTx) checkWorkflowReferences(key string) error {
	// Deletion checks the authored references, including bindings suspended
	// on this installation. A restart must be able to restore those bindings.
	policy := records.KanbanCapabilities{EntryAutomations: true, ExitAutomations: true}
	match := func(binding records.WorkflowBinding) bool { return binding.Key == key }
	referenced := func(column expressions.ColumnConditions) bool {
		return slices.ContainsFunc(column.EntryAutomations, match) || slices.ContainsFunc(column.ExitAutomations, match)
	}
	columns, err := expressions.CompileColumns(t.cat, t.defs, policy)
	if err != nil {
		return err
	}
	for _, fields := range columns {
		for _, values := range fields {
			for _, column := range values {
				if referenced(column) {
					return records.ErrInUse
				}
			}
		}
	}
	models, err := pipelines.CompileFor(t.cat, t.defs, policy)
	if err != nil {
		return err
	}
	for _, model := range models {
		for _, graph := range model.Variants() {
			for _, stage := range graph.Stages {
				if referenced(stage.ColumnConditions) {
					return records.ErrInUse
				}
			}
			for _, edge := range graph.Transitions {
				if slices.ContainsFunc(edge.Automations, match) {
					return records.ErrInUse
				}
			}
		}
	}
	// Follow only published roots and their pinned dependencies. Older versions
	// used just by historical runs remain executable without blocking deletion.
	// For drafts, descend through nested graphs only: a JSON literal may contain
	// an unrelated property named "process".
	var used bool
	err = t.QueryRow(t.ctx, `WITH RECURSIVE
		other AS (SELECT key,active,draft FROM `+workflowDrafts+` WHERE key<>$1 AND deleted_at IS NULL),
		live(key,version) AS (
			SELECT key,active FROM other WHERE active>0
			UNION
			SELECT child.key,child.value::bigint FROM live
			JOIN `+workflowVersions+` v USING (key,version)
			CROSS JOIN LATERAL jsonb_each_text(v.bindings) child
		),
		steps(node) AS (
			SELECT n.value FROM other CROSS JOIN LATERAL jsonb_each(other.draft->'nodes') n
			UNION ALL
			SELECT n.value FROM steps
			CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN steps.node ? 'body'
				THEN jsonb_build_array(steps.node->'body') ELSE steps.node->'branches' END) subgraph
			CROSS JOIN LATERAL jsonb_each(subgraph.value->'nodes') n
		)
		SELECT EXISTS (SELECT FROM `+taskColumnRules+` WHERE property IN ('entryAutomations','exitAutomations')
 AND value @> jsonb_build_array(jsonb_build_object('key',$1::text))) OR
 EXISTS (SELECT FROM live WHERE key=$1) OR
			EXISTS (SELECT FROM other WHERE draft->>'compensation'=$1) OR
			EXISTS (SELECT FROM steps WHERE node->>'process'=$1)`, key).Scan(&used)
	if err != nil {
		return err
	}
	if used {
		return records.ErrInUse
	}
	return nil
}
