package postgres

import (
	"context"
	"maps"
	"slices"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Only the object editor can extend legacy bindings. Run the same versioned
// writes as an interactive edit under the exclusive publication lock.
func (s *Service) upgradeRootSchedules(ctx context.Context, tx pgx.Tx, prior, next *metadata.Catalog, actor iam.Principal) error {
	var model *recordModel
	for object := range next.RecordObjects() {
		schedule := next.TaskSchedule(object)
		if !next.TasksEnabled(object) || schedule == (metadata.RecordSchedule{}) || prior.TasksEnabled(object) && prior.TaskSchedule(object) == schedule {
			continue
		}
		rows, err := tx.Query(ctx, `SELECT c.context_id::text, c.task_id::text FROM `+taskContexts+` c
 JOIN `+accountIdentities+` i ON i.id=c.context_id
 WHERE c.crm_root AND i.object_key=$1 ORDER BY c.context_id`, object)
		if err != nil {
			return err
		}
		pairs, err := pgx.CollectRows(rows, pgx.RowToStructByPos[struct{ Owner, Task string }])
		if err != nil {
			return err
		}
		for _, pair := range pairs {
			if model == nil {
				model = s.buildRecordModel(next)
			}
			t := newRecordTx(ctx, tx, model, actor, records.GraphRules{})
			if err := t.mergeRootSchedule(records.Ref{Object: object, ID: pair.Owner}, records.Ref{Object: "Task", ID: pair.Task}, schedule); err != nil {
				return err
			}
			if err := t.flushHistory(); err != nil {
				return err
			}
		}
	}
	return nil
}

func (t *recordTx) mergeRootSchedule(source, root records.Ref, s metadata.RecordSchedule) error {
	fields := t.rootFields(source.Object, s)
	delete(fields, "name")
	delete(fields, "priority")
	owner, err := t.rootProjection(source, slices.Collect(maps.Values(fields)))
	if err != nil {
		return err
	}
	keys := sortedKeys(fields)
	if s.Duration != "" && s.End == "" {
		keys = append(keys, "end")
	}
	if s.DateOnly {
		keys = append(keys, "allDay")
	}
	task, err := t.rootProjection(root, keys)
	if err != nil {
		return err
	}
	ownerPatch, taskPatch := map[string]any{}, map[string]any{}
	for key, field := range fields {
		a, err := t.rootValue(source.Object, field, key == "end", false, owner.Values[field])
		if err != nil {
			return err
		}
		b := task.Values[key]
		switch {
		case a == b:
		case b == nil:
			taskPatch[key] = a
		case a == nil:
			ownerPatch[field], err = t.rootValue(source.Object, field, key == "end", true, b)
			if err != nil {
				return err
			}
		default:
			return records.ErrConflict
		}
	}
	if s.Duration != "" {
		merged := maps.Clone(task.Values)
		maps.Copy(merged, taskPatch)
		end, err := computedRootEnd(merged)
		if err != nil {
			return err
		}
		if end != nil && merged["end"] != nil && merged["end"] != end {
			return records.ErrConflict
		}
		if s.End == "" && end == nil && merged["end"] != nil {
			return records.ErrConflict
		}
		if end != nil {
			if merged["end"] == nil {
				taskPatch["end"] = end
			}
			// A derived endpoint must remain empty on the owner so later duration edits work.
			delete(ownerPatch, s.End)
		}
	}
	if s.DateOnly && task.Values["allDay"] != true {
		if task.Values["start"] != nil || task.Values["end"] != nil {
			return records.ErrConflict
		}
		taskPatch["allDay"] = true
	}
	// Both patches are already merged. Mirroring the first would erase
	// values needed by the second.
	t.mirroringTask = true
	defer func() { t.mirroringTask = false }()
	repo := RecordRepository{transaction: t}
	if len(ownerPatch) > 0 {
		if _, err := repo.Update(t.ctx, t.actor, source.Object, source.ID, records.Change{Version: owner.Version, Values: ownerPatch}); err != nil {
			return err
		}
	}
	if len(taskPatch) > 0 {
		_, err = repo.Update(t.ctx, t.actor, root.Object, root.ID, records.Change{Version: task.Version, Values: taskPatch})
	}
	return err
}
