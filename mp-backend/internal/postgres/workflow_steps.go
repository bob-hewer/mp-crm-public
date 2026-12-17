package postgres

import (
	"errors"
	"maps"
	"time"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func (s *continuation) execute(t *recordTx) error {
	repo := &RecordRepository{transaction: t}
	n := s.d.Nodes[s.Node]
	next := n.Next
	switch n.Kind {
	case "read":
		if err := s.read(t, repo, n); err != nil {
			return err
		}
		rev, err := recordACLRevision(t.ctx, t.Tx)
		if err != nil {
			return err
		}
		s.revision = &rev
	case "command", "compound-command":
		var row records.Row
		for _, cmd := range n.Commands {
			var err error
			row, err = s.command(t, repo, cmd)
			if err != nil {
				return err
			}
			if n.Kind == "command" && cmd.Object == "Task" && (cmd.Op == "create" || cmd.Op == "update") {
				row, err = s.bookWorkflowTask(t, repo, row)
				if err != nil {
					return err
				}
				s.clearTaskMoveInput()
			}
		}
		if row.ID != "" {
			s.result(row)
		}
	case "condition":
		result, err := n.Matches(s.frame)
		if err != nil {
			return err
		}
		if !result {
			next = n.Else
		}
	case "parallel":
		// Commit every pending branch together. Later worker claims and waits
		// are independent, each with a private copy of the pre-fork frame.
		for _, branch := range n.Branches {
			body := s.d
			body.Start = branch.Start
			if _, err := s.startChild(t, body, maps.Clone(s.frame), n.Kind); err != nil {
				return err
			}
		}
		return nil
	case "call", "foreach":
		started, err := s.call(t, n)
		if started || err != nil {
			return err
		}
	case "wait":
		if s.Status != "waiting" {
			due := t.evaluationTime.Add(time.Duration(n.Seconds) * time.Second)
			s.Status, s.WakeAt = "waiting", &due
			if err := s.remember(t, "waiting", "", ""); err != nil {
				return err
			}
			if err := s.save(t); err != nil {
				return err
			}
			return t.queueStep(s.ID, s.Node, s.iteration, due)
		}
	case "form", "approval":
		assignee := t.actor.SubjectID
		if n.Delivery != "inline" {
			var err error
			assignee, err = s.stringValue(n.Assignee)
			if err != nil {
				return err
			}
		}
		if err := authorizePrincipal(t.ctx, t.Tx, access.Principal{SubjectID: assignee}, ""); err != nil {
			return err
		}
		s.Status, s.Assignee, s.WakeAt = "waiting", assignee, nil
		if err := s.remember(t, "waiting", "", ""); err != nil {
			return err
		}
		return s.save(t)
	case "end":
		if err := n.Result.BindResult(s.frame, s.d.ResultKind); err != nil {
			return err
		}
		return s.complete(t)
	default:
		return records.ErrInvalid
	}
	if next == "" {
		return s.complete(t)
	}
	if err := s.remember(t, "completed", "", ""); err != nil {
		return err
	}
	return s.advance(t, next, 0)
}

func (s *continuation) read(t *recordTx, repo *RecordRepository, n workflows.Node) error {
	defer t.useWorkflowFields()()
	if n.Query != nil {
		page, err := repo.Query(t.ctx, t.actor, n.Object, n.Query.Selection(n.Fields))
		if err != nil {
			return err
		}
		return n.PutPage(t.cat, s.frame, s.Node, page)
	}
	id, err := s.stringValue(n.ID)
	if err != nil {
		return err
	}
	row, err := repo.Get(t.ctx, t.actor, n.Object, id)
	if err != nil {
		return err
	}
	return n.PutRecord(t.cat, s.frame, s.Node, row)
}

func (s *continuation) stringValue(b workflows.Binding) (string, error) {
	value, err := b.Value(s.frame, "uuid")
	text, ok := value.(string)
	if err != nil || !ok || !records.ValidID(text) {
		return "", records.ErrInvalid
	}
	return text, nil
}

func (s *continuation) result(row records.Row) {
	s.frame.Put(s.Node+".id", "uuid", row.ID)
	s.frame.Put(s.Node+".version", "integer", row.Version)
}

// Check the source using the same scoped projection as the task workspace.
// The subsequent Update, its version check and all task constraints share the
// worker transaction. Missing permissions cannot be mistaken for a backlog.
func (s *continuation) checkTaskSource(t *recordTx, id string, src workflows.TaskSource) error {
	ref := records.Ref{Object: "Task", ID: id}
	if err := t.checkAccess(ref, "update", nil); err != nil {
		return err
	}
	if err := t.readableTarget(ref); err != nil {
		return err
	}
	checks := src.Checks()
	query := records.Query{ID: id, Fields: append([]string{}, sortedKeys(checks)...), Limit: 1}
	plan, err := t.querySelection("Task", &query)
	if err != nil {
		return err
	}
	if src.CRMObject != "" {
		if err := t.scopeCRMTasks(&plan, src.CRMObject); err != nil {
			return err
		}
	}
	page, err := t.pageFromSelection("Task", query, plan)
	if err != nil {
		return err
	}
	if len(page.Items) != 1 {
		return records.ErrConflict
	}
	for key, binding := range checks {
		actual, ok := page.Items[0].Values[key+"Id"]
		if !ok {
			return records.ErrForbidden
		}
		expected, err := binding.Value(s.frame, "uuid")
		if err != nil {
			return err
		}
		if actual != expected {
			return records.ErrConflict
		}
	}
	return nil
}

func (s *continuation) command(t *recordTx, r *RecordRepository, cmd workflows.Command) (records.Row, error) {
	defer t.useWorkflowFields()()
	values, err := cmd.Values.Values(s.frame, cmd.Kinds(t.cat))
	if err != nil {
		return records.Row{}, err
	}
	if cmd.Op == "create" {
		return r.Create(t.ctx, t.actor, cmd.Object, records.Change{Values: values})
	}
	id, err := s.stringValue(cmd.ID)
	if err != nil {
		return records.Row{}, err
	}
	value, err := cmd.Version.Value(s.frame, "integer")
	if err != nil {
		return records.Row{}, err
	}
	integer, ok := records.QueryScalar("integer", value)
	if !ok || integer == nil {
		return records.Row{}, records.ErrInvalid
	}
	version := integer.(int64)
	switch cmd.Op {
	case "update":
		if cmd.TaskSource != nil {
			if err := s.checkTaskSource(t, id, *cmd.TaskSource); err != nil {
				return records.Row{}, err
			}
		}
		if cmd.Object == "Task" && s.frame["_move.id"].Data == id {
			// A correction belongs to this single command and this iteration.
			// A rejected update rolls the continuation back with the record.
			s.applyTaskMoveInput(values)
		}
		return r.Update(t.ctx, t.actor, cmd.Object, id, records.Change{Version: version, Values: values})
	case "delete":
		return records.Row{}, r.Delete(t.ctx, t.actor, cmd.Object, id, version)
	case "restore":
		return r.Restore(t.ctx, t.actor, cmd.Object, id, version)
	case "link", "unlink":
		target, err := s.stringValue(cmd.TargetID)
		if err != nil {
			return records.Row{}, err
		}
		return r.ChangeLink(t.ctx, t.actor, cmd.Object, id, cmd.Field, records.Ref{Object: cmd.TargetObject, ID: target}, cmd.Op == "link", version)
	case "transition":
		return r.Transition(t.ctx, t.actor, records.Ref{Object: cmd.Object, ID: id}, pipelines.Command{ModelRevision: s.model, Version: version, To: cmd.To, Values: values}, false)
	}
	return records.Row{}, records.ErrInvalid
}

// A child run owns its own continuation. Completing it and resuming its
// parent share one transaction, including advancement of a foreach cursor.
func (s *continuation) call(t *recordTx, n workflows.Node) (bool, error) {
	frame := s.frame
	if n.Kind == "foreach" {
		var err error
		frame, err = n.Iteration(frame, s.iteration)
		if err != nil || frame == nil {
			return false, err
		}
		if n.Body != nil {
			// This is an entry point in the same pinned graph. A separate
			// continuation isolates writes to the frame, retries and waits.
			body := s.d
			body.Start = n.Body.Start
			return s.startChild(t, body, frame, n.Kind)
		}
	}
	child, err := t.process(n.Process, s.d.Children[n.Process])
	if err != nil {
		return false, err
	}
	f := child.InitialFrame()
	values := map[string]any{}
	if n.Mode == "context" {
		// Copy only the context keys declared by the child. Never expose
		// the parent's node results or undeclared inputs as a side effect.
		for key := range f {
			f[key] = frame[key]
		}
		// A purged row has no live scope. The administrator-only fence
		// follows its context even when a child has a different trigger.
		if frame["context.purged"].Data == true {
			f["context.purged"] = frame["context.purged"]
		}
		for key := range child.Parameters {
			values[key] = frame["input."+key].Data
		}
		if child.Scope == "selection" {
			var ids []string
			selection, _ := f["context.ids"].Data.([]any)
			for _, item := range selection {
				id, _ := item.(string)
				ids = append(ids, id)
			}
			if len(ids) == 0 || !validRecordIDs(ids) {
				return false, records.ErrInvalid
			}
			if err := t.checkReadableTargets(child.Object, ids); err != nil {
				return false, err
			}
		}
	} else {
		kinds := map[string]string{}
		for key, param := range child.Parameters {
			kinds[key] = param.Kind
		}
		values, err = n.With.Values(frame, kinds)
		if err != nil {
			return false, err
		}
	}
	if err := child.Parameters.Bind(f, "input", values); err != nil {
		return false, err
	}
	if err := t.checkWorkflowTargets(child.Parameters, f, "input"); err != nil {
		return false, err
	}
	return s.startChild(t, child, f, n.Kind)
}

func (s *continuation) startChild(t *recordTx, child process, f workflows.Frame, cause string) (bool, error) {
	if child.Inline {
		root, _ := s.frame["_root"].Data.(string)
		if root == "" {
			root = s.ID
		}
		f.Put("_root", "uuid", root)
	}
	receipt, err := t.beginProcess(child, f, launch{Parent: s.ID, Cause: cause, Depth: s.depth + 1, Revision: s.revision})
	if err != nil {
		return false, err
	}
	s.Status, s.WakeAt = "waiting", nil
	if err := s.remember(t, "waiting", receipt.ID, ""); err != nil {
		return false, err
	}
	return true, s.save(t)
}

func (s *continuation) resumeParent(t *recordTx) error {
	parent, err := t.loadRun(s.Parent, true)
	if err != nil {
		return err
	}
	if parent.Status == "cancelled" {
		return nil
	}
	if parent.Status != "waiting" || parent.actor.SubjectID != s.actor.SubjectID {
		return records.ErrConflict
	}
	n := parent.d.Nodes[parent.Node]
	if n.Kind != "call" && n.Kind != "foreach" && n.Kind != "parallel" {
		return errors.New("unexpected workflow continuation")
	}
	if err := parent.remember(t, "returned", s.ID, ""); err != nil {
		return err
	}
	if n.Kind == "parallel" {
		// The parent row is locked until the child's completion commits.
		// Count only successful returns. A failed branch can be retried
		// without replaying its siblings or enqueueing the join twice.
		parent.iteration++
		if parent.iteration < len(n.Branches) {
			return parent.save(t)
		}
		return parent.advance(t, n.Next, 0)
	}
	if n.Kind == "foreach" {
		return parent.advance(t, parent.Node, parent.iteration+1)
	}
	if result, ok := s.frame["result"]; ok {
		parent.frame[parent.Node+".result"] = result
		// A returned read value remains subject to the same ACL fence.
		if parent.revision == nil {
			parent.revision = s.revision
		}
	}
	return parent.advance(t, n.Next, 0)
}

func (s *continuation) complete(t *recordTx) error {
	s.Status, s.WakeAt, s.Assignee = "completed", nil, ""
	if err := s.remember(t, "completed", "", ""); err != nil {
		return err
	}
	if err := s.save(t); err != nil {
		return err
	}
	if s.Parent == "" {
		return nil
	}
	return s.resumeParent(t)
}
