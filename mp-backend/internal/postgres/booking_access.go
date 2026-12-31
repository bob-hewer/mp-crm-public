package postgres

import (
	"errors"
	"mpcrm/internal/core/records"
)

func (t *recordTx) allowBooking() error {
	if err := t.allow("Booking", "read"); err != nil {
		return err
	}
	return t.allow("Occupancy", "read")
}

// Keep the original per-user policies, including the legacy unconfigured
// state. Neither resource ownership nor manager status bypasses a role ban.
func (t *recordTx) bookingGrants(args *[]any, action string) (book, manage string) {
	if t.membership.Administrator {
		return "TRUE", "TRUE"
	}
	subject := addArg(args, t.actor.SubjectID) + "::uuid"
	users := edgeTable("PlanningResource", "bookingUsers")
	managers := edgeTable("PlanningResource", "managers")
	allUsers := "r." + attr("allBookingUsers")
	allManagers := "r." + attr("allManagers")
	manage = "(" + allManagers + " IS TRUE OR r." + attr("createdById") + " IS NOT DISTINCT FROM " + subject +
		" OR EXISTS(SELECT FROM " + managers + " WHERE source_id=r.id AND target_id=" + subject + ")" +
		" OR (" + allUsers + " IS NULL AND " + allManagers + " IS NULL AND NOT EXISTS(SELECT FROM " + users + " WHERE source_id=r.id)" +
		" AND NOT EXISTS(SELECT FROM " + managers + " WHERE source_id=r.id)))"
	book = "(" + manage + " OR " + allUsers + " IS TRUE OR EXISTS(SELECT FROM " + users + " WHERE source_id=r.id AND target_id=" + subject + "))"
	if denied := t.cat.BookingExclusions(*t.membership, "read"); len(denied) > 0 {
		book += " AND r.id<>ALL(" + addArg(args, denied) + "::text[]::uuid[])"
	}
	if action != "read" {
		if denied := t.cat.BookingExclusions(*t.membership, action); len(denied) > 0 {
			book += " AND r.id<>ALL(" + addArg(args, denied) + "::text[]::uuid[])"
		}
	}
	return book, manage
}

func (t *recordTx) requireBookable(ids []string, action string) error {
	args := []any{ids}
	allowed := t.bookableResources(&args, action)
	var ok bool
	err := t.QueryRow(t.ctx, "SELECT count(*)=cardinality($1::text[]) FROM ("+allowed+") r WHERE r.id=ANY($1::text[]::uuid[])", args...).Scan(&ok)
	if err == nil && !ok {
		return records.ErrForbidden
	}
	return err
}

// Check the same read scope and legacy lists when projecting choices, rows
// and task permissions. Keep configuration reads independent of booking.
func (t *recordTx) bookableResources(args *[]any, action string) string {
	if t.membership == nil {
		return "SELECT NULL::uuid AS id WHERE FALSE"
	}
	for _, object := range []string{"Booking", "Occupancy"} {
		d, ok := t.cat.RecordPermissions(object, *t.membership)
		if !ok || !d.AllowsObject(object, "read") {
			return "SELECT NULL::uuid AS id WHERE FALSE"
		}
	}
	d, ok := t.cat.RecordPermissions("PlanningResource", *t.membership)
	if !ok || !d.AllowsObject("PlanningResource", "read") {
		return "SELECT NULL::uuid AS id WHERE FALSE"
	}
	read := t.scopeFilter("PlanningResource", d, "read", args)
	allowed, _ := t.bookingGrants(args, action)
	return "SELECT r.id FROM " + objectTable("PlanningResource") + " r WHERE " + activeKeyPredicate("PlanningResource", "r") +
		"(" + allowed + ") AND r.id IN (SELECT o.id FROM " + objectTable("PlanningResource") + " o WHERE " + read + ")"
}

// A compound reservation is indivisible. Suppress the parent and all
// allocations when one active resource is unavailable. Task reads remain
// independent, only the schedule is locked.
func (t *recordTx) bookingRestricted(object string, args *[]any) string {
	if t.membership != nil && t.membership.Administrator {
		return "FALSE"
	}
	if _, ok := t.defs.Objects["Occupancy"].Fields["resource"]; !ok {
		return "FALSE"
	}
	if object == "PlanningResource" {
		return "o.id NOT IN (" + t.bookableResources(args, "create") + ")"
	}
	action := "read"
	slots := " FROM " + objectTable("Occupancy") + " s "
	where := activeKeyPredicate("Occupancy", "s")
	switch object {
	case "Task":
		action = "update"
		slots += " JOIN " + objectTable("Booking") + " b ON b.id=s." + attr("bookingId")
		where += activeKeyPredicate("Booking", "b") + " b." + attr("taskId") + "=o.id"
	case "Booking":
		where += "s." + attr("bookingId") + "=o.id"
	case "Occupancy":
		where += "s." + attr("bookingId") + "=o." + attr("bookingId")
	}
	return "EXISTS(SELECT" + slots + " WHERE " + where + " AND s." + attr("resourceId") + " NOT IN (" + t.bookableResources(args, action) + "))"
}

