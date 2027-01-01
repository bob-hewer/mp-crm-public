package postgres

import (
	"context"
	"errors"
	"maps"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

var _ workflows.Repository = (*RecordRepository)(nil)

// The private frame never leaves the server. An authored return value
// is available to the human initiator only while the original grants hold.
func (r *RecordRepository) WorkflowRun(ctx context.Context, p access.Principal, id string) (out workflows.Run, err error) {
	err = r.run(ctx, p, func(t *recordTx) error {
		s, err := t.loadRun(id, false)
		if err != nil {
			return err
		}
		audit := !s.participant(t)
		if audit {
			// A browser administrator may inspect progress, but never gains
			// the assignee's form, generated task copy or initiator's output.
			if err := lockAdministrator(ctx, t.Tx, p, records.ErrNotFound); err != nil {
				return err
			}
			if err := s.visibleContext(t); err != nil {
				return err
			}
			out = workflows.Run{
				ID: s.ID, Object: s.Object, RecordID: s.RecordID, Process: s.Process, Version: s.Version,
				Status: s.Status, Node: s.Node, Parent: s.Parent, WakeAt: s.WakeAt,
			}
		} else {
			if err := s.visible(t); err != nil {
				return err
			}
			out = s.Run
		}
		if result, ok := s.frame["result"]; ok && s.Status == "completed" && p.KeyID == "" && !audit {
			// A previously visible read result must not outlive its grants.
			if err := s.authorize(t); err == nil {
				out.Result = result.Data
			} else if !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
				return err
			}
		}
		if p.KeyID == "" {
			out.CanControl = s.actor.SubjectID == p.SubjectID && s.actor.KeyID == ""
			out.ProcessLabel = s.d.Label
			out.NodeLabel, out.NodeKind = s.d.Nodes[s.Node].Label, s.d.Nodes[s.Node].Kind
			if err := t.workflowRecordLabels(&out); err != nil {
				return err
			}
			if err := t.workflowUserLabels(workflowActorTitle, []string{id}, func(_ string, name string) { out.ActorLabel = name }); err != nil {
				return err
			}
		}
		if p.KeyID == "" && !audit && s.Task.Template {
			out.Task, err = s.renderTask(t)
			if err != nil {
				return err
			}
		}
		out.Task.Fields = nil
		if out.TaskID != "" {
			if err := t.checkAccess(records.Ref{Object: "Task", ID: out.TaskID}, "read", nil); err != nil {
				if !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
					return err
				}
				out.TaskID = ""
			}
		}
		if p.KeyID != "" {
			out.Approval = false
			out.TaskMove = nil
			out.Delivery, out.Root, out.TaskID = "", "", ""
			out.Task = workflows.Task{}
			out.Form = integrationParameters(out.Form)
		}
		out.History = []workflows.Entry{}
		rows, err := t.Query(ctx, "SELECT seq,node,iteration,status,child,delivery,at FROM "+workflowHistory+" WHERE run_id=$1 ORDER BY seq", id)
		if err != nil {
			return err
		}
		var e workflows.Entry
		var seq int64
		_, err = pgx.ForEachRow(rows, []any{&seq, &e.Node, &e.Iteration, &e.Status, &e.Child, &e.Delivery, &e.At}, func() error {
			if p.KeyID == "" {
				node := s.d.Nodes[e.Node]
				e.NodeLabel, e.NodeKind = node.Label, node.Kind
				e.Report(id, seq)
			}
			out.History = append(out.History, e)
			return nil
		})
		if p.KeyID == "" && out.Assignee != "" {
			out.WaitRevision = int64(len(out.History))
		}
		return err
	})
	return
}

// Labels follow today's record and field grants, independently of the pinned
// process caption. Batch the visible inbox page by object and never resolve
// a purged identity against a newly created record with the same ID.
func (t *recordTx) workflowRecordLabels(runs ...*workflows.Run) error {
	byID := map[string]*workflows.Run{}
	grouped := map[string][]string{}
	for _, run := range runs {
		if run.RecordID != "" {
			byID[run.ID] = run
			grouped[run.Object] = append(grouped[run.Object], run.ID)
		}
	}
	for object, ids := range grouped {
		err := t.workflowLabels(object, ids, workflowSourceTitle, func(id, label string) { byID[id].RecordLabel = label })
		if err != nil {
			return err
		}
	}
	return nil
}

type workflowTitle uint8

