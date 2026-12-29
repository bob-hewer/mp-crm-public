package postgres

import (
	"errors"
	"maps"
	"slices"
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
	join := ""
	if ref.Object == "Task" {
		from, to = to, from
		// Earlier versions could leave an active root with a trashed source.
		// Editing that task must never write through to the tombstone.
		join = " JOIN " + lifecycle + " l ON l.id=c.context_id AND l.deleted_at IS NULL"
	}
	err := t.QueryRow(t.ctx, "SELECT i.object_key,i.id::text FROM "+taskContexts+" c JOIN "+accountIdentities+" i ON i.id=c."+to+join+" WHERE c.crm_root AND c."+from+"=$1", ref.ID).Scan(&other.Object, &other.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return records.Ref{}, nil
	}
	return other, err
}

func (t *recordTx) rootSchedule(object string) (metadata.RecordSchedule, bool) {
	if !t.cat.TasksEnabled(object) {
		return metadata.RecordSchedule{}, false
	}
	return t.cat.TaskSchedule(object), true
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
			if node.create || !change.affects("name", "priority", "start", "end", "duration", "allDay", "deadline", "status") {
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
		if g.nodes[root.ID] != nil {
			return records.ErrConflict
		}
		if err = t.ensureRoot(node.ref, root, s); err != nil {
			return err
		}
	}
	return nil
}

// Only configured fields are shared. Unbound dates, priority and state
// remain task values even when the owner is subsequently edited.
func (t *recordTx) rootFields(object string, s metadata.RecordSchedule) map[string]string {
	fields := map[string]string{
		"name": t.cat.TitleField(object), "start": s.Start, "end": s.End,
		"allDay": s.AllDay, "duration": s.Duration, "deadline": s.Deadline,
	}
	if string(t.defs.Objects[object].Settings["priorityEnabled"]) == "true" {
		fields["priority"] = t.cat.PriorityField(object)
	}
	maps.DeleteFunc(fields, func(_, field string) bool { return field == "" })
	return fields
}

// Use the normal row, field and attribute projection without fetching every
// task in a large hierarchy.
func (t *recordTx) rootRow(ref records.Ref, fields []string) (records.Row, error) {
	if err := t.allow(ref.Object, "read"); err != nil {
		return records.Row{}, err
	}
	plan := t.baseSelection(ref.Object)
	plan.from += " AND o.id=" + addArg(&plan.args, ref.ID)
	plan.fields = make(map[string]bool, len(fields))
	plan.skipHints = true
	for _, field := range fields {
		plan.fields[field] = true
	}
	rows, err := t.loadSelection(ref.Object, &plan, false)
	if err != nil {
		return records.Row{}, err
	}
	if len(rows) == 0 {
		return records.Row{}, records.ErrNotFound
	}
	return rows[0], nil
}

