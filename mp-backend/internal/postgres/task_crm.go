package postgres

import (
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
)

// An explicit identity edge is authoritative. Never pick an arbitrary task
// associated with the same record or infer ownership from a display flag.
func (t *recordTx) rootPeer(ref records.Ref) (records.Ref, error) {
	var other records.Ref
	from, to := "context_id", "task_id"
	if ref.Object == "Task" {
		from, to = to, from
	}
	err := t.QueryRow(t.ctx, "SELECT i.object_key,i.id::text FROM "+taskContexts+" c JOIN "+accountIdentities+" i ON i.id=c."+to+" WHERE c.crm_root AND c."+from+"=$1", ref.ID).Scan(&other.Object, &other.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return records.Ref{}, nil
	}
	return other, err
}

func (t *recordTx) rootSchedule(object string) (metadata.RecordSchedule, bool) {
	if t.pipelines[object] == nil || !t.cat.TasksEnabled(object) {
		return metadata.RecordSchedule{}, false
	}
	s := t.cat.TaskSchedule(object)
	return s, s.Start != "" && s.Deadline != ""
}

// Run after the final graph (including stage effects) but before returning
// the result. Previews and live writes use the same transaction and rights.
func (g *recordGraph) syncCRMTasks() error {
	t := g.t
	if t.mirroringTask {
		return nil
	}
	t.mirroringTask = true
	defer func() { t.mirroringTask = false }()
	for _, id := range sortedKeys(g.nodes) {
		node := g.nodes[id]
		change := t.history[id]
		if !g.changed[node.ref] || change == nil {
			continue
		}
		if node.ref.Object == "Task" {
			if node.create || !change.affects("start", "end", "duration", "allDay", "deadline", "status") {
				continue
			}
			source, err := t.rootPeer(node.ref)
			if err != nil {
				return err
			}
			if s, ok := t.rootSchedule(source.Object); ok {
				if g.nodes[source.ID] != nil {
					return records.ErrConflict
				}
				if err = t.mirrorFromTask(source, node, s); err != nil {
					return err
				}
			}
			continue
		}
		s, ok := t.rootSchedule(node.ref.Object)
		if !ok {
			continue
		}
		root, err := t.rootPeer(node.ref)
		if err != nil {
			return err
		}
		// Editing unrelated fields on a CRM record doesn't require access
		// to its task. A write to a mirrored field still checks both ends.
		model := t.pipelines[node.ref.Object]
		if root.ID != "" && !change.affects(t.cat.TitleField(node.ref.Object), model.Field, model.Selector,
			s.Start, s.End, s.AllDay, s.Duration, s.Deadline) {
			continue
		}
		if g.nodes[root.ID] != nil {
			return records.ErrConflict
		}
		if err = t.ensureRoot(node.ref, root, s); err != nil {
			return err
		}
	}
	return nil
}

func rootFields(s metadata.RecordSchedule) map[string]string {
	return map[string]string{"start": s.Start, "end": s.End, "allDay": s.AllDay, "duration": s.Duration, "deadline": s.Deadline}
}

// A calendar date denotes a UTC day, and the task interval has an exclusive
// end. Refuse a reverse conversion that would drop a time of day.
func (t *recordTx) rootValue(object, field string, end, fromTask bool, value any) (any, error) {
	f, _, _ := t.cat.RecordField(object, field)
	if value == nil || f.Type != "date" {
		return value, nil
	}
	raw, _ := value.(string)
	if fromTask {
		d, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil || !d.UTC().Truncate(24*time.Hour).Equal(d) {
			return nil, taskInvalid("task_schedule")
		}
		if end {
			d = d.AddDate(0, 0, -1)
		}
		return d.UTC().Format(time.DateOnly), nil
	}
	d, err := time.Parse(time.DateOnly, raw)
	if err != nil {
		return nil, taskInvalid("task_schedule")
	}
	if end {
		d = d.AddDate(0, 0, 1)
	}
	return d.Format(time.RFC3339), nil
}

