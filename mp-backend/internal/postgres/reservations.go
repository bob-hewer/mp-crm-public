package postgres

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

type savedAllocation struct {
	id      string
	version int64
}

type reservationPlan struct {
	id, task, performer string
	prior               map[string]savedAllocation
	resources           map[string]*resourceState
}

// The booking version fences the complete allocation set. Children are
// command-owned, so an allocation change always writes its parent as well.
func (t *recordTx) planReservation(id string, version int64, allocations []planning.Allocation) (*reservationPlan, error) {
	plan := &reservationPlan{id: id, prior: map[string]savedAllocation{}}
	resources := map[string]bool{}
	for _, a := range allocations {
		resources[a.ResourceID] = true
	}
	if id != "" {
		if err := t.planningRead("Booking", []string{id}, "taskId", "performerId"); err != nil {
			return nil, err
		}
		if err := t.checkVersion(records.Ref{Object: "Booking", ID: id}, version); err != nil {
			return nil, err
		}
		if err := t.QueryRow(t.ctx, "SELECT coalesce("+attr("taskId")+"::text,''),coalesce("+attr("performerId")+"::text,'') FROM "+objectTable("Booking")+" WHERE id=$1", id).Scan(&plan.task, &plan.performer); err != nil {
			return nil, err
		}
		rows, err := t.Query(t.ctx, "SELECT o.id::text,l.version,o."+attr("resourceId")+"::text FROM "+objectTable("Occupancy")+" o JOIN "+lifecycle+" l ON l.id=o.id WHERE l.deleted_at IS NULL AND o."+attr("bookingId")+"=$1 ORDER BY o.id", id)
		if err != nil {
			return nil, err
		}
		var ids []string
		var slot savedAllocation
		var resource string
		_, err = pgx.ForEachRow(rows, []any{&slot.id, &slot.version, &resource}, func() error {
			if _, ok := plan.prior[resource]; ok {
				return records.ErrConflict
			}
			ids = append(ids, slot.id)
			plan.prior[resource] = slot
			resources[resource] = true
			return nil
		})
		if err != nil {
			return nil, err
		}
		if len(ids) == 0 || len(ids) > planning.MaxAllocations {
			return nil, records.ErrConflict
		}
		if err = t.planningRead("Occupancy", ids, "resourceId", "bookingId", "quantity", "start", "end"); err != nil {
			return nil, err
		}
	} else {
		plan.id = records.NewID()
	}
	ids := sortedKeys(resources)
	if err := t.planningRead("PlanningResource", ids, "capacity", "wipLimit", "timeZone"); err != nil {
		return nil, err
	}
	states, err := t.resourceStates(ids, true)
	if err != nil {
		return nil, err
	}
	if len(states) != len(ids) {
		return nil, records.ErrNotFound
	}
	for _, a := range allocations {
		if states[a.ResourceID].version != a.ResourceVersion {
			return nil, records.ErrVersionConflict
		}
	}
	plan.resources = states
	t.reservationWrites = map[string]bool{plan.id: true}
	for _, v := range plan.prior {
		t.reservationWrites[v.id] = true
	}
	return plan, nil
}

func (t *recordTx) scheduleReservation(plan *reservationPlan, cmd planning.Reservation, release bool) error {
	if cmd.ID != "" && cmd.TaskID != plan.task {
		return records.ErrConflict
	}
	if cmd.TaskID == "" {
		if cmd.TaskVersion != 0 {
			return records.ErrInvalid
		}
		return nil
	}
	if cmd.TaskVersion < 1 {
		return records.ErrInvalid
	}
	if err := t.planningRead("Task", []string{cmd.TaskID}, "start", "end", "status"); err != nil {
		return err
	}
	var status string
	if err := t.QueryRow(t.ctx, "SELECT "+attr("status")+" FROM "+objectTable("Task")+" WHERE id=$1", cmd.TaskID).Scan(&status); err != nil {
		return err
	}
	if status == "completed" || status == "cancelled" {
		if !release {
			return records.ErrConflict
		}
		// Retain the historical schedule when releasing a closed task.
		return t.checkVersion(records.Ref{Object: "Task", ID: cmd.TaskID}, cmd.TaskVersion)
	}
	values := map[string]any{"start": nil, "end": nil, "duration": nil}
	if !release {
		values["start"] = cmd.Start.UTC().Format(time.RFC3339Nano)
		values["end"] = cmd.End.UTC().Format(time.RFC3339Nano)
		values["duration"] = int64(cmd.End.Sub(cmd.Start) / time.Second)
		if cmd.TaskStatus != "" {
			values["status"] = cmd.TaskStatus
		}
		if cmd.PerformerID != "" {
			if err := t.planningRead("PlanningResource", []string{cmd.PerformerID}, "contactId"); err != nil {
				return err
			}
			contact := plan.resources[cmd.PerformerID].contact
			if contact == "" {
				return records.ErrInvalid
			}
			if err := t.readableTarget(records.Ref{Object: "User", ID: contact}); err != nil {
				return err
			}
			values["assigneeId"] = contact
		} else if plan.performer != "" {
			values["assigneeId"] = nil
		}
	}
	pinned := RecordRepository{transaction: t}
	_, err := pinned.Update(t.ctx, t.actor, "Task", cmd.TaskID, records.Change{Version: cmd.TaskVersion, Values: values})
	return err
}

