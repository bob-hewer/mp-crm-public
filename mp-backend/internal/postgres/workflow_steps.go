package postgres

import (
	"errors"
	"maps"
	"strings"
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
		id, err := s.stringValue(n.ID)
		if err != nil {
			return err
		}
		row, err := repo.Get(t.ctx, t.actor, n.Object, id)
		if err != nil {
			return err
		}
		for _, key := range n.Fields {
			value, ok := row.Values[key]
			path := s.Node + "." + key
			// Project only references returned by the authorized Get above.
			// Never query link tables to fill hidden or filtered endpoints.
			switch workflows.ReadRelation(t.cat, n.Object, key) {
			case "one":
				value, ok = row.Values[key+"Id"]
				s.frame.Put(path+".id", "uuid", value)
			case "many":
				if !ok {
					return records.ErrForbidden
				}
				items, valid := value.([]any)
				if !valid {
					return records.ErrInvalid
				}
				ids := make([]any, 0, len(items))
				for _, item := range items {
					link, _ := item.(map[string]any)
					id, _ := link["id"].(string)
					if !records.ValidID(id) {
						return records.ErrInvalid
					}
					ids = append(ids, id)
				}
				s.frame.Put(path+".ids", "uuid[]", ids)
			}
			if !ok {
				return records.ErrForbidden
			}
			s.frame.Put(path, workflows.FieldKind(t.cat, n.Object, key), value)
		}
		rev, err := recordACLRevision(t.ctx, t.Tx)
		if err != nil {
			return err
		}
		s.revision = &rev
		s.result(row)
	case "command", "compound-command":
		var row records.Row
		for _, cmd := range n.Commands {
			var err error
			row, err = s.command(t, repo, cmd)
			if err != nil {
				return err
			}
		}
		if row.ID != "" {
			s.result(row)
		}
	case "condition":
		result, err := n.Test.Value(s.frame, "boolean")
		if err != nil || result == nil {
			return records.ErrInvalid
		}
		if result == false {
			next = n.Else
		}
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
		assignee, err := s.stringValue(n.Assignee)
		if err != nil {
			return err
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

func (s *continuation) command(t *recordTx, r *RecordRepository, cmd workflows.Command) (records.Row, error) {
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
		return r.Update(t.ctx, t.actor, cmd.Object, id, records.Change{Version: version, Values: values})
	case "delete":
		return records.Row{}, r.Delete(t.ctx, t.actor, cmd.Object, id, version)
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
		items, err := n.Items.Value(frame, "")
		if err != nil {
			return false, err
		}
		list, ok := items.([]any)
		if !ok || len(list) > n.Limit {
			return false, records.ErrInvalid
		}
		if s.iteration >= len(list) {
			return false, nil
		}
		frame = maps.Clone(frame)
		frame.Put("loop.item", strings.TrimSuffix(frame[n.Items.Ref].Kind, "[]"), list[s.iteration])
	}
	child, err := t.process(n.Process, s.d.Children[n.Process])
	if err != nil {
		return false, err
	}
	kinds := map[string]string{}
	for key, param := range child.Parameters {
		kinds[key] = param.Kind
	}
	values, err := n.With.Values(frame, kinds)
	if err != nil {
		return false, err
	}
	f := child.InitialFrame()
	if err := child.Parameters.Bind(f, "input", values); err != nil {
		return false, err
	}
	receipt, err := t.beginProcess(child, f, launch{Parent: s.ID, Cause: n.Kind, Depth: s.depth + 1, Revision: s.revision})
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
	if n.Kind != "call" && n.Kind != "foreach" {
		return errors.New("unexpected workflow continuation")
	}
	if err := parent.remember(t, "returned", s.ID, ""); err != nil {
		return err
	}
	if n.Kind == "foreach" {
		return parent.advance(t, parent.Node, parent.iteration+1)
	}
	return parent.advance(t, n.Next, 0)
}

func (s *continuation) complete(t *recordTx) error {
	s.Status, s.WakeAt = "completed", nil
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
