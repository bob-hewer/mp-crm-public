package postgres

import (
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

type assignedBooking struct {
	Task, ID, Performer, Assignee, Creator, Board string
	Version                                       int64
	Contact, Slot                                 string
	SlotVersion                                   int64
	Last                                          bool
	Start, End                                    time.Time
}

// A performer link opts this reservation into assignment synchronization.
// Only a task-side change can initiate a replacement. A reservation command
// already owns its entire allocation set and must never be processed twice.
func (t *recordTx) syncBookingAssignees() error {
	updates := map[string]*pendingChange{}
	for id, c := range t.history {
		if c.Object == "Task" && c.Action == "update" && (c.affects("assignee") || c.rebook != nil) {
			updates[id] = c
		}
	}
	if len(updates) == 0 {
		return nil
	}
	if err := t.historyLinks(updates, false); err != nil {
		return err
	}
	var ids []string
	confirmed := 0
	for id, c := range updates {
		if c.rebook != nil {
			confirmed++
		}
		if c.affects("assignee") && len(c.Before.Links["assignee"]) > 0 {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 && confirmed != 0 {
		return records.ErrVersionConflict
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := t.Query(t.ctx, `SELECT o.id::text, b.id::text, b.`+attr("performerId")+`::text,
 coalesce(o.`+attr("assigneeId")+`::text,''),coalesce(o.`+attr("createdById")+`::text,''),coalesce(o.`+attr("boardId")+`::text,''),l.version,
 coalesce(r.`+attr("contactId")+`::text,''),s.id::text,sl.version,
 NOT EXISTS (SELECT FROM `+objectTable("Occupancy")+` x WHERE `+activeKeyPredicate("Occupancy", "x")+`
 x.`+attr("bookingId")+`=b.id AND x.id<>s.id),b.`+attr("start")+`,b.`+attr("end")+`
 FROM `+objectTable("Task")+` o JOIN `+objectTable("Booking")+` b ON b.`+attr("taskId")+`=o.id
 JOIN `+objectTable("PlanningResource")+` r ON r.id=b.`+attr("performerId")+`
 JOIN `+objectTable("Occupancy")+` s ON s.`+attr("bookingId")+`=b.id AND s.`+attr("resourceId")+`=r.id
 JOIN `+lifecycle+` sl ON sl.id=s.id AND sl.deleted_at IS NULL
 JOIN `+lifecycle+` l ON l.id=b.id WHERE l.deleted_at IS NULL AND b.`+attr("performerId")+` IS NOT NULL
 AND o.id=ANY($1::text[]::uuid[]) ORDER BY b.id FOR UPDATE OF l,sl`, ids)
	if err != nil {
		return err
	}
	bookings, err := pgx.CollectRows(rows, pgx.RowToStructByPos[assignedBooking])
	if err != nil {
		return err
	}
	var revoked []assignedBooking
	for _, b := range bookings {
		if t.reservationWrites[b.ID] {
			continue
		}
		previous := updates[b.Task].Before.Links["assignee"][0].ID
		if b.Contact != previous {
			return records.ErrConflict
		}
		if updates[b.Task].revokedAssignee {
			revoked = append(revoked, b)
			continue
		}
		choice := updates[b.Task].rebook
		if choice != nil {
			confirmed--
		}
		if err := t.changeBookingPerformer(b, choice); err != nil {
			return err
		}
	}
	if confirmed != 0 {
		return records.ErrVersionConflict
	}
	return t.clearRevokedPerformers(revoked)
}

func (t *recordTx) changeBookingPerformer(b assignedBooking, choice *records.Rebooking) error {
	allocations := []planning.Allocation{}
	if choice != nil {
		if !records.ValidID(choice.Performer.ID) || choice.Performer.Version < 1 || b.Assignee == "" {
			return records.ErrInvalid
		}
		if choice.Booking.ID != b.ID || choice.Booking.Version != b.Version {
			return records.ErrVersionConflict
		}
		allocations = append(allocations, planning.Allocation{ResourceID: choice.Performer.ID, ResourceVersion: choice.Performer.Version})
	} else if b.Last && b.Assignee == "" {
		allocations = nil
	}
	plan, err := t.planReservation(b.ID, b.Version, allocations)
	if err != nil {
		return err
	}
	if plan.requireOwner && b.Contact != t.actor.SubjectID && b.Creator != t.actor.SubjectID {
		return records.ErrForbidden
	}
	slot, ok := plan.prior[b.Performer]
	if !ok || slot.id != b.Slot {
		return records.ErrConflict
	}
	pinned := RecordRepository{transaction: t}
	var performer any
	if b.Assignee != "" {
		if b.Board == "" {
			return records.ErrConflict
		}
		if err := t.planningRead("Task", []string{b.Task}, "boardId", "assigneeId"); err != nil {
			return err
		}
		if err := t.planningRead("TaskBoard", []string{b.Board}, "resourcesIds"); err != nil {
			return err
		}
		if choice == nil {
			return &records.FieldError{Object: "Task", ID: b.Task, Field: "assignee", Code: "task_rebook", Params: map[string]any{"boardId": b.Board, "bookingId": b.ID, "bookingVersion": b.Version}}
		}
		id := choice.Performer.ID
		if err := t.planningRead("PlanningResource", []string{id}, "contactId"); err != nil {
			return err
		}
		if plan.resources[id].contact != b.Assignee {
			return records.ErrInvalid
		}
		var allowed bool
		if err := t.QueryRow(t.ctx, "SELECT EXISTS(SELECT FROM "+edgeTable("TaskBoard", "resources")+" WHERE source_id=$1 AND target_id=$2)", b.Board, id).Scan(&allowed); err != nil {
			return err
		}
		if !allowed {
			return records.ErrConflict
		}
		performer = id
		if _, ok := plan.prior[id]; ok {
			// The final graph requires a full window for an existing role.
			if err := t.changeTrash("Occupancy", "delete", map[string]int64{slot.id: slot.version}); err != nil {
				return err
			}
		} else {
			if _, err := pinned.Update(t.ctx, t.actor, "Occupancy", slot.id, records.Change{Version: slot.version, Values: map[string]any{"resourceId": id}}); err != nil {
				return err
			}
			if err := t.validateCalendars([]string{id}, &planning.Interval{Start: b.Start, End: b.End}); err != nil {
				return err
			}
		}
	} else {
		if err := t.changeTrash("Occupancy", "delete", map[string]int64{slot.id: slot.version}); err != nil {
			return err
		}
		if len(plan.prior) == 1 {
			return t.changeTrash("Booking", "delete", map[string]int64{b.ID: b.Version})
		}
	}
	_, err = pinned.Update(t.ctx, t.actor, "Booking", b.ID, records.Change{
		Version: b.Version, Values: map[string]any{"performerId": performer},
	})
	if err == nil {
		t.history[b.ID].releasedPerformer = true
	}
	return err
}

// Losing access must not depend on the role editor's booking grants.
// Only the occupied role matched to the previous assignee can be released.
// Use the usual lifecycle, audit and journal for the internally selected IDs.
func (t *recordTx) clearRevokedPerformers(bookings []assignedBooking) error {
	if len(bookings) == 0 {
		return nil
	}
	if t.reservationWrites == nil {
		t.reservationWrites = map[string]bool{}
	}
	trash := &lifecyclePlan{versions: map[string]map[string]int64{"Occupancy": {}}, all: map[string]int64{}}
	var keep []string
	changed := map[records.Ref]bool{}
	for _, b := range bookings {
		t.reservationWrites[b.ID], t.reservationWrites[b.Slot] = true, true
		trash.versions["Occupancy"][b.Slot], trash.all[b.Slot] = b.SlotVersion, b.SlotVersion
		if b.Last {
			if trash.versions["Booking"] == nil {
				trash.versions["Booking"] = map[string]int64{}
			}
			trash.versions["Booking"][b.ID], trash.all[b.ID] = b.Version, b.Version
		} else {
			keep = append(keep, b.ID)
			changed[records.Ref{Object: "Booking", ID: b.ID}] = true
		}
	}
	if err := t.applyLifecycle(trash, "delete"); err != nil || len(keep) == 0 {
		return err
	}
	if err := t.captureRelation("Booking", "performer", keep); err != nil {
		return err
	}
	if _, err := t.Exec(t.ctx, "UPDATE "+objectTable("Booking")+" SET "+attr("performerId")+"=NULL WHERE id=ANY($1::text[]::uuid[])", keep); err != nil {
		return err
	}
	if err := t.bumpRecords("Booking", keep); err != nil {
		return err
	}
	for _, id := range keep {
		t.history[id].releasedPerformer = true
	}
	return t.refreshComputations(changed)
}
