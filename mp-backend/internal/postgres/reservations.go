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
	createdByActor      bool
	requireOwner        bool
	automatic           bool
}

// The booking version fences the complete allocation set. Children are
// command-owned, so an allocation change always writes its parent as well.
func (t *recordTx) planReservation(id string, version int64, allocations []planning.Allocation) (*reservationPlan, error) {
	if err := t.allowBooking(); err != nil {
		return nil, err
	}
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
		if err := t.QueryRow(t.ctx, "SELECT coalesce("+attr("taskId")+"::text,''),coalesce("+attr("performerId")+"::text,''),"+
			attr("createdById")+" IS NOT DISTINCT FROM $2::uuid FROM "+objectTable("Booking")+" WHERE id=$1", id, t.actor.SubjectID).
			Scan(&plan.task, &plan.performer, &plan.createdByActor); err != nil {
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
	action := "create"
	if id != "" {
		action = "update"
		// A non-nil empty delta checks an assignment edit before the role is chosen.
		if allocations == nil {
			action = "delete"
		}
	}
	if err := t.checkReservationGrants(plan, ids, action); err != nil {
		return nil, err
	}
	for _, a := range allocations {
		if states[a.ResourceID].version != a.ResourceVersion {
			return nil, records.ErrVersionConflict
		}
	}
	plan.resources = states
	if t.reservationWrites == nil {
		t.reservationWrites = map[string]bool{}
	}
	t.reservationWrites[plan.id] = true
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
		if plan.requireOwner && !plan.createdByActor {
			return records.ErrForbidden
		}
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
	var responsible bool
	if err := t.QueryRow(t.ctx, "SELECT "+attr("status")+",coalesce($2::uuid IN ("+attr("createdById")+","+attr("assigneeId")+"), false) FROM "+
		objectTable("Task")+" WHERE id=$1", cmd.TaskID, t.actor.SubjectID).Scan(&status, &responsible); err != nil {
		return err
	}
	if plan.requireOwner && !responsible {
		return records.ErrForbidden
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
		} else if plan.performer != "" && !cmd.KeepAssignee {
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
	err := t.validateCalendars(resources, &cmd.Interval)
	if plan.automatic && err == records.ErrConflict {
		// Only calendar conflicts can offer a backlog retry. Never report
		// a competing reservation or convert a stale write into a choice.
		return &records.FieldError{Object: "Task", ID: cmd.TaskID, Code: "task_booking_busy"}
	}
	return err
}

func (r *RecordRepository) Reserve(ctx context.Context, p access.Principal, cmd planning.Reservation) (records.Row, error) {
	if !cmd.Valid() {
		return records.Row{}, records.ErrInvalid
	}
	var result records.Row
	err := r.runMutation(ctx, p, "Booking", func(t *recordTx) error {
		plan, err := t.planReservation(cmd.ID, cmd.Version, cmd.Allocations)
		if err != nil {
			return err
		}
		if err = t.scheduleReservation(plan, cmd, false); err != nil {
			return err
		}
		result, err = t.writeReservation(plan, cmd)
		return err
	})
	if err != nil {
		return records.Row{}, err
	}
	return result, nil
}

func (t *recordTx) writeReservation(plan *reservationPlan, cmd planning.Reservation) (records.Row, error) {
	var result records.Row
	var err error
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
		result, err = pinned.Create(t.ctx, t.actor, "Booking", records.Change{ID: plan.id, Values: values})
	} else {
		result, err = pinned.Update(t.ctx, t.actor, "Booking", cmd.ID, records.Change{Version: cmd.Version, Values: values})
	}
	if err != nil {
		return records.Row{}, err
	}
	return result, t.writeAllocations(plan, cmd)
}

func (r *RecordRepository) Release(ctx context.Context, p access.Principal, cmd planning.Release) error {
	if !records.ValidID(cmd.ID) || cmd.Version < 1 || cmd.TaskVersion < 0 {
		return records.ErrInvalid
	}
	return r.runMutation(ctx, p, "Booking", func(t *recordTx) error {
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

// Only scheduling or placing an active task can start an automatic booking.
// Check the final graph, after explicit reservations, workflows and timers.
// The task was already written and versioned, so write just the booking and
// its allocations. Rewriting the task here would invalidate its response.
func (t *recordTx) autoBookTasks() error {
	updates := map[string]*pendingChange{}
	for id, c := range t.history {
		if c.Object == "Task" && c.Action == "update" && c.affects("board", "start", "end") {
			updates[id] = c
		}
	}
	// A client may resubmit unchanged dates alongside unrelated edits.
	// Remove unchanged fields before deciding whether to retry a booking.
	if err := t.historyColumns(updates, false); err != nil {
		return err
	}
	if err := t.historyLinks(updates, false); err != nil {
		return err
	}
	var ids, deferred []string
	for id, c := range t.history {
		scheduled := c.Object == "Task" && (c.Action == "create" || c.Action == "update" && c.affects("board", "start", "end"))
		if c.bookingBacklog {
			if !scheduled {
				return records.ErrConflict
			}
			deferred = append(deferred, id)
		} else if scheduled {
			ids = append(ids, id)
		}
	}
	if len(deferred) > 0 {
		if err := t.validateBookingBacklog(deferred); err != nil {
			return err
		}
	}
	if len(ids) == 0 {
		return nil
	}
	_, configured := t.defs.Objects["TaskBoard"].Fields["autoBooking"]
	rows, err := t.Query(t.ctx, `SELECT x.id::text,l.version,board.id::text,x.`+attr("start")+`,x.`+attr("end")+`
 FROM `+objectTable("Task")+` x JOIN `+lifecycle+` l ON l.id=x.id JOIN `+objectTable("TaskBoard")+` board ON board.id=x.`+attr("boardId")+`
 WHERE l.deleted_at IS NULL AND `+activeKeyPredicate("TaskBoard", "board")+boardAutomatic(configured)+`
 AND x.id=ANY($1::text[]::uuid[]) AND x.`+attr("status")+` IN ('open','in_progress') AND x.`+attr("start")+`<x.`+attr("end")+`
 AND EXISTS(SELECT FROM `+edgeTable("TaskBoard", "resources")+` e WHERE e.source_id=board.id)
 AND NOT EXISTS(SELECT FROM `+objectTable("Booking")+` b WHERE `+activeKeyPredicate("Booking", "b")+` b.`+attr("taskId")+`=x.id)
 ORDER BY x.id`, ids)
	if err != nil {
		return err
	}
	type candidate struct {
		id, board string
		version   int64
		period    planning.Interval
	}
	var item candidate
	var pending []candidate
	_, err = pgx.ForEachRow(rows, []any{&item.id, &item.version, &item.board, &item.period.Start, &item.period.End}, func() error {
		pending = append(pending, item)
		return nil
	})
	if err != nil {
		return err
	}
	for _, task := range pending {
		if err := t.planningRead("Task", []string{task.id}, "boardId", "start", "end", "status"); err != nil {
			return err
		}
		cmd, err := t.boardReservation(task.board, task.id, task.period)
		if err != nil {
			return err
		}
		if cmd == nil {
			return records.ErrInvalid
		}
		cmd.TaskID, cmd.TaskVersion = task.id, task.version
		if !cmd.Valid() {
			return records.ErrInvalid
		}
		plan, err := t.planReservation("", 0, cmd.Allocations)
		if err != nil {
			return err
		}
		plan.automatic = true
		if _, err := t.writeReservation(plan, *cmd); err != nil {
			return err
		}
	}
	return nil
}

// Automatic boards require all selected resources for the full interval.
// Retain the reserved quantities for those resources. A completed task may
// have released its booking, in which case each requirement needs one unit.
func (t *recordTx) boardReservation(board, task string, period planning.Interval) (*planning.Reservation, error) {
	if board == "" || period.Start.IsZero() || period.End.IsZero() || !period.Start.Before(period.End) {
		return nil, nil
	}
	_, configured := t.defs.Objects["TaskBoard"].Fields["autoBooking"]
	rows, err := t.Query(t.ctx, `SELECT req.target_id::text,r.version,coalesce(o.`+attr("quantity")+`,1),
 coalesce(b.id::text,''),coalesce(b.`+attr("performerId")+`=req.target_id,false),coalesce(o.id::text,''),
 coalesce(b.`+attr("name")+`,board.`+attr("name")+`)
 FROM `+edgeTable("TaskBoard", "resources")+` req JOIN `+lifecycle+` r ON r.id=req.target_id AND r.deleted_at IS NULL
 JOIN `+objectTable("TaskBoard")+` board ON board.id=req.source_id
 LEFT JOIN `+objectTable("Booking")+` b ON `+activeKeyPredicate("Booking", "b")+` b.`+attr("taskId")+`=$2
 LEFT JOIN `+objectTable("Occupancy")+` o ON `+activeKeyPredicate("Occupancy", "o")+` o.`+attr("bookingId")+`=b.id AND o.`+attr("resourceId")+`=req.target_id
 WHERE req.source_id=$1 AND `+boardAutomatic(configured)+` ORDER BY req.target_id LIMIT $3`, board, task, planning.MaxAllocations+1)
	if err != nil {
		return nil, err
	}
	cmd := &planning.Reservation{Interval: period}
	var a planning.Allocation
	var booking, slot string
	var performer bool
	var slots []string
	_, err = pgx.ForEachRow(rows, []any{&a.ResourceID, &a.ResourceVersion, &a.Quantity, &booking, &performer, &slot, &cmd.Name}, func() error {
		cmd.Allocations = append(cmd.Allocations, a)
		if performer {
			cmd.PerformerID = a.ResourceID
		}
		if slot != "" {
			slots = append(slots, slot)
		}
		return nil
	})
	if err != nil || len(cmd.Allocations) == 0 {
		return nil, err
	}
	// A reservation can have a wider audience than the task. Reuse its
	// label or the readable board name, never the private task title.
	fields := []string{"resourcesIds"}
	if configured {
		fields = append(fields, "autoBooking")
	}
	if booking == "" {
		fields = append(fields, "name")
	}
	if err = t.planningRead("TaskBoard", []string{board}, fields...); err != nil {
		return nil, err
	}
	if booking != "" {
		if err = t.planningRead("Booking", []string{booking}, "name", "taskId", "performerId"); err != nil {
			return nil, err
		}
		if err = t.planningRead("Occupancy", slots, "bookingId", "resourceId", "quantity"); err != nil {
			return nil, err
		}
	}
	return cmd, nil
}
