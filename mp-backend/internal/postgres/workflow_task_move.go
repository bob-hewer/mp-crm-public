package postgres

import (
	"errors"
	"strings"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

func (s *continuation) loadTaskMoveForm() {
	field, _ := s.frame["_move.field"].Data.(string)
	board, _ := s.frame["_move.board"].Data.(string)
	var param workflows.Parameter
	switch field {
	case "outcome":
		param = workflows.Parameter{Kind: "text", Component: "long_text", Required: true}
	case "taskTypeId":
		param = workflows.Parameter{Kind: "uuid", Target: "TaskType", Required: true}
	case "listId":
		param = workflows.Parameter{Kind: "uuid", Target: "TaskList", Required: true}
	case "stageId":
		param = workflows.Parameter{Kind: "uuid", Target: "TaskStage", Required: true}
	case "resourceId":
		param = workflows.Parameter{Kind: "uuid", Target: "PlanningResource", Required: true}
	default:
		return
	}
	s.TaskMove = &workflows.TaskMoveForm{Field: field, BoardID: board}
	s.Form = workflows.Parameters{field: param}
	if field == "resourceId" {
		for _, date := range []string{"start", "end"} {
			if s.frame["_move.missing."+date].Data == true {
				s.Form[date] = workflows.Parameter{Kind: "datetime", Required: true}
			}
		}
	}
}

func (s *continuation) applyTaskMoveInput(values map[string]any) {
	for _, field := range []string{"listId", "taskTypeId", "stageId", "outcome", "start", "end"} {
		if v, ok := s.frame["_move."+field]; ok {
			values[field] = v.Data
		}
	}
	// The human's stage choice determines its outcome. Replaying a conflicting
	// status from the original command would make this prompt repeat forever.
	if _, chosen := s.frame["_move.stageId"]; chosen {
		delete(values, "status")
	}
}

func (s *continuation) clearTaskMoveInput() {
	if _, ok := s.frame["_move.id"]; ok {
		for key := range s.frame {
			if strings.HasPrefix(key, "_move.") {
				delete(s.frame, key)
			}
		}
	}
}

// Only an ordinary single move may pause after rollback. A stale version,
// changed source, private list, WIP limit or failed compound command remains
// a rejection. The resumed step repeats the full original record operation.
func (s *continuation) requestTaskMoveInput(t *recordTx, rejected error) (bool, error) {
	var issue *records.FieldError
	if !errors.As(rejected, &issue) || issue.Object != "Task" {
		return false, nil
	}
	n := s.d.Nodes[s.Node]
	if n.Kind != "command" || len(n.Commands) != 1 {
		return false, nil
	}
	cmd := n.Commands[0]
	if !cmd.MovesTask() {
		return false, nil
	}
	field := map[string]string{"task_outcome": "outcome", "task_destination": "destination", "task_stage": "stageId", "task_booking_required": "resourceId"}[issue.Code]
	if field == "" {
		return false, nil
	}
	if err := s.prepareTaskMove(t, cmd, field); err != nil {
		if workflowRejection(err) {
			return false, nil
		}
		return false, err
	}
	if err := s.remember(t, "waiting", "", ""); err != nil {
		return false, err
	}
	return true, s.save(t)
}

func (s *continuation) prepareTaskMove(t *recordTx, cmd workflows.Command, field string) error {
	if err := s.authorize(t); err != nil {
		return err
	}
	id, err := s.stringValue(cmd.ID)
	if err != nil {
		return err
	}
	repo := &RecordRepository{transaction: t}
	row, err := repo.Get(t.ctx, t.actor, "Task", id)
	if err != nil {
		return err
	}
	raw, err := cmd.Version.Value(s.frame, "integer")
	if err != nil {
		return err
	}
	if expected, ok := records.QueryScalar("integer", raw); !ok || row.Version != expected {
		return records.ErrConflict
	}
	if cmd.TaskSource != nil {
		if err := s.checkTaskSource(t, id, *cmd.TaskSource); err != nil {
			return err
		}
	}
	assignee, visible := row.Values["assigneeId"]
	if s.d.Nodes[s.Node].Delivery == "inline" {
		assignee = s.actor.SubjectID
	} else if cmd.MoveResponsible != nil {
		user, err := s.stringValue(*cmd.MoveResponsible)
		if err != nil {
			return err
		}
		if err := t.readableTarget(records.Ref{Object: "User", ID: user}); err != nil {
			return err
		}
		assignee = user
	} else if visible && assignee == nil {
		assignee = row.Values["createdById"]
	}
	user, ok := assignee.(string)
	if !ok || !records.ValidID(user) {
		return records.ErrForbidden
	}
	if err := authorizePrincipal(t.ctx, t.Tx, access.Principal{SubjectID: user}, ""); err != nil {
		return err
	}
	if field == "destination" || field == "stageId" || field == "resourceId" {
		values, err := cmd.Values.Values(s.frame, cmd.Kinds(t.cat))
		if err != nil {
			return err
		}
		s.applyTaskMoveInput(values)
		board, err := taskMoveValue(row, values, "boardId")
		if err != nil {
			return err
		}
		if board != "" {
			if err := t.readableTarget(records.Ref{Object: "TaskBoard", ID: board}); err != nil {
				return err
			}
		}
		if field == "stageId" {
			if board == "" {
				return records.ErrConflict
			}
			available, err := t.boardHasStages(board)
			if err != nil {
				return err
			}
			if !available {
				return records.ErrConflict
			}
		} else if field == "destination" {
			// A destination may conflict with both a pinned list and a task
			// type. Resolve one at a time against the last accepted answers.
			field, err = t.incompatibleTaskField(row, values, board)
			if err != nil {
				return err
			}
		}
		s.frame.Put("_move.board", "text", board)
	} else {
		delete(s.frame, "_move.board")
	}
	keys := []string{field}
	if field == "resourceId" {
		keys = []string{"start", "end", "duration"}
	}
	for i, k := range keys {
		key, ok := t.cat.RecordInputField("Task", k)
		if !ok || !records.WritableField(t.cat, t.actor, "Task", key, false) {
			return records.ErrForbidden
		}
		keys[i] = key
	}
	if err := t.checkAccess(records.Ref{Object: "Task", ID: id}, "update", keys); err != nil {
		return err
	}
	if field == "resourceId" {
		values, err := cmd.Values.Values(s.frame, cmd.Kinds(t.cat))
		if err != nil {
			return err
		}
		for _, date := range []string{"start", "end"} {
			value, set := values[date]
			if !set {
				value = row.Values[date]
			}
			s.frame.Put("_move.missing."+date, "boolean", value == nil)
		}
	}
	s.frame.Put("_move.field", "text", field)
	s.frame.Put("_move.id", "uuid", id)
	s.Status, s.Assignee, s.WakeAt = "waiting", user, nil
	return nil
}

func taskMoveValue(row records.Row, values map[string]any, key string) (string, error) {
	value, present := values[key]
	if !present {
		var visible bool
		value, visible = row.Values[key]
		if !visible {
			return "", records.ErrForbidden
		}
	}
	id, _ := value.(string)
	return id, nil
}

func (t *recordTx) incompatibleTaskField(row records.Row, values map[string]any, board string) (string, error) {
	for _, candidate := range []struct{ field, object string }{{"listId", "TaskList"}, {"taskTypeId", "TaskType"}} {
		id, err := taskMoveValue(row, values, candidate.field)
		if err != nil {
			return "", err
		}
		ok, err := t.taskMoveCompatible(candidate.object, id, board)
		if err != nil {
			return "", err
		}
		if !ok {
			return candidate.field, nil
		}
	}
	return "", records.ErrConflict
}

func (t *recordTx) taskMoveCompatible(object, id, board string) (bool, error) {
	if board == "" && object != "TaskStage" {
		return true, nil
	}
	if object == "TaskList" && t.hasBoardOwners() {
		row, err := t.rootRow(records.Ref{Object: "TaskBoard", ID: board}, []string{"list"})
		if err != nil {
			return false, err
		}
		owner, visible := row.Values["listId"]
		if !visible {
			return false, records.ErrForbidden
		}
		if owner != nil {
			return owner == id, nil
		}
	}
	if id == "" {
		return true, nil
	}
	row, err := (&RecordRepository{transaction: t}).Get(t.ctx, t.actor, object, id)
	if err != nil {
		return false, err
	}
	pinned, visible := row.Values["boardId"]
	if !visible {
		return false, records.ErrForbidden
	}
	return pinned == board || pinned == nil && object != "TaskStage", nil
}

func (s *continuation) checkTaskMoveVisible(t *recordTx) error {
	id, _ := s.frame["_move.id"].Data.(string)
	if err := t.readableTarget(records.Ref{Object: "Task", ID: id}); err != nil {
		return err
	}
	if board := s.TaskMove.BoardID; board != "" {
		return t.readableTarget(records.Ref{Object: "TaskBoard", ID: board})
	}
	return nil
}

func (s *continuation) checkAnswer(t *recordTx, prefix string) error {
	if err := t.checkWorkflowTargets(s.Form, s.frame, prefix); err != nil {
		return err
	}
	if s.TaskMove == nil {
		return nil
	}
	field := s.TaskMove.Field
	value, _ := s.frame[prefix+"."+field].Data.(string)
	if strings.TrimSpace(value) == "" {
		return &workflows.Issue{Node: s.Node, Input: field}
	}
	if field == "taskTypeId" || field == "listId" || field == "stageId" {
		match, err := t.taskMoveCompatible(s.Form[field].Target, value, s.TaskMove.BoardID)
		if err != nil {
			return err
		}
		if !match {
			return &workflows.Issue{Node: s.Node, Input: field}
		}
	}
	if field == "resourceId" {
		resource, err := (&RecordRepository{transaction: t}).Get(t.ctx, t.actor, "PlanningResource", value)
		if err != nil {
			return err
		}
		allowed, err := t.workflowBoardPerson(s.TaskMove.BoardID, value)
		if err != nil {
			return err
		}
		if !allowed || resource.Values["kind"] != "person" {
			return &workflows.Issue{Node: s.Node, Input: field}
		}
		s.frame.Put("_move.resourceVersion", "integer", resource.Version)
	}
	return nil
}