const (
	workflowSourceTitle workflowTitle = iota
	workflowActorTitle
	workflowAssigneeTitle
)

func (t *recordTx) workflowUserLabels(target workflowTitle, ids []string, set func(string, string)) error {
	if len(ids) == 0 {
		return nil
	}
	if err := t.allow("User", "read"); err != nil {
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			return nil
		}
		return err
	}
	return t.workflowLabels("User", ids, target, set)
}

func (t *recordTx) workflowLabels(object string, ids []string, target workflowTitle, set func(string, string)) error {
	title := t.relationTitle(object)
	if title == "" {
		return nil
	}
	join := "o.id=(r.frame->'context.id'->>'Data')::uuid AND NOT (r.frame ? 'context.purged')"
	switch target {
	case workflowActorTitle:
		join = "o.id=r.actor"
	case workflowAssigneeTitle:
		join = "o.id=r.assignee"
	}
	plan := t.baseSelection(object)
	query := "SELECT r.id::text,o." + attr(title) + "," + plan.mask + plan.tables +
		" JOIN " + workflowRuns + " r ON " + join + plan.from +
		" AND r.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
	rows, err := t.Query(t.ctx, query, plan.args...)
	if err != nil {
		return err
	}
	var id string
	var text *string
	var mask metadata.RowScopes
	_, err = pgx.ForEachRow(rows, []any{&id, &text, &mask}, func() error {
		if text != nil && t.decisions[object].PermitsValue("read", mask, title, title) {
			set(id, *text)
		}
		return nil
	})
	return err
}

func (s *continuation) participant(t *recordTx) bool {
	return t.actor.SubjectID == s.actor.SubjectID && t.actor.KeyID == s.actor.KeyID ||
		s.Assignee == t.actor.SubjectID && t.actor.KeyID == ""
}

func (s *continuation) visible(t *recordTx) error {
	if !s.participant(t) {
		return records.ErrNotFound
	}
	if err := s.visibleContext(t); err != nil {
		return err
	}
	if s.TaskMove != nil {
		return s.checkTaskMoveVisible(t)
	}
	return nil
}

func (s *continuation) visibleContext(t *recordTx) error {
	if err := t.allow(s.d.Object, "read"); err != nil {
		return err
	}
	if s.frame["context.purged"].Data == true && !t.decisions[s.d.Object].Admin {
		return records.ErrForbidden
	}
	if id, ok := s.frame["context.id"].Data.(string); ok {
		return t.checkAccess(records.Ref{Object: s.d.Object, ID: id}, "read", nil)
	}
	return nil
}

// All lists must apply the current object and row scopes before the page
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
		// A purge leaves no row to join against. Only its administrator can
		// inspect the run, including if that ID is subsequently reused.
		access := `(NOT (r.frame ? 'context.id') OR EXISTS(SELECT FROM ` + objectTable(obj) + ` o
       WHERE o.id=(r.frame->'context.id'->>'Data')::uuid AND ` + scope + `))`
		if t.decisions[obj].Admin {
			access = `(r.frame ? 'context.purged' OR ` + access + `)`
		} else {
			access = `(NOT (r.frame ? 'context.purged') AND ` + access + `)`
		}
		filters = append(filters, `(v.definition->>'object'=`+objectParam+` AND `+access+`)`)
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
		membership, err := loadActorMembership(ctx, t.Tx, p)
		if err != nil {
			return err
		}
		t.membership = membership
		args := []any{p.SubjectID, key, membership.Administrator}
		rows, err := t.Query(ctx, `SELECT DISTINCT v.definition->>'object' FROM `+workflowVersions+` v
			WHERE ($2='' OR v.key=$2) AND EXISTS (SELECT FROM `+workflowRuns+` r
				WHERE ($3 OR r.actor=$1 AND r.credential='') AND r.key=v.key AND r.version=v.version)`, args...)
		if err != nil {
			return err
		}
		objects, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		visible, err := t.workflowVisibility(objects, &args)
		if err != nil || visible == "" {
			return err
		}
		stmt := `SELECT r.id::text,r.key,r.version,r.status,r.node,r.created_at,
			v.definition->>'label',coalesce(v.definition->'nodes'->r.node->>'label',''),v.definition->'nodes'->r.node->>'kind'
			FROM ` + workflowRuns + ` r
			JOIN ` + workflowVersions + ` v USING(key,version)
			WHERE ($3 OR r.actor=$1 AND r.credential='') AND ($2='' OR r.key=$2) AND (` + visible + `)`
		if cursor != "" {
			stmt += ` AND (r.created_at, r.id) < (SELECT created_at, id FROM ` + workflowRuns + `
				WHERE ($3 OR actor=$1 AND credential='') AND ($2='' OR key=$2) AND id=` + addArg(&args, cursor) + `)`
		}
		stmt += " ORDER BY r.created_at DESC,r.id DESC LIMIT " + addArg(&args, limit+1)
		rows, err = t.Query(ctx, stmt, args...)
		if err != nil {
			return err
		}
		out.Items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (workflows.RunSummary, error) {
			var run workflows.RunSummary
			err := row.Scan(&run.ID, &run.Process, &run.Version, &run.Status, &run.Node, &run.CreatedAt,
				&run.ProcessLabel, &run.NodeLabel, &run.NodeKind)
			return run, err
		})
		if err != nil {
			return err
		}
		if len(out.Items) > limit {
			out.Items = out.Items[:limit]
			out.NextCursor = out.Items[limit-1].ID
		}
		ids := make([]string, len(out.Items))
		byID := make(map[string]*workflows.RunSummary, len(out.Items))
		for i := range out.Items {
			ids[i] = out.Items[i].ID
			byID[ids[i]] = &out.Items[i]
		}
		return t.workflowUserLabels(workflowActorTitle, ids, func(id, label string) { byID[id].ActorLabel = label })
	})
	return
}

