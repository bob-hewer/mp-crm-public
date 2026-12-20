package postgres

import (
	"fmt"
	"slices"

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
func (t *recordTx) validateResourceTasks(restoring bool) error {
	var tasks, moved, boards, bookings, performers, hours []string
	var requests, kinds, limits, types, sections []string
	resources := map[string]bool{}
	requested := map[string]bool{}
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
			// Assignment edits already check the new role. Do not rebook
			// a released person or revalidate historical board membership.
			if c.Object == "Booking" && !c.releasedPerformer {
				bookings = append(bookings, id)
			}
		case "ResourceWorkingHours":
			hours = append(hours, id)
			// Moving the window can narrow availability on its previous resource.
			for _, ref := range c.Before.Links["resource"] {
				resources[ref.ID] = true
			}
			continue
		case "ResourceSection":
			if c.affects("kind", "requiresPresence", "wipLimit") {
				sections = append(sections, id)
			}
		case "PlanningResource":
			resources[id] = true
			if c.affects("taskWipLimit", "kind", "section") {
				limits = append(limits, id)
			}
			if c.affects("kind") {
				kinds = append(kinds, id)
			}
			if c.affects("contact") {
				performers = append(performers, id)
			}
		case "Task":
			// Preserve existing requests when an actor loses booking access.
			if !restoring {
				for _, field := range []string{"requestedPerformers", "requestedResources"} {
					for _, ref := range c.After.Links[field] {
						if !slices.Contains(c.Before.Links[field], ref) {
							requested[ref.ID] = true
						}
					}
				}
			}
			if c.Action == "update" && c.affects("board") {
				moved = append(moved, id)
			}
			if c.affects("requestedPerformers", "requestedResources", "taskType") {
				requests = append(requests, id)
			}
			if c.affects("start", "end", "status", "board", "assignee") {
				tasks = append(tasks, id)
			}
		case "TaskType":
			if c.affects("personMode") {
				types = append(types, id)
			}
		case "TaskBoard":
			if c.affects("resources", "autoBooking") {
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
	if _, ok := t.defs.Objects["ResourceSection"].Fields["requiresPresence"]; ok && len(sections)+len(resources) > 0 {
		if err := t.checkResourceCategories(resources, sections); err != nil {
			return err
		}
		if len(sections) > 0 {
			limits = append(limits, sortedKeys(resources)...)
		}
	}
	if len(resources) > 0 {
		if err := t.validateCalendars(sortedKeys(resources), nil); err != nil {
			return err
		}
	}
	if len(requested) > 0 {
		if err := t.requireBookable(sortedKeys(requested), "create"); err != nil {
			return err
		}
	}
	if len(requests)+len(kinds) > 0 {
		if err := t.validateRequestedResources(requests, kinds); err != nil {
			return err
		}
	}
	if len(tasks)+len(requests)+len(types)+len(limits) > 0 {
		if err := t.checkPerformerWIP(append(tasks, requests...), types, limits); err != nil {
			return err
		}
	}
	if len(tasks)+len(boards)+len(bookings)+len(performers) == 0 {
		return nil
	}
	var invalid bool
	_, configured := t.defs.Objects["TaskBoard"].Fields["autoBooking"]
	if err := t.QueryRow(t.ctx, resourceTaskConstraints(boardAutomatic(configured)), tasks, boards, bookings, performers, configured && !restoring, moved, restoring).Scan(&invalid); err != nil {
		return err
	}
	if invalid {
		return records.ErrConflict
	}
	return nil
}

// Candidate filters are evaluated when a link is added. Restore writes
// the whole graph, and changing a resource's kind can invalidate old links.
func (t *recordTx) validateRequestedResources(tasks, resources []string) error {
	if _, ok := t.defs.Objects["Task"].Fields["requestedPerformers"]; !ok {
		return nil
	}
	stmt := fmt.Sprintf(`SELECT EXISTS(SELECT FROM %[1]s e JOIN %[3]s r ON r.id=e.target_id
 WHERE (e.source_id=ANY($1::text[]::uuid[]) OR e.target_id=ANY($2::text[]::uuid[])) AND r.%[4]s <> 'person')
 OR EXISTS(SELECT FROM %[2]s e JOIN %[3]s r ON r.id=e.target_id
 WHERE (e.source_id=ANY($1::text[]::uuid[]) OR e.target_id=ANY($2::text[]::uuid[])) AND r.%[4]s = 'person')`,
		edgeTable("Task", "requestedPerformers"), edgeTable("Task", "requestedResources"), objectTable("PlanningResource"), attr("kind"))
	var invalid bool
	if err := t.QueryRow(t.ctx, stmt, tasks, resources).Scan(&invalid); err != nil {
		return err
	}
	if invalid {
		return records.ErrConflict
	}
	return nil
}

func boardAutomatic(configured bool) string {
	if !configured {
		return "TRUE" // Older catalogs treated every board resource as required.
	}
	return "board." + attr("autoBooking") + " IS TRUE"
}

// Existing bookings can predate board membership. Check the allowed set
// when booking, moving or reconfiguring, without blocking unrelated edits
// or restoring historical data. Automatic boards require full coverage on
// booking, move and configuration changes. Task-side synchronization may
// release just the previous person. Imports can contain such a vacancy.
func resourceTaskConstraints(automatic string) string {
	return fmt.Sprintf(`WITH automatic AS NOT MATERIALIZED (
 SELECT req.* FROM %[19]s req JOIN %[20]s board ON board.id=req.source_id
 WHERE %[21]s %[22]s),
 tasks AS NOT MATERIALIZED (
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
 OR a.performer IS NOT NULL AND (r.contact IS NULL OR r.contact IS DISTINCT FROM a.assignee OR NOT EXISTS(
 SELECT FROM slots s WHERE s.booking=a.id AND s.resource=a.performer AND s.starts=a.starts AND s.ends=a.ends))
 OR ($5 AND a.task IS NOT NULL AND
   (a.id=ANY($3::text[]::uuid[]) OR a.board=ANY($2::text[]::uuid[]) OR a.task=ANY($6::text[]::uuid[])) AND EXISTS(
   SELECT FROM slots s WHERE s.booking=a.id AND NOT EXISTS(
     SELECT FROM %[19]s req WHERE req.source_id=a.board AND req.target_id=s.resource)))
 OR ((NOT $5 OR a.id=ANY($3::text[]::uuid[]) OR a.board=ANY($2::text[]::uuid[]) OR a.task=ANY($6::text[]::uuid[]))
 AND EXISTS(SELECT FROM automatic req WHERE req.source_id=a.board
 AND (NOT $7 OR NOT EXISTS(SELECT FROM resources r WHERE r.id=req.target_id AND r.contact IS NOT NULL))
 AND NOT EXISTS(
   SELECT FROM slots s WHERE s.booking=a.id AND s.resource=req.target_id AND s.starts=a.starts AND s.ends=a.ends))))
 OR EXISTS(SELECT FROM changed_tasks t WHERE $5 AND t.board=ANY($2::text[]::uuid[]) AND t.starts<t.ends AND t.state IN ('open','in_progress')
 AND EXISTS(SELECT FROM automatic req WHERE req.source_id=t.board) AND NOT EXISTS(SELECT FROM bookings b WHERE b.task=t.id))
 OR EXISTS(SELECT FROM %[19]s req JOIN %[20]s board ON board.id=req.source_id
 WHERE %[21]s (req.source_id=ANY($2::text[]::uuid[]) OR req.target_id=ANY($4::text[]::uuid[]))
 AND NOT EXISTS(SELECT FROM resources r WHERE r.id=req.target_id))`,
		attr("boardId"), attr("start"), attr("end"), attr("assigneeId"), attr("status"), objectTable("Task"), activeKeyPredicate("Task", "x"),
		attr("taskId"), attr("performerId"), objectTable("Booking"), activeKeyPredicate("Booking", "b"),
		attr("contactId"), objectTable("PlanningResource"), activeKeyPredicate("PlanningResource", "r"),
		attr("bookingId"), attr("resourceId"), objectTable("Occupancy"), activeKeyPredicate("Occupancy", "o"),
		edgeTable("TaskBoard", "resources"), objectTable("TaskBoard"), activeKeyPredicate("TaskBoard", "board"), automatic)
}

func (t *recordTx) reservationWriteAllowed(object, id string) bool {
	return !reservationObject(object) || t.reservationWrites[id]
}

func reservationObject(object string) bool {
	return object == "Booking" || object == "Occupancy"
}

// A performer is one profession of a user. An active WIP task counts
// against the requested role, even without a date. A booking instead uses
// the person's physical calendar. Assignee alone never selects a profession.
func (t *recordTx) checkPerformerWIP(tasks, types, resources []string) error {
	if _, ok := t.defs.Objects["PlanningResource"].Fields["taskWipLimit"]; !ok {
		return nil
	}
	if _, ok := t.defs.Objects["Task"].Fields["requestedPerformers"]; !ok {
		return nil
	}
	if _, ok := t.defs.Objects["ResourceSection"].Fields["requiresPresence"]; !ok {
		return nil
	}
	if _, ok := t.defs.Objects["TaskType"].Fields["personMode"]; !ok {
		return nil
	}
	requests := edgeTable("Task", "requestedPerformers")
	// Only a long-work category supplies a default. Explicit zero and
	// positive limits on individual resources both take precedence.
	maximum := "r." + attr("taskWipLimit")
	if _, ok := t.defs.Objects["ResourceSection"].Fields["wipLimit"]; ok {
		maximum = "COALESCE(" + maximum + ", CASE WHEN s." + attr("requiresPresence") + " IS FALSE THEN s." + attr("wipLimit") + " END)"
	}
	stmt := `WITH limits AS (
 SELECT r.id,` + maximum + ` maximum,s.` + attr("requiresPresence") + ` presence FROM ` + objectTable("PlanningResource") + ` r
 LEFT JOIN ` + objectTable("ResourceSection") + ` s ON ` + activeKeyPredicate("ResourceSection", "s") + ` s.id=r.` + attr("sectionId") + `
 WHERE ` + activeKeyPredicate("PlanningResource", "r") + ` r.` + attr("kind") + `='person' AND ` + maximum + ` IS NOT NULL
 AND r.id IN (
 SELECT unnest($3::text[]::uuid[])
 UNION SELECT target_id FROM ` + requests + ` WHERE source_id=ANY($1::text[]::uuid[])
 UNION SELECT e.target_id FROM ` + requests + ` e JOIN ` + objectTable("Task") + ` t ON t.id=e.source_id WHERE t.` + attr("taskTypeId") + `=ANY($2::text[]::uuid[]))
 ORDER BY r.id FOR NO KEY UPDATE OF r)
 SELECT EXISTS(SELECT FROM limits WHERE maximum < (
 SELECT count(*) FROM ` + requests + ` e JOIN ` + objectTable("Task") + ` t ON e.source_id=t.id
 LEFT JOIN ` + objectTable("TaskType") + ` y ON y.id=t.` + attr("taskTypeId") + `
 WHERE ` + activeKeyPredicate("Task", "t") + ` t.` + attr("status") + `='in_progress'
 AND limits.presence IS NOT TRUE AND (limits.presence IS FALSE OR coalesce(y.` + attr("personMode") + `,'wip')='wip') AND e.target_id=limits.id))`
	var exceeded bool
	if err := t.QueryRow(t.ctx, stmt, tasks, types, resources).Scan(&exceeded); err != nil {
		return err
	}
	if exceeded {
		return taskInvalid("task_performer_wip")
	}
	return nil
}

// Typed categories constrain all their members, including rows outside
// the current user's view. A category edit rechecks existing reservations
// and work limits in this transaction. Historical untyped categories still
// accept mixed resources until the user chooses a kind.
func (t *recordTx) checkResourceCategories(resources map[string]bool, sections []string) error {
	// A category cap is per member. A lower explicit limit is valid.
	// Reject lowering it past an existing override, even on an idle member.
	above := "FALSE"
	_, withLimit := t.defs.Objects["ResourceSection"].Fields["wipLimit"]
	if _, withTasks := t.defs.Objects["PlanningResource"].Fields["taskWipLimit"]; withLimit && withTasks {
		above = "COALESCE((CASE WHEN r." + attr("kind") + "='person' AND s." + attr("requiresPresence") +
			" IS FALSE THEN r." + attr("taskWipLimit") + " ELSE r." + attr("wipLimit") + " END) > s." + attr("wipLimit") + ",FALSE)"
	}
	stmt := `SELECT r.id::text, s.` + attr("kind") + ` IS NOT NULL AND s.` + attr("kind") + `<>r.` + attr("kind") + `,` + above + `
 FROM ` + objectTable("PlanningResource") + ` r JOIN ` + objectTable("ResourceSection") + ` s ON s.id=r.` + attr("sectionId") + `
 WHERE ` + activeKeyPredicate("PlanningResource", "r") + activeKeyPredicate("ResourceSection", "s") + `
 (s.id=ANY($1::text[]::uuid[]) OR r.id=ANY($2::text[]::uuid[]))`
	rows, err := t.Query(t.ctx, stmt, sections, sortedKeys(resources))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var mismatch, overLimit bool
		if err := rows.Scan(&id, &mismatch, &overLimit); err != nil {
			return err
		}
		if mismatch {
			return &records.FieldError{Object: "PlanningResource", Field: "section", Code: "resource_category_kind"}
		}
		if overLimit {
			return &records.FieldError{Object: "PlanningResource", Field: "section", Code: "resource_category_wip"}
		}
		resources[id] = true
	}
	return rows.Err()
}