func (t *recordTx) writeAllocations(plan *reservationPlan, cmd planning.Reservation) error {
	pinned := RecordRepository{transaction: t}
	resources := make([]string, 0, len(cmd.Allocations))
	for _, a := range cmd.Allocations {
		window := cmd.Interval
		if a.Window != nil {
			window = *a.Window
		}
		values := map[string]any{"name": cmd.Name, "start": window.Start.UTC().Format(time.RFC3339Nano), "end": window.End.UTC().Format(time.RFC3339Nano), "quantity": a.Quantity}
		if old, ok := plan.prior[a.ResourceID]; ok {
			if _, err := pinned.Update(t.ctx, t.actor, "Occupancy", old.id, records.Change{Version: old.version, Values: values}); err != nil {
				return err
			}
			delete(plan.prior, a.ResourceID)
		} else {
			values["resourceId"], values["bookingId"] = a.ResourceID, plan.id
			id := records.NewID()
			t.reservationWrites[id] = true
			if _, err := pinned.Create(t.ctx, t.actor, "Occupancy", records.Change{ID: id, Values: values}); err != nil {
				return err
			}
		}
		resources = append(resources, a.ResourceID)
	}
	if len(plan.prior) > 0 {
		versions := map[string]int64{}
		for _, v := range plan.prior {
			versions[v.id] = v.version
		}
		if err := t.changeTrash("Occupancy", "delete", versions); err != nil {
			return err
		}
	}
	if len(resources) == 0 {
		return nil
	}
	// Recheck the stored rows, including rule results, before recording a
	// successful receipt. An edit that only frees an old resource needs no
	// capacity there, but it still held that resource's lock throughout.
	return t.validateCalendars(resources, &cmd.Interval)
}

func (r *RecordRepository) Reserve(ctx context.Context, p access.Principal, cmd planning.Reservation) (records.Row, error) {
	if !cmd.Valid() {
		return records.Row{}, records.ErrInvalid
	}
	var result records.Row
	err := r.runMutation(ctx, p, "Booking", func(t *recordTx) error {
		if cmd.TaskID != "" {
			if err := t.lockTasks(); err != nil {
				return err
			}
		}
		plan, err := t.planReservation(cmd.ID, cmd.Version, cmd.Allocations)
		if err != nil {
			return err
		}
		if err = t.scheduleReservation(plan, cmd, false); err != nil {
			return err
		}
		values := map[string]any{"name": cmd.Name, "start": cmd.Start.UTC().Format(time.RFC3339Nano), "end": cmd.End.UTC().Format(time.RFC3339Nano)}
		if cmd.TaskID != "" {
			values["taskId"] = cmd.TaskID
		}
		if cmd.PerformerID != "" {
			values["performerId"] = cmd.PerformerID
		} else if plan.performer != "" {
			values["performerId"] = nil
		}
		pinned := RecordRepository{transaction: t}
		if cmd.ID == "" {
			result, err = pinned.Create(ctx, p, "Booking", records.Change{ID: plan.id, Values: values})
		} else {
			result, err = pinned.Update(ctx, p, "Booking", cmd.ID, records.Change{Version: cmd.Version, Values: values})
		}
		if err != nil {
			return err
		}
		return t.writeAllocations(plan, cmd)
	})
	if err != nil {
		return records.Row{}, err
	}
	return result, nil
}

func (r *RecordRepository) Release(ctx context.Context, p access.Principal, cmd planning.Release) error {
	if !records.ValidID(cmd.ID) || cmd.Version < 1 || cmd.TaskVersion < 0 {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, "Booking", func(t *recordTx) error {
		if cmd.TaskVersion != 0 {
			if err := t.lockTasks(); err != nil {
				return err
			}
		}
		plan, err := t.planReservation(cmd.ID, cmd.Version, nil)
		if err != nil {
			return err
		}
		release := planning.Reservation{ID: cmd.ID, TaskID: plan.task, TaskVersion: cmd.TaskVersion}
		if err = t.scheduleReservation(plan, release, true); err != nil {
			return err
		}
		if err = t.writeAllocations(plan, release); err != nil {
			return err
		}
		return t.changeTrash("Booking", "delete", map[string]int64{cmd.ID: cmd.Version})
	})
}