func (r *RecordRepository) WorkflowInbox(ctx context.Context, p access.Principal) ([]workflows.Run, error) {
	page, err := r.WorkflowAssignments(ctx, p, workflows.InboxQuery{Limit: records.MaxRequestRecords})
	return page.Items, err
}

func assignmentCursor(at time.Time, id string) string {
	return at.UTC().Format(time.RFC3339Nano) + "," + id
}

// The two projections share ordering and record visibility. Only a human
// administrator may omit the assignee predicate, even with delegated graph access.
func (t *recordTx) assignmentRows(q workflows.InboxQuery, monitor bool, projection string) (pgx.Rows, error) {
	if t.actor.KeyID != "" {
		return nil, records.ErrForbidden
	}
	if q.Limit < 1 || q.Limit > records.MaxRequestRecords || q.ID != "" && (!records.ValidID(q.ID) || q.Cursor != "") {
		return nil, records.ErrInvalid
	}
	// Only human questions set an assignee. Timers and parent joins can
	// have the same waiting status, including in the same parallel run.
	var args []any
	source := ` FROM ` + workflowRuns + ` r JOIN ` + workflowVersions + ` v USING(key,version)
		WHERE r.status='waiting' AND r.assignee IS NOT NULL`
	if monitor {
		if err := lockAdministrator(t.ctx, t.Tx, t.actor, records.ErrForbidden); err != nil {
			return nil, err
		}
	} else {
		if err := authorizePrincipal(t.ctx, t.Tx, t.actor, ""); err != nil {
			return nil, err
		}
		source += " AND r.assignee=" + addArg(&args, t.actor.SubjectID)
	}
	if q.ID != "" {
		source += " AND r.id=" + addArg(&args, q.ID)
	}
	if q.Cursor != "" {
		date, afterID, _ := strings.Cut(q.Cursor, ",")
		after, err := time.Parse(time.RFC3339Nano, date)
		if err != nil || !records.ValidID(afterID) {
			return nil, records.ErrInvalid
		}
		// The previous row may have been answered or cancelled between requests.
		source += " AND (r.created_at,r.id)>(" + addArg(&args, after) + "," + addArg(&args, afterID) + ")"
	}
	rows, err := t.Query(t.ctx, `SELECT DISTINCT v.definition->>'object'`+source, args...)
	if err != nil {
		return nil, err
	}
	objects, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	visible, err := t.workflowVisibility(objects, &args)
	if err != nil || visible == "" {
		return nil, err
	}
	stmt := projection + source + " AND (" + visible + ") ORDER BY r.created_at,r.id LIMIT " + addArg(&args, q.Limit+1)
	return t.Query(t.ctx, stmt, args...)
}

