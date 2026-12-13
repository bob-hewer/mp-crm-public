package postgres

import (
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

type resourceState struct {
	planning.Resource
	version int64
	contact string
	loads   []planning.Load
}

// The sorted row lock covers the union of the old and new allocations.
// Capacity reads include hidden slots and run under the same serializable
// snapshot as the graph write. A stale snapshot retries the whole command.
func (t *recordTx) resourceStates(ids []string, lock bool) (map[string]*resourceState, error) {
	stmt := fmt.Sprintf(`SELECT r.id::text,l.version,r.%s,coalesce(r.%s,0),r.%s,r.%s,
     coalesce(r.%s::text,''),coalesce(u.%s,'')
 FROM %s r JOIN %s l ON l.id=r.id LEFT JOIN %s u ON u.id=r.%s
 WHERE l.deleted_at IS NULL AND r.id=ANY($1::text[]::uuid[]) ORDER BY r.id`,
		attr("capacity"), attr("wipLimit"), attr("timeZone"), attr("kind"), attr("contactId"),
		attr("userType"), objectTable("PlanningResource"), lifecycle, objectTable("User"), attr("contactId"))
	if lock {
		stmt += " FOR UPDATE OF r"
	}
	rows, err := t.Query(t.ctx, stmt, ids)
	if err != nil {
		return nil, err
	}
	states := make(map[string]*resourceState, len(ids))
	var id, kind, userType string
	var state resourceState
	_, err = pgx.ForEachRow(rows, []any{&id, &state.version, &state.Capacity, &state.WIPLimit, &state.TimeZone, &kind, &state.contact, &userType}, func() error {
		if state.contact != "" && (kind != "person" || userType != "user") {
			return records.ErrInvalid
		}
		copy := state
		states[id] = &copy
		return nil
	})
	return states, err
}

// One query per relation, irrespective of how many calendars are selected.
// Configuration edits must validate even reservations outside the viewport.
func (t *recordTx) loadCalendars(states map[string]*resourceState, ids []string, period *planning.Interval) error {
	rows, err := t.Query(t.ctx, fmt.Sprintf("SELECT h.%s::text,h.%s,h.%s,h.%s FROM %s h WHERE %s h.%s=ANY($1::text[]::uuid[])",
		attr("resourceId"), attr("weekday"), attr("startMinute"), attr("endMinute"), objectTable("ResourceWorkingHours"), activeKeyPredicate("ResourceWorkingHours", "h"), attr("resourceId")), ids)
	if err != nil {
		return err
	}
	var id string
	var h planning.WorkingHours
	_, err = pgx.ForEachRow(rows, []any{&id, &h.Weekday, &h.StartMinute, &h.EndMinute}, func() error {
		if states[id] == nil {
			return records.ErrConflict
		}
		states[id].Hours = append(states[id].Hours, h)
		return nil
	})
	if err != nil {
		return err
	}
	stmt := fmt.Sprintf("SELECT o.%s::text,o.%s,o.%s,o.%s FROM %s o WHERE %s o.%s=ANY($1::text[]::uuid[])",
		attr("resourceId"), attr("start"), attr("end"), attr("quantity"), objectTable("Occupancy"), activeKeyPredicate("Occupancy", "o"), attr("resourceId"))
	args := []any{ids}
	if period != nil {
		stmt += " AND o." + attr("start") + "<$2 AND o." + attr("end") + ">$3"
		args = append(args, period.End, period.Start)
	}
	rows, err = t.Query(t.ctx, stmt, args...)
	if err != nil {
		return err
	}
	var load planning.Load
	_, err = pgx.ForEachRow(rows, []any{&id, &load.Start, &load.End, &load.Quantity}, func() error {
		if states[id] == nil {
			return records.ErrConflict
		}
		states[id].loads = append(states[id].loads, load)
		return nil
	})
	return err
}

func (t *recordTx) validateCalendars(ids []string, period *planning.Interval) error {
	states, err := t.resourceStates(ids, true)
	if err != nil {
		return err
	}
	if err = t.loadCalendars(states, ids, period); err != nil {
		return err
	}
	for _, state := range states {
		if err = state.Check(state.loads); err != nil {
			return err
		}
	}
	return nil
}
