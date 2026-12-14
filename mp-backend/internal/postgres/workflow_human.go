package postgres

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

var _ workflows.Repository = (*RecordRepository)(nil)

// The private frame may contain historical business data, so only routing
// information, pending inputs and a redacted audit trail cross this boundary.
func (r *RecordRepository) WorkflowRun(ctx context.Context, p access.Principal, id string) (out workflows.Run, err error) {
	err = r.run(ctx, p, func(t *recordTx) error {
		s, err := t.loadRun(id, false)
		if err != nil {
			return err
		}
		if err := s.visible(t); err != nil {
			return err
		}
		rows, err := t.Query(ctx, "SELECT node,iteration,status,child,delivery,at FROM "+workflowHistory+" WHERE run_id=$1 ORDER BY seq", id)
		if err != nil {
			return err
		}
		out = s.Run
		if p.KeyID != "" {
			out.Approval = false
			out.Task = workflows.Task{}
			out.Form = integrationParameters(out.Form)
		}
		out.History = []workflows.Entry{}
		var e workflows.Entry
		_, err = pgx.ForEachRow(rows, []any{&e.Node, &e.Iteration, &e.Status, &e.Child, &e.Delivery, &e.At}, func() error { out.History = append(out.History, e); return nil })
		return err
	})
	return
}

func (s *continuation) visible(t *recordTx) error {
	if (t.actor.SubjectID != s.actor.SubjectID || t.actor.KeyID != s.actor.KeyID) && (s.Assignee != t.actor.SubjectID || t.actor.KeyID != "") {
		return records.ErrNotFound
	}
	if err := t.allow(s.d.Object, "read"); err != nil {
		return err
	}
	if id, ok := s.frame["context.id"].Data.(string); ok {
		return t.checkAccess(records.Ref{Object: s.d.Object, ID: id}, "read", nil)
	}
	return nil
}

// Both lists must apply the current object and row scopes before the page
// boundary. The object can differ between versions of the same process.
func (t *recordTx) workflowVisibility(objects []string, args *[]any) (string, error) {
	var filters []string
	for _, obj := range objects {
		err := t.allow(obj, "read")
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			continue
		}
		if err != nil {
			return "", err
		}
		objectParam := addArg(args, obj)
		scope := t.scopeFilter(obj, t.decisions[obj], "read", args)
		filters = append(filters, `(v.definition->>'object'=`+objectParam+` AND
      (NOT (r.frame ? 'context.id') OR EXISTS(SELECT FROM `+objectTable(obj)+` o
       WHERE o.id=(r.frame->'context.id'->>'Data')::uuid AND `+scope+`)))`)
	}
	return strings.Join(filters, " OR "), nil
}

func (r *RecordRepository) WorkflowRuns(ctx context.Context, p access.Principal, key, cursor string, limit int) (out workflows.Page[workflows.RunSummary], err error) {
	if p.KeyID != "" {
		return out, records.ErrForbidden
	}
	if key != "" && !workflows.ValidName(key) || limit < 1 || limit > records.MaxRequestRecords || cursor != "" && !records.ValidID(cursor) {
		return out, records.ErrInvalid
	}
	out.Items = []workflows.RunSummary{}
	err = r.run(ctx, p, func(t *recordTx) error {
		if err := authorizePrincipal(ctx, t.Tx, p, ""); err != nil {
			return err
		}
		rows, err := t.Query(ctx, `SELECT DISTINCT v.definition->>'object' FROM `+workflowVersions+` v
			WHERE ($2='' OR v.key=$2) AND EXISTS (SELECT FROM `+workflowRuns+` r
				WHERE r.actor=$1 AND r.credential='' AND r.key=v.key AND r.version=v.version)`, p.SubjectID, key)
		if err != nil {
			return err
		}
		objects, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		args := []any{p.SubjectID, key}
		visible, err := t.workflowVisibility(objects, &args)
		if err != nil || visible == "" {
			return err
		}
		stmt := `SELECT r.id::text,r.key,r.version,r.status,r.node,r.created_at FROM ` + workflowRuns + ` r
			JOIN ` + workflowVersions + ` v USING(key,version)
			WHERE r.actor=$1 AND r.credential='' AND ($2='' OR r.key=$2) AND (` + visible + `)`
		if cursor != "" {
			stmt += ` AND (r.created_at, r.id) < (SELECT created_at, id FROM ` + workflowRuns + `
				WHERE actor=$1 AND credential='' AND ($2='' OR key=$2) AND id=` + addArg(&args, cursor) + `)`
		}
		stmt += " ORDER BY r.created_at DESC,r.id DESC LIMIT " + addArg(&args, limit+1)
		rows, err = t.Query(ctx, stmt, args...)
		if err != nil {
			return err
		}
		out.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[workflows.RunSummary])
		if len(out.Items) > limit {
			out.Items = out.Items[:limit]
			out.NextCursor = out.Items[limit-1].ID
		}
		return err
	})
	return
}