func (r *RecordRepository) WorkflowMonitor(ctx context.Context, p access.Principal, cursor string, limit int) (page workflows.Page[workflows.AssignmentSummary], err error) {
	page.Items = []workflows.AssignmentSummary{}
	err = r.run(ctx, p, func(t *recordTx) error {
		const projection = `SELECT r.created_at,r.id::text,r.key,r.version,r.node,v.definition->>'label',
			coalesce(v.definition->'nodes'->r.node->>'label',''),v.definition->'nodes'->r.node->>'kind'`
		rows, err := t.assignmentRows(workflows.InboxQuery{Cursor: cursor, Limit: limit}, true, projection)
		if err != nil || rows == nil {
			return err
		}
		var at, last time.Time
		var item workflows.AssignmentSummary
		var ids []string
		_, err = pgx.ForEachRow(rows, []any{&at, &item.ID, &item.Process, &item.Version, &item.Node, &item.ProcessLabel, &item.NodeLabel, &item.NodeKind}, func() error {
			if len(ids) == limit {
				page.NextCursor = assignmentCursor(last, ids[limit-1])
				return nil
			}
			page.Items = append(page.Items, item)
			ids = append(ids, item.ID)
			last = at
			return nil
		})
		if err != nil {
			return err
		}
		byID := make(map[string]*workflows.AssignmentSummary, len(ids))
		for i, id := range ids {
			byID[id] = &page.Items[i]
		}
		return t.workflowUserLabels(workflowAssigneeTitle, ids, func(id, label string) { byID[id].AssigneeLabel = label })
	})
	return
}

func (r *RecordRepository) WorkflowAssignments(ctx context.Context, p access.Principal, q workflows.InboxQuery) (page workflows.Page[workflows.Run], err error) {
	page.Items = []workflows.Run{}
	err = r.run(ctx, p, func(t *recordTx) error {
		// Use only the routed object, record ID, task copy and form schema. The caller never
		// needs the execution inputs or other nodes to render a pending task.
		const projection = `SELECT r.created_at,(SELECT count(*) FROM ` + workflowHistory + ` WHERE run_id=r.id),
    coalesce(r.task_id::text,''),r.id::text,r.key,r.version,r.node,r.cause,coalesce(r.parent::text,''),
    v.definition->>'object',coalesce(r.frame->'context.id'->>'Data',''),
    v.definition->>'label',coalesce(v.definition->'nodes'->r.node->>'label',''),
    v.definition->'nodes'->r.node->>'kind',v.definition->'nodes'->r.node->'form',
    coalesce(v.definition->'nodes'->r.node->'task','{}'::jsonb),
    coalesce(v.definition->'nodes'->r.node->>'delivery',''),
    CASE WHEN v.definition->'nodes'->r.node->>'delivery'='inline' THEN coalesce(r.frame->'_root'->>'Data',r.id::text) ELSE '' END`
		rows, err := t.assignmentRows(q, false, projection)
		if err != nil || rows == nil {
			return err
		}
		var created []time.Time
		out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (workflows.Run, error) {
			var at time.Time
			s := workflows.Run{Status: "waiting", Assignee: p.SubjectID, History: []workflows.Entry{}}
			err := row.Scan(&at, &s.WaitRevision, &s.TaskID, &s.ID, &s.Process, &s.Version, &s.Node, &s.Cause, &s.Parent, &s.Object, &s.RecordID,
				&s.ProcessLabel, &s.NodeLabel, &s.NodeKind, &s.Form, &s.Task, &s.Delivery, &s.Root)
			created = append(created, at)
			if s.NodeKind == "approval" {
				s.Approval = true
				s.Form = approvalForm(s.Form)
			}
			return s, err
		})
		if err != nil {
			return err
		}
		if len(out) > q.Limit {
			out = out[:q.Limit]
			page.NextCursor = assignmentCursor(created[q.Limit-1], out[q.Limit-1].ID)
		}
		// Static tasks use only the narrow query. Resolve dynamic captions
		// after the page and its current record permissions have been applied.
		filtered := out[:0]
		for i := range out {
			out[i].Task.Fields = nil
			if !out[i].Task.Template && out[i].Form != nil {
				filtered = append(filtered, out[i])
				continue
			}
			run, err := t.loadRun(out[i].ID, false)
			if err != nil {
				return err
			}
			if run.Assignee != p.SubjectID || run.Node != out[i].Node {
				return records.ErrConflict
			}
			if run.TaskMove != nil {
				if err := run.checkTaskMoveVisible(t); err != nil {
					if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
						continue
					}
					return err
				}
				out[i].TaskMove, out[i].Form = run.TaskMove, run.Form
			}
			out[i].Task, err = run.renderTask(t)
			if err != nil {
				return err
			}
			filtered = append(filtered, out[i])
		}
		if err := t.projectAssignmentIDs(filtered); err != nil {
			return err
		}
		page.Items = filtered
		visibleRuns := make([]*workflows.Run, len(filtered))
		for i := range filtered {
			visibleRuns[i] = &filtered[i]
		}
		return t.workflowRecordLabels(visibleRuns...)
	})
	return
}

