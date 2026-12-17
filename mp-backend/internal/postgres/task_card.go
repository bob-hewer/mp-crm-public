package postgres

import (
	"maps"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// CreateCRMSubtask is available only inside the draft receipt transaction.
// Attaching an existing task through TaskContext never changes its parent.
func (r *RecordRepository) CreateCRMSubtask(source records.Ref, change records.Change) (records.Row, error) {
	t := r.transaction
	if t == nil || t.actor.KeyID != "" {
		return records.Row{}, records.ErrInvalid
	}
	schedule, enabled := t.rootSchedule(source.Object)
	if !enabled {
		return records.Row{}, records.ErrInvalid
	}
	if err := t.taskContextAccess(source, true); err != nil {
		return records.Row{}, err
	}
	root, err := t.rootPeer(source)
	if err != nil {
		return records.Row{}, err
	}
	if root.ID == "" {
		// The source can predate enabling tasks on this object.
		if err := t.ensureRoot(source, root, schedule); err != nil {
			return records.Row{}, err
		}
		root, err = t.rootPeer(source)
		if err != nil {
			return records.Row{}, err
		}
	}
	// Only read the parent's placement, even on a card with many children.
	parent, err := t.rootRow(root, []string{"list", "board", "stage"})
	if err != nil {
		return records.Row{}, err
	}
	values := map[string]any{}
	maps.Copy(values, change.Values)
	if requested := values["parentTaskId"]; requested != nil && requested != root.ID {
		return records.Row{}, taskInvalid("task_parent")
	}
	values["parentTaskId"] = root.ID
	if requested := values["listId"]; requested != nil && requested != parent.Values["listId"] {
		return records.Row{}, taskInvalid("task_parent")
	}
	if list, ok := parent.Values["listId"].(string); ok {
		values["listId"] = list
	}
	if err := t.inheritTaskPlacement(values, parent); err != nil {
		return records.Row{}, err
	}
	change.Values = values
	child, err := r.Create(t.ctx, t.actor, "Task", change)
	if err != nil {
		return records.Row{}, err
	}
	// The child inherits the owner's CRM link via parentTaskId. A second
	// physical link would outlive the child's membership in this tree.
	if err = t.checkTaskContextUpdate(records.Ref{Object: "Task", ID: child.ID}); err != nil {
		return records.Row{}, err
	}
	return child, nil
}

// The parent and list are mandatory. Board and column are defaults only,
// subject to the same field and target grants as a user selection.
func (t *recordTx) inheritTaskPlacement(values map[string]any, parent records.Row) error {
	board, ok := parent.Values["boardId"].(string)
	if !ok {
		return nil
	}
	chosen, explicit := values["boardId"]
	if explicit && chosen != board {
		return nil
	}
	canSet := func(field string) bool {
		if !records.WritableField(t.cat, t.actor, "Task", field, true) {
			return false
		}
		d := t.decisions["Task"]
		const mask = metadata.ScopeAll | metadata.ScopeOwn
		return t.checkFields("Task", d, "create", mask, []string{field}) == nil &&
			t.checkFields("Task", d, relationAction(d, field), mask, []string{field}) == nil
	}
	if !explicit && !canSet("board") {
		return nil
	}
	if _, chosen := values["stageId"]; !chosen {
		stage, ok := parent.Values["stageId"].(string)
		if !ok || !canSet("stage") {
			hasStages, err := t.boardHasStages(board)
			if err != nil || hasStages {
				return err
			}
		} else {
			values["stageId"] = stage
		}
	}
	values["boardId"] = board
	return nil
}