var bookingSchedule = []string{"start", "end", "allDay", "deadline", "duration", "milestone"}

func (t *recordTx) checkBookingSchedules(ids []string) error {
	args := []any{ids}
	restricted := t.bookingRestricted("Task", &args)
	if restricted == "FALSE" {
		return nil
	}
	var blocked bool
	err := t.QueryRow(t.ctx, "SELECT EXISTS(SELECT FROM "+objectTable("Task")+" o WHERE o.id=ANY($1::text[]::uuid[]) AND "+restricted+")", args...).Scan(&blocked)
	if err == nil && blocked {
		return records.ErrForbidden
	}
	return err
}

func lockBookingSchedule(row *records.Row) {
	if row.RuleStates == nil {
		row.RuleStates = map[string]records.RuleState{}
	}
	for _, key := range bookingSchedule {
		if _, ok := row.Values[key]; !ok {
			continue
		}
		state := row.RuleStates[key]
		state.Editable = new(false)
		row.RuleStates[key] = state
	}
}

// Booking and Occupancy do not allow direct edits. Only the detail view
// needs command hints for this specific set of resources and linked task.
func (t *recordTx) bookingActions(id string) (actions []string, err error) {
	unavailable := func(err error) bool {
		return errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrConflict)
	}
	// A detail can be readable even if the linked task or slots aren't.
	defer func() {
		if unavailable(err) {
			actions, err = nil, nil
		}
	}()
	plan := &reservationPlan{id: id, prior: map[string]savedAllocation{}}
	if err := t.planningRead("Booking", []string{id}, "taskId", "performerId"); err != nil {
		return nil, err
	}
	if err := t.readReservation(plan); err != nil {
		return nil, err
	}
	ids := sortedKeys(plan.prior)
	if err := t.planningRead("PlanningResource", ids, "capacity", "wipLimit", "timeZone"); err != nil {
		return nil, err
	}
	responsible, closed := plan.createdByActor, false
	if plan.task != "" {
		closed, responsible, err = t.reservationTask(plan.task)
		if err != nil {
			return nil, err
		}
		if !closed {
			if err := t.checkAccess(records.Ref{Object: "Task", ID: plan.task}, "update", nil); err != nil {
				return nil, err
			}
		}
	}
	for _, action := range []string{"update", "delete"} {
		if closed && action == "update" {
			continue
		}
		if err := t.bookingAction(plan, ids, action, responsible); err != nil {
			if unavailable(err) {
				continue
			}
			return nil, err
		}
		actions = append(actions, action)
	}
	return actions, nil
}

func (t *recordTx) bookingAction(plan *reservationPlan, ids []string, action string, responsible bool) error {
	if err := t.checkAccess(records.Ref{Object: "Booking", ID: plan.id}, action, nil); err != nil {
		return err
	}
	if err := t.allow("Occupancy", action); err != nil {
		return err
	}
	if err := t.checkReservationGrants(plan, ids, action); err != nil {
		return err
	}
	if plan.requireOwner && !responsible {
		return records.ErrForbidden
	}
	args := []any{plan.id}
	scope := t.scopeFilter("Occupancy", t.decisions["Occupancy"], action, &args)
	var allowed bool
	query := "SELECT NOT EXISTS(SELECT FROM " + objectTable("Occupancy") + " o WHERE " + activeKeyPredicate("Occupancy", "o") + "o." + attr("bookingId") + "=$1 AND NOT (" + scope + "))"
	if err := t.QueryRow(t.ctx, query, args...).Scan(&allowed); err != nil {
		return err
	}
	if !allowed {
		return records.ErrForbidden
	}
	return nil
}

func (t *recordTx) reservationTask(id string) (closed, responsible bool, err error) {
	if err = t.planningRead("Task", []string{id}, "start", "end", "status"); err != nil {
		return false, false, err
	}
	var status string
	err = t.QueryRow(t.ctx, "SELECT "+attr("status")+",coalesce($2::uuid IN ("+attr("createdById")+","+attr("assigneeId")+"),false) FROM "+
		objectTable("Task")+" WHERE id=$1", id, t.actor.SubjectID).Scan(&status, &responsible)
	return status == "completed" || status == "cancelled", responsible, err
}