// A task can be addressed to somebody other than the executor. A template
// grants no access to a hidden field. Reproject the referenced record
// under the reader's permissions, including for self-assignment.
func (s *continuation) renderTask(t *recordTx) (task workflows.Task, err error) {
	err = s.withTaskVisibility(t, func(visible func(string) bool) error {
		task, err = s.Task.Render(s.frame, visible)
		return err
	})
	return
}

func (s *continuation) withTaskVisibility(t *recordTx, render func(func(string) bool) error) error {
	initiator := t.actor.SubjectID == s.actor.SubjectID && s.actor.KeyID == ""
	if initiator {
		if err := s.authorize(t); err != nil {
			if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
				return render(func(string) bool { return false })
			}
			return err
		}
	}
	return s.withTaskReads(t, initiator, render)
}

// A transferred attribute becomes ordinary Task data. Check each source
// read against the current projection even when the initiator receives it.
// Other frame values belong to the authorized initiator unless shared.
func (s *continuation) withTaskReads(t *recordTx, initiator bool, render func(func(string) bool) error) error {
	reads := map[string]records.Row{}
	var failure error
	visible := func(path string) bool {
		if path == "context.id" || path == "loop.index" {
			return true
		}
		step, key, _ := strings.Cut(path, ".")
		if step == "input" && s.Parent == "" && s.d.Parameters[key].Target == "" && s.frame[path].Kind != "uuid" {
			return true
		}
		n := s.d.Nodes[step]
		if n.Kind != "read" || n.Query != nil {
			return initiator
		}
		row, seen := reads[step]
		if !seen {
			id, _ := s.frame[step+".id"].Data.(string)
			var err error
			row, err = t.readWithImages(records.Ref{Object: n.Object, ID: id}, true, records.ImageOptions{})
			if err != nil && !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
				failure = err
			}
			if err != nil {
				row = records.Row{}
			}
			reads[step] = row
		}
		version, ok := records.QueryScalar("integer", s.frame[step+".version"].Data)
		if !ok || row.ID == "" || version != row.Version {
			return false
		}
		if key == "id" || key == "version" {
			return true
		}
		field, endpoint, _ := strings.Cut(key, ".")
		if state := row.RuleStates[field].Visible; state != nil && !*state {
			return false
		}
		// A read exposes a logical relation endpoint as field.id. Its row
		// projection carries fieldId and can omit or mask an unreadable target.
		if endpoint == "id" {
			if link, ok := row.RelationAccess[field]; ok && !link.CanOpen {
				return false
			}
			id, readable := row.Values[field+"Id"]
			return readable && id == s.frame[path].Data
		}
		_, readable := row.Values[key]
		return readable
	}
	err := render(visible)
	if failure != nil {
		return failure
	}
	return err
}

func approvalForm(extra workflows.Parameters) workflows.Parameters {
	form := workflows.Parameters{"approved": {Kind: "boolean", Required: true}, "comment": {Kind: "text"}}
	maps.Copy(form, extra)
	return form
}

