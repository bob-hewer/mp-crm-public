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

// Only pre-upgrade resources may keep an unconfigured policy. Omission on
// create means open booking unless a booking list (even empty) was submitted.
// On a pre-upgrade row, the first list edit opts into restrictions. Persist
// this decision so removing the last member never reopens the resource.
func (g *recordGraph) initializeBookingGrants(touched map[endpoint]bool) error {
	t := g.t
	if _, ok := t.defs.Objects["PlanningResource"].Fields["allBookingUsers"]; !ok {
		return nil
	}
	var ids []string
	open := []string{}
	for ref := range g.changed {
		if ref.Object != "PlanningResource" {
			continue
		}
		bookingList := touched[endpoint{ref, "bookingUsers"}]
		if !g.isNew(ref) && !bookingList && !touched[endpoint{ref, "managers"}] {
			continue
		}
		if _, supplied := t.history[ref.ID].After.Columns["allBookingUsers"]; supplied {
			continue
		}
		ids = append(ids, ref.ID)
		if g.isNew(ref) && !bookingList {
			open = append(open, ref.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	// This is an initial system value, independent of the creator's right to
	// edit protected fields. Never overwrite an explicit grant or denial.
	flag := attr("allBookingUsers")
	rows, err := t.Query(t.ctx, "UPDATE "+objectTable("PlanningResource")+" SET "+flag+"=(id=ANY($2::text[]::uuid[])) "+
		"WHERE id=ANY($1::text[]::uuid[]) AND "+flag+" IS NULL RETURNING id::text", ids, open)
	if err != nil {
		return err
	}
	var id string
	_, err = pgx.ForEachRow(rows, []any{&id}, func() error {
		t.history[id].After.Columns["allBookingUsers"] = nil
		return nil
	})
	return err
}

// Resource-specific limits are additional to the graph ACL. Inspect the
// actor's membership on the locked union, including allocations being removed.
// No identities or individual permission lists enter the calendar response.
func (t *recordTx) checkReservationGrants(plan *reservationPlan, ids []string) error {
	if t.decisions["PlanningResource"].Admin {
		return nil
	}
	// With no configuration at all, existing installations retain ordinary
	// record permissions. The v1 adapter always sets both flags explicitly.
	stmt := fmt.Sprintf(`SELECT r.id::text,
 r.%[1]s IS TRUE OR EXISTS(SELECT FROM %[3]s WHERE source_id=r.id AND target_id=$2),
 r.%[2]s IS TRUE OR r.%[5]s IS NOT DISTINCT FROM $2::uuid
 OR EXISTS(SELECT FROM %[4]s WHERE source_id=r.id AND target_id=$2)
 OR (r.%[1]s IS NULL AND r.%[2]s IS NULL
     AND NOT EXISTS(SELECT FROM %[3]s WHERE source_id=r.id)
     AND NOT EXISTS(SELECT FROM %[4]s WHERE source_id=r.id))
 FROM %[6]s r WHERE r.id=ANY($1::text[]::uuid[])`,
		attr("allBookingUsers"), attr("allManagers"), edgeTable("PlanningResource", "bookingUsers"),
		edgeTable("PlanningResource", "managers"), attr("createdById"), objectTable("PlanningResource"))
	rows, err := t.Query(t.ctx, stmt, ids, t.actor.SubjectID)
	if err != nil {
		return err
	}
	var id string
	var book, manage bool
	tag, err := pgx.ForEachRow(rows, []any{&id, &book, &manage}, func() error {
		if !manage {
			if !book {
				return records.ErrForbidden
			}
			if _, existing := plan.prior[id]; existing {
				plan.requireOwner = true
			}
		}
		return nil
	})
	if err == nil && int(tag.RowsAffected()) != len(ids) {
		return records.ErrNotFound
	}
	return err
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
