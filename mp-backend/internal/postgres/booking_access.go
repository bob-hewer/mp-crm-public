package postgres

import "mpcrm/internal/core/records"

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