// A submitted reference must be readable by the person selecting it and
// by the principal resuming the process. Batch repeated collection cells.
func (t *recordTx) checkWorkflowTargets(params workflows.Parameters, f workflows.Frame, prefix string) error {
	selected := map[string]map[string]bool{}
	var collect func(workflows.Parameter, any)
	collect = func(p workflows.Parameter, value any) {
		if value == nil {
			return
		}
		items, ok := value.([]any)
		if len(p.Columns) > 0 {
			for _, item := range items {
				row, _ := item.(map[string]any)
				for key, col := range p.Columns {
					collect(col, row[key])
				}
			}
		}
		if p.Target == "" {
			return
		}
		if !ok {
			items = []any{value}
		}
		if selected[p.Target] == nil {
			selected[p.Target] = map[string]bool{}
		}
		for _, v := range items {
			id, _ := v.(string)
			selected[p.Target][id] = true
		}
	}
	for key, p := range params {
		value := f[prefix+"."+key].Data
		collect(p, value)
	}
	for object, ids := range selected {
		if err := t.checkReadableTargets(object, sortedKeys(ids)); err != nil {
			return err
		}
	}
	return nil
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
			// One task move can ask several questions at the same node.
			// Each wait appends to this run's history under the run lock.
			if answer.WaitRevision != 0 {
				var revision int64
				if err := t.QueryRow(ctx, "SELECT count(*) FROM "+workflowHistory+" WHERE run_id=$1", id).Scan(&revision); err != nil {
					return err
				}
				if revision != answer.WaitRevision {
					return records.ErrConflict
				}
			}
			prefix := s.Node
			if s.TaskMove != nil {
				prefix = "_move"
			}
			if err := s.BindAnswer(s.frame, prefix, answer.Values); err != nil {
				return err
			}
			if err := s.checkAnswer(t, prefix); err != nil {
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
			if err := s.checkAnswer(t, prefix); err != nil {
				return err
			}
			t.workflowDepth, t.workflowCause, t.suppressWorkflows = s.depth+1, s.ID, s.d.SuppressTriggers
			if err := t.finishAssignment(s.TaskID, "completed"); err != nil {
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
			if s.TaskMove != nil {
				return s.advance(t, s.Node, s.iteration)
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
			return s.cancel(t)
		}
		return records.ErrInvalid
	})
}

func (s *continuation) cancel(t *recordTx) error {
	if s.Status == "completed" || s.Status == "cancelled" || s.Parent != "" {
		return records.ErrConflict
	}
	// Include effects of descendants that have already committed. Waiting
	// for an answer or reading data alone requires no compensation.
	var effected bool
	rows, err := t.Query(t.ctx, `WITH RECURSIVE tree(id) AS (
 SELECT id FROM `+workflowRuns+` WHERE id=$1 UNION ALL SELECT r.id FROM `+workflowRuns+` r JOIN tree ON r.parent=tree.id
 ) SELECT task_id::text FROM `+workflowRuns+` JOIN tree USING(id) WHERE task_id IS NOT NULL ORDER BY task_id FOR UPDATE`, s.ID)
	if err != nil {
		return err
	}
	tasks, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	t.workflowDepth, t.workflowCause, t.suppressWorkflows = s.depth+1, s.ID, s.d.SuppressTriggers
	for _, task := range tasks {
		if err := t.finishAssignment(task, "cancelled"); err != nil {
			return err
		}
	}
	if err := t.QueryRow(t.ctx, `WITH RECURSIVE tree(id) AS (
      SELECT id FROM `+workflowRuns+` WHERE id=$1 UNION ALL SELECT r.id FROM `+workflowRuns+` r JOIN tree ON r.parent=tree.id
    ), cancelled AS (
       UPDATE `+workflowRuns+` SET status='cancelled',assignee=NULL,task_id=NULL,wake_at=NULL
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
		receipt, err := t.beginProcess(child, child.InitialFrame(), launch{Cause: "compensation:" + s.ID, Depth: s.depth + 1})
		if err != nil {
			return err
		}
		compensation = receipt.ID
	}
	return s.remember(t, "cancelled", compensation, "")
}

// A delegated inbox reader can answer without receiving a task identifier
// when the task is outside the reader's current object, row or list grants.
func (t *recordTx) projectAssignmentIDs(runs []workflows.Run) error {
	byID := map[string]*workflows.Run{}
	for i := range runs {
		if id := runs[i].TaskID; id != "" {
			byID[id] = &runs[i]
			runs[i].TaskID = ""
		}
	}
	if len(byID) == 0 {
		return nil
	}
	if err := t.allow("Task", "read"); err != nil {
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
			return nil
		}
		return err
	}
	plan := t.baseSelection("Task")
	stmt := "SELECT o.id::text" + plan.tables + plan.from + " AND o.id=ANY(" + addArg(&plan.args, sortedKeys(byID)) + "::text[]::uuid[])"
	rows, err := t.Query(t.ctx, stmt, plan.args...)
	if err != nil {
		return err
	}
	var id string
	_, err = pgx.ForEachRow(rows, []any{&id}, func() error { byID[id].TaskID = id; return nil })
	return err
}