func (t *recordTx) ensureRoot(source, root records.Ref, s metadata.RecordSchedule) error {
	state, mask, err := t.currentStage(source)
	if err != nil {
		return err
	}
	row, err := t.read(source)
	if err != nil {
		return err
	}
	title := t.cat.TitleField(source.Object)
	fields := rootFields(s)
	fields["name"] = title
	values := map[string]any{}
	d := t.decisions[source.Object]
	for key, field := range fields {
		if field == "" {
			continue
		}
		value, visible := row.Values[field]
		if !visible || !records.ReadableField(t.cat, t.actor, source.Object, field) || !d.Permits("read", mask, field) || !d.PermitsValue("read", mask, field, field) {
			return records.ErrForbidden
		}
		values[key], err = t.rootValue(source.Object, field, key == "end", false, value)
		if err != nil {
			return err
		}
	}
	if values["name"] == nil || values["name"] == "" {
		values["name"] = source.Object
	}
	if s.DateOnly {
		values["allDay"] = true
	}
	// Match calendar projection when the end is unbound or the cell is
	// empty. An explicit end must still pass the task's duration check.
	if values["end"] == nil && s.Duration != "" {
		values["end"] = nil
		if values["duration"] != nil {
			start, _ := values["start"].(string)
			at, parseErr := time.Parse(time.RFC3339Nano, start)
			seconds, valid := values["duration"].(int64)
			if parseErr != nil || !valid || seconds < 0 || seconds > 315360000 {
				return taskInvalid("task_schedule")
			}
			values["end"] = at.Add(time.Duration(seconds) * time.Second).UTC().Format(time.RFC3339Nano)
		}
	}
	status := map[string]string{"success": "completed", "failure": "cancelled"}[state.Kind]
	create := root.ID == ""
	var version int64
	if create {
		if err = t.taskContextAccess(source, true); err != nil {
			return err
		}
		if err = t.allow("Task", "relate"); err != nil {
			return err
		}
		root = records.Ref{Object: "Task", ID: records.NewID()}
	} else {
		task, err := t.read(root)
		if err != nil {
			return err
		}
		version = task.Version
		if _, visible := task.Values["status"]; !visible {
			return records.ErrForbidden
		}
		if status == "" && (task.Values["status"] == "completed" || task.Values["status"] == "cancelled") {
			status = "open"
		}
		if status == task.Values["status"] {
			status = ""
		}
		for k, v := range values {
			old, visible := task.Values[k]
			if !visible {
				return records.ErrForbidden
			}
			if old == v {
				delete(values, k)
			}
		}
	}
	if status != "" {
		values["status"] = status
	}
	if len(values) == 0 {
		return nil
	}
	input, err := records.CommandGraph(t.cat, records.Node{Object: "Task", ID: root.ID, Version: version, Values: values}, nil)
	if err != nil {
		return err
	}
	plan := t.newGraph(root)
	plan.createCRMRoot = create
	if _, err = plan.persistGraph(input); err != nil {
		return err
	}
	if create {
		if err = t.checkAccess(root, "relate", nil); err != nil {
			return err
		}
		_, err = t.Exec(t.ctx, "INSERT INTO "+taskContexts+" (task_id,context_id,crm_root) VALUES ($1,$2,true)", root.ID, source.ID)
	}
	return err
}

func (t *recordTx) mirrorFromTask(source records.Ref, node *plannedRecord, s metadata.RecordSchedule) error {
	state, mask, err := t.currentStage(source)
	if err != nil {
		return err
	}
	task, err := t.read(node.ref)
	if err != nil {
		return err
	}
	if s.DateOnly && task.Values["allDay"] == false {
		return taskInvalid("task_schedule")
	}
	patch := map[string]any{}
	for key, field := range rootFields(s) {
		if _, changed := node.data.Columns[key]; !changed || field == "" {
			continue
		}
		// A missing projected attribute is not a request to clear its peer.
		value, visible := task.Values[key]
		if !visible {
			return records.ErrForbidden
		}
		patch[field], err = t.rootValue(source.Object, field, key == "end", true, value)
		if err != nil {
			return err
		}
	}
	repo := RecordRepository{transaction: t}
	if _, changed := node.data.Columns["status"]; changed {
		status, visible := task.Values["status"]
		if !visible {
			return records.ErrForbidden
		}
		kind := map[any]string{"completed": "success", "cancelled": "failure"}[status]
		final := state.Kind == "success" || state.Kind == "failure"
		if kind != "" && kind != state.Kind || kind == "" && final {
			model := t.pipelines[source.Object].Select(state.Pipeline)
			var to string
			for _, edge := range model.Transitions {
				if edge.From == state.Stage && t.canTransition(source.Object, edge, mask) && (kind == "" && edge.Kind == "reopen" || kind != "" && model.Stages[edge.To].Kind == kind) {
					if to != "" {
						return records.ErrConflict
					}
					to = edge.To
				}
			}
			if to == "" {
				return records.ErrForbidden
			}
			_, err = repo.Transition(t.ctx, t.actor, source, pipelines.Command{To: to, Values: patch, Version: state.Version, ModelRevision: state.ModelRevision}, false)
			return err
		}
	}
	if len(patch) == 0 {
		return nil
	}
	_, err = repo.Update(t.ctx, t.actor, source.Object, source.ID, records.Change{Version: state.Version, Values: patch})
	return err
}
