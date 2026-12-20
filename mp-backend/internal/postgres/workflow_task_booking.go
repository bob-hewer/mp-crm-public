package postgres

import (
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

// Task placement and its booking commit together. The normal Reserve command
// checks grants, resource versions, calendars and the final task graph.
func (s *continuation) bookWorkflowTask(t *recordTx, repo *RecordRepository, row records.Row) (records.Row, error) {
	change := t.history[row.ID]
	if change == nil || !change.affects("taskType", "board", "start", "end", "status") {
		return row, nil
	}
	if change.Action == "update" && change.affects("taskType") {
		if err := t.planningRead("Task", []string{row.ID}, "taskTypeId", "start", "end", "status"); err != nil {
			return row, err
		}
	}
	start, _ := row.Values["start"].(string)
	end, _ := row.Values["end"].(string)
	if start == "" && end == "" || row.Values["status"] == "completed" || row.Values["status"] == "cancelled" {
		return row, nil
	}
	var period planning.Interval
	period.Start, _ = time.Parse(time.RFC3339Nano, start)
	period.End, _ = time.Parse(time.RFC3339Nano, end)
	if start != "" && end != "" && !period.Start.Before(period.End) {
		// Milestones are instants. Invalid periods fail normal task validation.
		return row, nil
	}
	required, err := t.repeatReservation(row, period)
	if err != nil {
		return row, err
	}
	var prior string
	if err := t.QueryRow(t.ctx, "SELECT coalesce((SELECT b.id::text FROM "+objectTable("Booking")+" b WHERE "+
		activeKeyPredicate("Booking", "b")+" b."+attr("taskId")+"=$1),'')", row.ID).Scan(&prior); err != nil {
		return row, err
	}
	typ, _ := row.Values["taskTypeId"].(string)
	personID, _ := s.frame["_move.resourceId"].Data.(string)
	before := change.Before.Links["taskType"]
	typeChanged := change.Action == "update" && change.affects("taskType") && typ != "" && (len(before) == 0 || before[0].ID != typ)
	if prior != "" {
		if !change.affects("start", "end") && required == nil {
			return row, nil
		}
		required, err = t.shiftTaskReservation(prior, period, required)
		if err != nil {
			return row, err
		}
		if required != nil && required.PerformerID != "" && change.affects("assignee") {
			// Reserve assigns the performer's contact. Never silently override
			// a different assignee provided by the original workflow command.
			person, err := repo.Get(t.ctx, t.actor, "PlanningResource", required.PerformerID)
			if err != nil {
				return row, err
			}
			if person.Values["contactId"] == nil || person.Values["contactId"] != row.Values["assigneeId"] {
				return row, records.ErrConflict
			}
		}
	} else if typeChanged && (required == nil || personID != "") {
		taskType, err := repo.Get(t.ctx, t.actor, "TaskType", typ)
		if err != nil {
			return row, err
		}
		mode, visible := taskType.Values["personMode"]
		if !visible {
			return row, records.ErrForbidden
		}
		if mode == "booking" {
			board, _ := row.Values["boardId"].(string)
			allowed, err := t.workflowBoardPerson(board, personID)
			if err != nil {
				return row, err
			}
			if !allowed {
				if personID != "" {
					return row, records.ErrConflict
				}
				// A type cannot enable booking outside the board's selection.
				return row, nil
			}
			if err := t.validateTaskChanges(); err != nil {
				return row, err
			}
			if personID == "" {
				return row, taskInvalid("task_booking_required")
			}
			person, err := repo.Get(t.ctx, t.actor, "PlanningResource", personID)
			if err != nil {
				return row, err
			}
			if version, ok := records.QueryScalar("integer", s.frame["_move.resourceVersion"].Data); !ok || version != person.Version || person.Values["kind"] != "person" {
				return row, records.ErrVersionConflict
			}
			// Completing a partial interval can activate board requirements.
			// Include those allocations as well as the chosen person.
			if required == nil {
				name, _ := person.Values["name"].(string)
				required = &planning.Reservation{Name: name, Interval: period}
			}
			present := false
			for _, a := range required.Allocations {
				present = present || a.ResourceID == personID
			}
			if !present {
				required.Allocations = append(required.Allocations, planning.Allocation{ResourceID: personID, ResourceVersion: person.Version, Quantity: 1})
			}
		}
	}
	if required == nil {
		return row, nil
	}
	required.TaskID, required.TaskVersion = row.ID, row.Version
	if _, err := repo.Reserve(t.ctx, t.actor, *required); err != nil {
		return row, err
	}
	return repo.Get(t.ctx, t.actor, "Task", row.ID)
}

// Check both when offering a human choice and when consuming it. The
// board may have changed while the workflow waited for an answer.
func (t *recordTx) workflowBoardPerson(board, person string) (bool, error) {
	if board == "" {
		return false, nil
	}
	if err := t.planningRead("TaskBoard", []string{board}, "resourcesIds"); err != nil {
		return false, err
	}
	if err := t.allow("PlanningResource", "read"); err != nil {
		return false, err
	}
	args := []any{board, person}
	read := t.scopeFilter("PlanningResource", t.decisions["PlanningResource"], "read", &args)
	var allowed bool
	err := t.QueryRow(t.ctx, `SELECT EXISTS(SELECT FROM `+edgeTable("TaskBoard", "resources")+` req
 JOIN `+objectTable("PlanningResource")+` o ON o.id=req.target_id
 WHERE `+activeKeyPredicate("PlanningResource", "o")+` req.source_id=$1 AND ($2='' OR o.id=nullif($2,'')::uuid)
 AND o.`+attr("kind")+`='person' AND `+read+`)`, args...).Scan(&allowed)
	return allowed, err
}

// A reservation replaces all allocations. Read the full prior set so that
// no hidden allocation can disappear on a move. Partial windows follow the
// session start and must still fit inside the new interval.
func (t *recordTx) shiftTaskReservation(id string, period planning.Interval, required *planning.Reservation) (*planning.Reservation, error) {
	if err := t.planningRead("Booking", []string{id}, "start", "end", "name", "taskId", "performerId"); err != nil {
		return nil, err
	}
	cmd := &planning.Reservation{ID: id, Interval: period}
	var old planning.Interval
	err := t.QueryRow(t.ctx, "SELECT l.version,b."+attr("name")+",b."+attr("start")+",b."+attr("end")+
		",coalesce(b."+attr("performerId")+"::text,'') FROM "+objectTable("Booking")+" b JOIN "+lifecycle+
		" l ON l.id=b.id WHERE b.id=$1", id).Scan(&cmd.Version, &cmd.Name, &old.Start, &old.End, &cmd.PerformerID)
	if err != nil {
		return nil, err
	}
	rows, err := t.Query(t.ctx, "SELECT o.id::text,o."+attr("resourceId")+"::text,r.version,o."+attr("quantity")+",o."+attr("start")+
		",o."+attr("end")+" FROM "+objectTable("Occupancy")+" o JOIN "+lifecycle+" r ON r.id=o."+attr("resourceId")+
		" WHERE "+activeKeyPredicate("Occupancy", "o")+" o."+attr("bookingId")+"=$1 ORDER BY o.id LIMIT $2", id, planning.MaxAllocations+1)
	if err != nil {
		return nil, err
	}
	var slot string
	var ids []string
	var window planning.Interval
	var a planning.Allocation
	existing := map[string]int{}
	_, err = pgx.ForEachRow(rows, []any{&slot, &a.ResourceID, &a.ResourceVersion, &a.Quantity, &window.Start, &window.End}, func() error {
		ids = append(ids, slot)
		a.Window = nil
		if !window.Start.Equal(old.Start) || !window.End.Equal(old.End) {
			a.Window = &planning.Interval{Start: period.Start.Add(window.Start.Sub(old.Start)), End: period.Start.Add(window.End.Sub(old.Start))}
		}
		existing[a.ResourceID] = len(cmd.Allocations)
		cmd.Allocations = append(cmd.Allocations, a)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := t.planningRead("Occupancy", ids, "bookingId", "resourceId", "start", "end", "quantity"); err != nil {
		return nil, err
	}
	changed := !period.Start.Equal(old.Start) || !period.End.Equal(old.End)
	if required != nil {
		for _, allocation := range required.Allocations {
			if i, ok := existing[allocation.ResourceID]; !ok {
				cmd.Allocations = append(cmd.Allocations, allocation)
				changed = true
			} else if cmd.Allocations[i].Window != nil {
				cmd.Allocations[i].Window = nil
				changed = true
			}
		}
	}
	if !changed {
		return nil, nil
	}
	return cmd, nil
}