// Withheld values must never clear the other end of a shared field.
func (t *recordTx) rootProjection(ref records.Ref, fields []string) (records.Row, error) {
	row, err := t.rootRow(ref, fields)
	if err != nil {
		return records.Row{}, err
	}
	for _, field := range fields {
		if _, visible := row.Values[field]; !visible {
			return records.Row{}, records.ErrForbidden
		}
	}
	return row, nil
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

func computedRootEnd(values map[string]any) (any, error) {
	if values["duration"] == nil {
		return nil, nil
	}
	start, _ := values["start"].(string)
	at, err := time.Parse(time.RFC3339Nano, start)
	seconds, valid := values["duration"].(int64)
	if err != nil || !valid || seconds < 0 || seconds > 315360000 {
		return nil, taskInvalid("task_schedule")
	}
	return at.Add(time.Duration(seconds) * time.Second).UTC().Format(time.RFC3339Nano), nil
}

func (t *recordTx) ensureRoot(source, root records.Ref, s metadata.RecordSchedule) error {
	create := root.ID == ""
	fields := t.rootFields(source.Object, s)
	model := t.pipelines[source.Object]
	stage := model != nil
	if !create {
		change := t.history[source.ID]
		// Treat the interval as a unit: an empty end can depend on both
		// start and duration. Independent edits must not rewrite this unit.
		interval := change.affects(s.Start, s.End, s.Duration)
		maps.DeleteFunc(fields, func(key, field string) bool {
			if key == "start" || key == "end" || key == "duration" {
				return !interval
			}
			return !change.affects(field)
		})
		stage = model != nil && change.affects(model.Field, model.Selector)
		if !stage && len(fields) == 0 {
			return nil
		}
	}
	row, err := t.rootProjection(source, slices.Collect(maps.Values(fields)))
	if err != nil {
		return err
	}
	values := map[string]any{}
	for key, field := range fields {
		values[key], err = t.rootValue(source.Object, field, key == "end", false, row.Values[field])
		if err != nil {
			return err
		}
	}
	if (create || fields["name"] != "") && (values["name"] == nil || values["name"] == "") {
		values["name"] = source.Object
	}
	if s.DateOnly && fields["start"] != "" {
		values["allDay"] = true
	}
	// Match calendar projection when the end is unbound or the cell is
	// empty. An explicit end must still pass the task's duration check.
	if values["end"] == nil && fields["duration"] != "" {
		values["end"], err = computedRootEnd(values)
		if err != nil {
			return err
		}
	}
	if stage {
		state, _, err := t.currentStage(source)
		if err != nil {
			return err
		}
		switch state.Kind {
		case "success":
			values["status"] = "completed"
		case "failure":
			values["status"] = "cancelled"
		default:
			if !create {
				values["status"] = "open"
			}
		}
	}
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
		task, err := t.rootProjection(root, sortedKeys(values))
		if err != nil {
			return err
		}
		version = task.Version
		if values["status"] == "open" && task.Values["status"] == "in_progress" {
			delete(values, "status")
		}
		maps.DeleteFunc(values, func(field string, value any) bool { return task.Values[field] == value })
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
	if status, ok := values["status"]; ok {
		t.trackChange(root).closedByPipeline = status == "completed" || status == "cancelled"
	}
	if create {
		if err = t.checkAccess(root, "relate", nil); err != nil {
			return err
		}
		// With concurrent first children, let SERIALIZABLE retry against the
		// winning root. Never commit the losing task without ownership.
		tag, err := t.Exec(t.ctx, "INSERT INTO "+taskContexts+" (task_id,context_id,crm_root) VALUES ($1,$2,true) ON CONFLICT (context_id) WHERE crm_root DO NOTHING", root.ID, source.ID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return records.ErrConflict
		}
	}
	return err
}

func (t *recordTx) mirrorFromTask(source records.Ref, node *plannedRecord, s metadata.RecordSchedule) error {
	fields := t.rootFields(source.Object, s)
	// A duration edit can remove the owner's computed end even when the
	// task end itself was not in the patch.
	interval := t.history[node.ref.ID].affects("start", "end", "duration")
	maps.DeleteFunc(fields, func(key, _ string) bool {
		if interval && (key == "start" || key == "end" || key == "duration") {
			return false
		}
		_, changed := node.data.Columns[key]
		return !changed
	})
	_, status := node.data.Columns["status"]
	stage := status && t.pipelines[source.Object] != nil
	keys := sortedKeys(fields)
	computed := interval && s.Duration != ""
	if computed && s.End == "" {
		keys = append(keys, "end")
	}
	if stage {
		keys = append(keys, "status")
	}
	_, changedAllDay := node.data.Columns["allDay"]
	if s.DateOnly && changedAllDay {
		keys = append(keys, "allDay")
	}
	if len(keys) == 0 {
		return nil
	}
	task, err := t.rootProjection(node.ref, keys)
	if err != nil {
		return err
	}
	if s.DateOnly && changedAllDay && task.Values["allDay"] != true {
		return taskInvalid("task_schedule")
	}
	owner, err := t.rootProjection(source, slices.Collect(maps.Values(fields)))
	if err != nil {
		return err
	}
	if computed && (s.End == "" || owner.Values[s.End] == nil) {
		end, err := computedRootEnd(task.Values)
		if err != nil {
			return err
		}
		if end == task.Values["end"] {
			// Keep a computed end implicit when the new interval still derives it.
			delete(fields, "end")
		} else if s.End == "" {
			return taskInvalid("task_schedule")
		}
	}
	patch := map[string]any{}
	for key, field := range fields {
		value, err := t.rootValue(source.Object, field, key == "end", true, task.Values[key])
		if err != nil {
			return err
		}
		if owner.Values[field] != value {
			patch[field] = value
		}
	}
	repo := RecordRepository{transaction: t}
	if stage {
		state, mask, err := t.currentStage(source)
		if err != nil {
			return err
		}
		kind := map[any]string{"completed": "success", "cancelled": "failure"}[task.Values["status"]]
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
				if kind != "" {
					return records.ErrForbidden
				}
				if err := t.checkAccess(source, "update", []string{state.Field}); err != nil {
					return err
				}
				// Missing and role-restricted reopen transitions must look alike.
				return fieldIssue(endpoint{node.ref, "status"}, "task_pipeline_reopen")
			}
			_, err = repo.Transition(t.ctx, t.actor, source, pipelines.Command{To: to, Values: patch, Version: state.Version, ModelRevision: state.ModelRevision}, false)
			return err
		}
	}
	if len(patch) == 0 {
		return nil
	}
	_, err = repo.Update(t.ctx, t.actor, source.Object, source.ID, records.Change{Version: owner.Version, Values: patch})
	return err
}
