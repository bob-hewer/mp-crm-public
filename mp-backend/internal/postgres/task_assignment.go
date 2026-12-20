package postgres

import (
	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Use the assignee's own role snapshot and row predicate, including list
// membership and CRM ownership. The caller's cached grants must stay intact.
// IDs belong to this assignee. An empty selection checks all their tasks.
func (t *recordTx) inaccessibleTaskAssignments(subject string, ids []string) ([]string, error) {
	actor := iam.Principal{SubjectID: subject}
	membership, err := loadActorMembership(t.ctx, t.Tx, actor)
	if err != nil {
		return nil, err
	}
	reader := recordTx{recordModel: t.recordModel, actor: actor, membership: membership}
	d, ok := t.cat.RecordPermissions("Task", *membership)
	if !ok {
		return nil, records.ErrNotFound
	}
	args := []any{subject}
	query := "SELECT o.id::text FROM " + objectTable("Task") + " o WHERE " + activeKeyPredicate("Task", "o") + " o." + attr("assigneeId") + "=$1"
	if len(ids) > 0 {
		query += " AND o.id=ANY(" + addArg(&args, ids) + "::text[]::uuid[])"
	}
	if d.AllowsObject("Task", "read") {
		query += " AND NOT (" + reader.scopeFilter("Task", d, "read", &args) + ")"
	}
	rows, err := t.Query(t.ctx, query+" ORDER BY o.id", args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// Moving an ancestor changes the classification of the entire subtree,
// including tasks that were not edited or readable by the caller.
func (t *recordTx) checkTaskAssignments(direct, branches []string) error {
	if len(direct)+len(branches) == 0 {
		return nil
	}
	rows, err := t.Query(t.ctx, `WITH RECURSIVE branch(id) AS (
		SELECT unnest($2::text[])::uuid
		UNION SELECT child.id FROM `+objectTable("Task")+` child JOIN branch b ON child.`+attr("parentTaskId")+`=b.id)
		SELECT o.`+attr("assigneeId")+`::text, array_agg(o.id::text)
		FROM `+objectTable("Task")+` o WHERE `+activeKeyPredicate("Task", "o")+` o.`+attr("assigneeId")+` IS NOT NULL
		AND o.id IN (SELECT id FROM branch UNION ALL SELECT unnest($1::text[])::uuid)
		GROUP BY 1 ORDER BY 1`, direct, branches)
	if err != nil {
		return err
	}
	type assignment struct {
		subject string
		ids     []string
	}
	groups, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (assignment, error) {
		var a assignment
		err := row.Scan(&a.subject, &a.ids)
		return a, err
	})
	if err != nil {
		return err
	}
	for _, group := range groups {
		invalid, err := t.inaccessibleTaskAssignments(group.subject, group.ids)
		if err != nil {
			return err
		}
		if len(invalid) != 0 {
			return taskInvalid("task_assignment")
		}
	}
	return nil
}
