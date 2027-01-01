package postgres

import (
	"context"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Like initial boards, a legacy wait gets a system-owned, unlisted task.
// Use only public captions. Never copy a saved private frame during upgrade.
func insertBasicAssignment(ctx context.Context, tx pgx.Tx, run, user, name string) error {
	id := records.NewID()
	if _, err := tx.Exec(ctx, insertRecordIdentities, []string{id}, []string{"Task"}); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO `+objectTable("Task")+`(id,`+attr("name")+`,`+attr("assigneeId")+`,`+attr("status")+`,`+attr("priority")+`,
 `+attr("createdAt")+`,`+attr("updatedAt")+`,`+attr("createdById")+`,`+attr("updatedById")+`)
 VALUES ($1,$2,$3,'open','normal',now(),now(),$4,$4)`, id, name, user, iam.SystemUserID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, "UPDATE "+workflowRuns+" SET task_id=$2 WHERE id=$1", run, id)
	return err
}

func reconcileWorkflowAssignments(ctx context.Context, tx pgx.Tx, c *metadata.Catalog) error {
	if _, ok := c.RelationBinding("Task", "assignee"); !ok {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT r.id::text,r.assignee::text,coalesce(
 CASE WHEN coalesce(v.definition->'nodes'->r.node->'task'->>'template','false')='false'
 THEN nullif(v.definition->'nodes'->r.node->'task'->>'title','') END,
 nullif(v.definition->'nodes'->r.node->>'label',''),v.definition->>'label',r.node)
 FROM `+workflowRuns+` r JOIN `+workflowVersions+` v USING(key,version)
 WHERE r.task_id IS NULL AND r.assignee IS NOT NULL AND r.status='waiting' FOR UPDATE OF r`)
	if err != nil {
		return err
	}
	type pending struct{ run, user, name string }
	tasks, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (pending, error) {
		var p pending
		err := row.Scan(&p.run, &p.user, &p.name)
		return p, err
	})
	if err != nil {
		return err
	}
	for _, p := range tasks {
		m, err := loadActorMembership(ctx, tx, workflowActor(p.user, ""))
		if err != nil {
			return err
		}
		if d, ok := c.RecordPermissions("Task", *m); !ok || !d.AllowsObject("Task", "read") {
			continue
		}
		if err := insertBasicAssignment(ctx, tx, p.run, p.user, p.name); err != nil {
			return err
		}
	}
	return nil
}
