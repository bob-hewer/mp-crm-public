package postgres

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// The lock on the continuation serializes delivery with answers, retries
// and cancellation. Only an active question has a task_id. A later wait,
// even at the same node, creates another task.
func (s *continuation) createAssignment(t *recordTx) error {
	n := s.d.Nodes[s.Node]
	if n.Task.Template && n.Task.Fields != nil {
		s.frame.SetTaskTime(t.evaluationTime)
	}
	if err := s.remember(t, "waiting", "", ""); err != nil {
		return err
	}
	if err := s.save(t); err != nil {
		return err
	}
	membership, err := loadActorMembership(t.ctx, t.Tx, workflowActor(s.Assignee, ""))
	if err != nil {
		return err
	}
	access, ok := t.cat.RecordPermissions("Task", *membership)
	if !ok || !access.AllowsObject("Task", "read") {
		return nil
	}
	// Dynamic source fields must never be copied to a less restricted record.
	// The original request is rendered anew under the reader's grants.
	caption, err := n.Task.Render(s.frame, s.publicTaskValue)
	if err != nil {
		return err
	}
	values := map[string]any{}
	if n.Task.Fields != nil {
		err = s.withTaskReads(t, true, func(author func(string) bool) error {
			bind := func(visible func(string) bool) error {
				values, err = n.Task.TaskValues(s.frame, visible)
				return err
			}
			if t.actor.SubjectID == s.Assignee && t.actor.KeyID == "" {
				return bind(author)
			}
			recipient := newRecordTx(t.ctx, t.Tx, t.recordModel, workflowActor(s.Assignee, ""), t.rules)
			recipient.membership = membership
			return s.withTaskReads(recipient, false, func(reader func(string) bool) error {
				return bind(func(path string) bool { return author(path) && reader(path) })
			})
		})
		if err != nil {
			return err
		}
		if _, ok := values["description"]; ok {
			values["description"], err = n.Task.TaskDescription(s.frame, s.publicTaskValue)
			if err != nil {
				return err
			}
		}
	}
	// A published legacy question can be initiated without grants to create
	// Task records. Only a fixed, unlisted system assignment is allowed there.
	// A configured placement or payload must pass the complete record graph.
	for _, action := range []string{"create", "read", "update"} {
		if err := t.allow("Task", action); err != nil {
			if len(values) == 0 && (errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound)) {
				return insertBasicAssignment(t.ctx, t.Tx, s.ID, s.Assignee, cmp.Or(n.Label, s.d.Label, s.Node))
			}
			return err
		}
	}
	values["name"] = cmp.Or(strings.TrimSpace(caption.Title), n.Label, s.d.Label, s.Node)
	values["assigneeId"] = s.Assignee
	// Published tag values are stable keys, including for an API-triggered run.
	row, err := t.newGraph(records.Ref{Object: "Task", ID: records.NewID()}).saveChange(records.Change{Values: values})
	if err != nil {
		return err
	}
	_, err = t.Exec(t.ctx, "UPDATE "+workflowRuns+" SET task_id=$2 WHERE id=$1", s.ID, row.ID)
	return err
}

func (t *recordTx) finishAssignment(id, status string) error {
	if id == "" {
		return nil
	}
	ref := records.Ref{Object: "Task", ID: id}
	version, err := t.recordVersion(ref, true)
	if err != nil {
		return err
	}
	// Status belongs to the pending question for system-created assignments,
	// not to the initiator's subsequent task grants.
	var system bool
	if err := t.QueryRow(t.ctx, "SELECT "+attr("createdById")+"=$2 FROM "+objectTable("Task")+" WHERE id=$1", id, iam.SystemUserID).Scan(&system); err != nil {
		return err
	}
	if system {
		change := t.trackChange(ref)
		change.After.Columns["status"] = nil
		change.After.Columns["completedAt"] = nil
		if err := t.historyColumns(map[string]*pendingChange{id: change}, true); err != nil {
			return err
		}
		if err := t.captureRelation("Task", "stage", []string{id}); err != nil {
			return err
		}
		if _, err := t.Exec(t.ctx, "UPDATE "+objectTable("Task")+" SET "+attr("stageId")+"=NULL,"+attr("status")+"=$2,"+attr("completedAt")+"=CASE WHEN $2='completed' THEN now() END WHERE id=$1", id, status); err != nil {
			return err
		}
		return t.bumpRecords("Task", []string{id})
	}
	repo := RecordRepository{transaction: t}
	_, err = repo.Update(t.ctx, t.actor, "Task", id, records.Change{Version: version, Values: map[string]any{"status": status}})
	return err
}

