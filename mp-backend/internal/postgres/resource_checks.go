package postgres

import (
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Granting everyone must require the same rights as editing the user list.
func (t *recordTx) canSetBookingGrant(d metadata.RecordAccess, action string, matched metadata.RowScopes, field string) bool {
	if action != "create" && action != "update" {
		return true
	}
	var list string
	switch field {
	case "allBookingUsers":
		list = "bookingUsers"
	case "allManagers":
		list = "managers"
	default:
		return true
	}
	return records.WritableField(t.cat, t.actor, "PlanningResource", list, action == "create") &&
		d.PermitsValue(action, matched, list, list+"Ids") &&
		d.PermitsValue("relate", matched, list, list+"Ids")
}

// Check the final graph, including generic record, trash, bulk and task
// planner writes. Purging already inactive rows cannot change availability.
func (t *recordTx) validateResourceTasks() error {
	var tasks, boards, bookings, performers, hours []string
	resources := map[string]bool{}
	for id, c := range t.history {
		if c.Action == "purge" {
			continue
		}
		switch c.Object {
		case "Booking", "Occupancy":
			if !t.reservationWrites[id] {
				return records.ErrForbidden
			}
			// The command always writes the parent, including quantity-only edits.
			if c.Object == "Booking" {
				bookings = append(bookings, id)
			}
		case "ResourceWorkingHours":
			hours = append(hours, id)
			// Moving the window can narrow availability on its previous resource.
			for _, ref := range c.Before.Links["resource"] {
				resources[ref.ID] = true
			}
			continue
		case "PlanningResource":
			resources[id] = true
			if c.affects("contact") {
				performers = append(performers, id)
			}
		case "Task":
			if c.affects("start", "end", "status", "board", "assignee") {
				tasks = append(tasks, id)
			}
		case "TaskBoard":
			if c.affects("resources") {
				boards = append(boards, id)
			}
		}
	}
	if len(hours) > 0 {
		rows, err := t.Query(t.ctx, "SELECT DISTINCT "+attr("resourceId")+"::text FROM "+objectTable("ResourceWorkingHours")+" WHERE id=ANY($1::text[]::uuid[])", hours)
		if err != nil {
			return err
		}
		var id string
		if _, err = pgx.ForEachRow(rows, []any{&id}, func() error { resources[id] = true; return nil }); err != nil {
			return err
		}
	}
	if len(resources) > 0 {
		if err := t.validateCalendars(sortedKeys(resources), nil); err != nil {
			return err
		}
	}
	if len(tasks)+len(boards)+len(bookings)+len(performers) == 0 {
		return nil
	}
	var invalid bool
	if err := t.QueryRow(t.ctx, resourceTaskConstraints(), tasks, boards, bookings, performers).Scan(&invalid); err != nil {
		return err
	}
	if invalid {
		return records.ErrConflict
	}
	return nil
}

// A scheduled task on a board with required resources must have a matching
// reservation. An allocation for a requirement covers the entire session.
// Errors deliberately contain no private task, user or reservation identity.
func resourceTaskConstraints() string {
	return fmt.Sprintf(`WITH tasks AS NOT MATERIALIZED (
 SELECT x.id,x.%[1]s board,x.%[2]s starts,x.%[3]s ends,x.%[4]s assignee,x.%[5]s state
 FROM %[6]s x WHERE %[7]s TRUE),
 bookings AS NOT MATERIALIZED (
 SELECT b.id,b.%[8]s task,b.%[9]s performer,b.%[2]s starts,b.%[3]s ends
 FROM %[10]s b WHERE %[11]s TRUE),
 resources AS NOT MATERIALIZED (
 SELECT r.id,r.%[12]s contact FROM %[13]s r WHERE %[14]s TRUE),
 slots AS NOT MATERIALIZED (
 SELECT o.%[15]s booking,o.%[16]s resource,o.%[2]s starts,o.%[3]s ends
 FROM %[17]s o WHERE %[18]s TRUE),
 changed_tasks AS (
 SELECT * FROM tasks WHERE id=ANY($1::text[]::uuid[])
 UNION ALL SELECT * FROM tasks WHERE board=ANY($2::text[]::uuid[])),
 changed_bookings AS (
 SELECT * FROM bookings WHERE task=ANY($1::text[]::uuid[])
 UNION ALL SELECT b.* FROM changed_tasks t JOIN bookings b ON b.task=t.id WHERE t.board=ANY($2::text[]::uuid[])
 UNION ALL SELECT * FROM bookings WHERE id=ANY($3::text[]::uuid[])
 UNION ALL SELECT * FROM bookings WHERE performer=ANY($4::text[]::uuid[])),
 affected AS (
 SELECT b.*,t.id task_id,t.board,t.starts task_start,t.ends task_end,t.assignee
 FROM changed_bookings b LEFT JOIN tasks t ON t.id=b.task)
 SELECT EXISTS(SELECT FROM affected a LEFT JOIN resources r ON r.id=a.performer
 WHERE a.task IS NOT NULL AND (a.task_id IS NULL OR a.starts IS DISTINCT FROM a.task_start OR a.ends IS DISTINCT FROM a.task_end)
 OR a.performer IS NOT NULL AND (r.contact IS NULL OR r.contact IS DISTINCT FROM a.assignee)
 OR EXISTS(SELECT FROM %[19]s req WHERE req.source_id=a.board AND NOT EXISTS(
   SELECT FROM slots s WHERE s.booking=a.id AND s.resource=req.target_id AND s.starts=a.starts AND s.ends=a.ends)))
 OR EXISTS(SELECT FROM changed_tasks t WHERE t.starts<t.ends AND t.state IN ('open','in_progress') AND EXISTS(SELECT FROM %[19]s req WHERE req.source_id=t.board)
 AND NOT EXISTS(SELECT FROM bookings b WHERE b.task=t.id))
 OR EXISTS(SELECT FROM %[19]s req JOIN %[20]s board ON board.id=req.source_id
 WHERE %[21]s (req.source_id=ANY($2::text[]::uuid[]) OR req.target_id=ANY($4::text[]::uuid[]))
 AND NOT EXISTS(SELECT FROM resources r WHERE r.id=req.target_id))`,
		attr("boardId"), attr("start"), attr("end"), attr("assigneeId"), attr("status"), objectTable("Task"), activeKeyPredicate("Task", "x"),
		attr("taskId"), attr("performerId"), objectTable("Booking"), activeKeyPredicate("Booking", "b"),
		attr("contactId"), objectTable("PlanningResource"), activeKeyPredicate("PlanningResource", "r"),
		attr("bookingId"), attr("resourceId"), objectTable("Occupancy"), activeKeyPredicate("Occupancy", "o"),
		edgeTable("TaskBoard", "resources"), objectTable("TaskBoard"), activeKeyPredicate("TaskBoard", "board"))
}

func (t *recordTx) reservationWriteAllowed(object, id string) bool {
	return !reservationObject(object) || t.reservationWrites[id]
}

func reservationObject(object string) bool {
	return object == "Booking" || object == "Occupancy"
}