func (r *RecordRepository) WorkflowInbox(ctx context.Context, p access.Principal) (out []workflows.Run, err error) {
	out = []workflows.Run{}
	if p.KeyID != "" {
		return nil, records.ErrForbidden
	}
	err = r.run(ctx, p, func(t *recordTx) error {
		if err := authorizePrincipal(ctx, t.Tx, p, ""); err != nil {
			return err
		}
		// Use only the routed object, record ID, task copy and form schema. The caller never
		// needs the execution inputs or other nodes to render a pending task.
		const source = ` FROM ` + workflowRuns + ` r JOIN ` + workflowVersions + ` v USING(key,version)
     WHERE r.status='waiting' AND r.assignee=$1`
		rows, err := t.Query(ctx, `SELECT DISTINCT v.definition->>'object'`+source, p.SubjectID)
		if err != nil {
			return err
		}
		objects, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		args := []any{p.SubjectID}
		visible, err := t.workflowVisibility(objects, &args)
		if err != nil || visible == "" {
			return err
		}
		stmt := `SELECT r.id::text,r.key,r.version,r.node,r.cause,coalesce(r.parent::text,''),
    v.definition->>'object',coalesce(r.frame->'context.id'->>'Data',''),
    v.definition->'nodes'->r.node->>'kind',v.definition->'nodes'->r.node->'form',
    coalesce(v.definition->'nodes'->r.node->'task','{}'::jsonb)` +
			source + " AND (" + visible + ") ORDER BY r.created_at,r.id LIMIT " + addArg(&args, records.MaxRequestRecords)
		rows, err = t.Query(ctx, stmt, args...)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (workflows.Run, error) {
			var kind string
			s := workflows.Run{Status: "waiting", Assignee: p.SubjectID, History: []workflows.Entry{}}
			err := row.Scan(&s.ID, &s.Process, &s.Version, &s.Node, &s.Cause, &s.Parent, &s.Object, &s.RecordID, &kind, &s.Form, &s.Task)
			if kind == "approval" {
				s.Approval = true
				s.Form = approvalForm()
			}
			return s, err
		})
		return err
	})
	return
}

func approvalForm() workflows.Parameters {
	return workflows.Parameters{"approved": {Kind: "boolean", Required: true}}
}

func (r *RecordRepository) RespondWorkflow(ctx context.Context, p access.Principal, id, action string, answer workflows.Answer) error {
	return r.runMutation(ctx, p, "", func(t *recordTx) error {
		s, err := t.loadRun(id, true)
		if err != nil {
			return err
		}
		if err := s.visible(t); err != nil {
			return err
		}
		if action == "answer" {
			if s.Assignee != p.SubjectID || p.KeyID != "" {
				return records.ErrForbidden
			}
			if s.Status != "waiting" || s.Node != answer.Node {
				return records.ErrConflict
			}
			if err := s.Form.Bind(s.frame, s.Node, answer.Values); err != nil {
				var issue *workflows.Issue
				if errors.As(err, &issue) {
					issue.Node = s.Node
				}
				return err
			}
			// Answering never delegates the approver's privileges to subsequent steps.
			t.actor = s.actor
			t.membership = nil
			clear(t.permissions)
			clear(t.decisions)
			if err := s.authorize(t); err != nil {
				return err
			}
			n := s.d.Nodes[s.Node]
			next := n.Next
			decision := "answered"
			if n.Kind == "approval" {
				decision = "approved"
				if answer.Values["approved"] == false {
					next = n.Else
					decision = "rejected"
				}
			}
			if err := s.remember(t, decision, "", ""); err != nil {
				return err
			}
			return s.advance(t, next, 0)
		}
		if p.SubjectID != s.actor.SubjectID || p.KeyID != s.actor.KeyID {
			return records.ErrForbidden
		}
		if err := authorizePrincipal(ctx, t.Tx, p, iam.RecordWriteScope); err != nil {
			return err
		}
		switch action {
		case "retry":
			if s.Status != "failed" {
				return records.ErrConflict
			}
			if err := s.authorize(t); err != nil {
				return err
			}
			if err := s.remember(t, "retried", "", ""); err != nil {
				return err
			}
			return s.advance(t, s.Node, s.iteration)
		case "cancel":
			if s.Status == "completed" || s.Status == "cancelled" || s.Parent != "" {
				return records.ErrConflict
			}
			// Include effects of descendants that have already committed. Waiting
			// for an answer or reading data alone requires no compensation.
			var effected bool
			if err := t.QueryRow(ctx, `WITH RECURSIVE tree(id) AS (
      SELECT id FROM `+workflowRuns+` WHERE id=$1 UNION ALL SELECT r.id FROM `+workflowRuns+` r JOIN tree ON r.parent=tree.id
    ), cancelled AS (
       UPDATE `+workflowRuns+` SET status='cancelled',assignee=NULL,wake_at=NULL
       WHERE id IN (SELECT id FROM tree) AND status NOT IN ('cancelled','completed')
    )
    SELECT EXISTS (SELECT FROM tree JOIN `+workflowRuns+` r USING(id)
      JOIN `+workflowVersions+` v USING(key,version)
      JOIN `+workflowHistory+` h ON h.run_id=r.id
      WHERE h.status='delivered' OR (h.status='completed' AND
        v.definition->'nodes'->h.node->>'kind' IN ('command','compound-command')))`, s.ID).Scan(&effected); err != nil {
				return err
			}
			var compensation string
			if key := s.d.Compensation; key != "" && effected {
				child, err := t.process(key, s.d.Children[key])
				if err != nil {
					return err
				}
				receipt, err := t.beginProcess(child, child.InitialFrame(), launch{Cause: "compensation:" + id, Depth: s.depth + 1})
				if err != nil {
					return err
				}
				compensation = receipt.ID
			}
			return s.remember(t, "cancelled", compensation, "")
		}
		return records.ErrInvalid
	})
}