// Inspect final rows, including inverse-link edits, stage-derived status,
// bulk writes and lifecycle changes. The corresponding answer removes
// the binding in the same transaction before this check.
func (t *recordTx) validateAssignments() error {
	var ids []string
	for id, c := range t.history {
		// Losing task access releases the ordinary assignee relation. The
		// restricted assignment stays answerable under its source grants.
		if c.Object == "Task" && (c.Action == "purge" || c.affects("status", "stage") || !c.revokedAssignee && c.affects("assignee")) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	var invalid bool
	err := t.QueryRow(t.ctx, `SELECT EXISTS(SELECT FROM `+workflowRuns+` r
 LEFT JOIN `+objectTable("Task")+` o ON o.id=r.task_id LEFT JOIN `+lifecycle+` l ON l.id=o.id
 WHERE r.task_id=ANY($1::text[]::uuid[]) AND
 (o.id IS NULL OR l.deleted_at IS NOT NULL OR o.`+attr("status")+` IN ('completed','cancelled') OR o.`+attr("assigneeId")+` IS DISTINCT FROM r.assignee))`, ids).Scan(&invalid)
	if err == nil && invalid {
		return records.ErrConflict
	}
	return err
}

func (t *recordTx) projectAssignments(rows []records.Row) error {
	if len(rows) == 0 || t.actor.KeyID != "" {
		return nil
	}
	byID := make(map[string]*records.Row, len(rows))
	for i := range rows {
		byID[rows[i].ID] = &rows[i]
	}
	result, err := t.Query(t.ctx, `SELECT task_id::text,CASE WHEN assignee=$2 THEN id::text ELSE '' END,actor=$2 AND credential=''
 FROM `+workflowRuns+` WHERE task_id=ANY($1::text[]::uuid[])`, sortedKeys(byID), t.actor.SubjectID)
	if err != nil {
		return err
	}
	var id string
	var assignment records.WorkflowTask
	_, err = pgx.ForEachRow(result, []any{&id, &assignment.RunID, &assignment.CanCancel}, func() error {
		item := assignment
		byID[id].WorkflowTask = &item
		return nil
	})
	return err
}

// A task identifies a single question, even in a nested parallel run.
// No client-supplied run ID is trusted to choose which tree to cancel.
func (r *RecordRepository) CancelWorkflowTask(ctx context.Context, p access.Principal, id string, version int64) error {
	if p.KeyID != "" || !records.ValidID(id) || version < 1 {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, "Task", func(t *recordTx) error {
		if err := authorizePrincipal(ctx, t.Tx, p, iam.RecordWriteScope); err != nil {
			return err
		}
		if err := t.checkAccess(records.Ref{Object: "Task", ID: id}, "read", nil); err != nil {
			return err
		}
		plan, err := t.planLifecycle("Task", "delete", map[string]int64{id: version})
		if err != nil {
			return err
		}
		var root string
		err = t.QueryRow(ctx, `WITH RECURSIVE ancestors(id,parent) AS (
 SELECT id,parent FROM `+workflowRuns+` WHERE task_id=$1 AND status='waiting'
 UNION ALL SELECT r.id,r.parent FROM `+workflowRuns+` r JOIN ancestors a ON r.id=a.parent
 ) SELECT id::text FROM ancestors WHERE parent IS NULL`, id).Scan(&root)
		if err != nil {
			return err
		}
		s, err := t.loadRun(root, true)
		if err != nil {
			return err
		}
		if s.actor.SubjectID != p.SubjectID || s.actor.KeyID != "" {
			return records.ErrForbidden
		}
		if err := s.visible(t); err != nil {
			return err
		}
		if err := s.cancel(t); err != nil {
			return err
		}
		return t.applyLifecycle(plan, "delete")
	})
}

// Only these inputs were explicitly shared at launch. A task can be moved
// to a different list, exported or read by a non-participant at any time.
func (s *continuation) publicTaskValue(path string) bool {
	if path == "loop.index" {
		return true
	}
	key, ok := strings.CutPrefix(path, "input.")
	return ok && s.Parent == "" && s.d.Parameters[key].Target == "" && s.frame[path].Kind != "uuid"
}

// Render protected substitutions only at the browser read boundary, never
// in the stored row, journal, export, workflow reads or another user's draft.
// Explicit edits replace the template when they differ from the public copy.
func (t *recordTx) displayAssignments(rows []records.Row) error {
	for i := range rows {
		row := &rows[i]
		binding := row.WorkflowTask
		if binding == nil || binding.RunID == "" {
			continue
		}
		name, _ := row.Values["name"].(string)
		description := row.Values["description"]
		if !strings.Contains(name, "…") && description == nil {
			continue
		}
		s, err := t.loadRun(binding.RunID, false)
		if err != nil {
			return err
		}
		if !s.Task.Template || s.TaskID != row.ID || s.Assignee != t.actor.SubjectID {
			continue
		}
		if err := s.visible(t); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				continue
			}
			return err
		}
		err = s.withTaskVisibility(t, func(visible func(string) bool) error {
			if strings.Contains(name, "…") {
				basic, err := s.Task.Render(s.frame, s.publicTaskValue)
				if err != nil {
					return err
				}
				if strings.TrimSpace(basic.Title) == name {
					caption, err := s.Task.Render(s.frame, visible)
					if err != nil {
						return err
					}
					row.Values["name"] = strings.TrimSpace(caption.Title)
				}
			}
			if description != nil && s.Task.Fields != nil {
				basic, err := s.Task.TaskDescription(s.frame, s.publicTaskValue)
				if err != nil {
					return err
				}
				original, err := json.Marshal(basic)
				if err != nil {
					return err
				}
				current, err := json.Marshal(description)
				if err != nil {
					return err
				}
				if basic != nil && bytes.Equal(original, current) {
					rendered, err := s.Task.TaskDescription(s.frame, visible)
					if err != nil {
						return err
					}
					row.Values["description"] = rendered
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}
