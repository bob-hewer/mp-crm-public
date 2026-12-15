package postgres

import (
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

type resourceState struct {
	planning.Resource
	version      int64
	contact      string
	durationOnly bool
	loads        []planning.Load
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
	// Earlier catalogs and sections without a mode support both scheduling
	// and long-running work. A person in a WIP-only section cannot be booked.
	durationOnly, category, limit := "FALSE", "", "r."+attr("wipLimit")
	if _, ok := t.defs.Objects["ResourceSection"].Fields["requiresPresence"]; ok {
		category = " LEFT JOIN " + objectTable("ResourceSection") + " s ON " +
			activeKeyPredicate("ResourceSection", "s") + "s.id=r." + attr("sectionId")
		durationOnly = "r." + attr("kind") + "='person' AND s." + attr("requiresPresence") + " IS FALSE"
		if _, ok := t.defs.Objects["ResourceSection"].Fields["wipLimit"]; ok {
			limit += ",s." + attr("wipLimit")
		}
	}
	stmt := fmt.Sprintf(`SELECT r.id::text,l.version,r.%s,coalesce(%s,0),r.%s,r.%s,
     coalesce(r.%s::text,''),coalesce(u.%s,''),%s
 FROM %s r JOIN %s l ON l.id=r.id LEFT JOIN %s u ON u.id=r.%s%s
 WHERE l.deleted_at IS NULL AND r.id=ANY($1::text[]::uuid[]) ORDER BY r.id`,
		attr("capacity"), limit, attr("timeZone"), attr("kind"), attr("contactId"),
		attr("userType"), durationOnly, objectTable("PlanningResource"), lifecycle, objectTable("User"), attr("contactId"), category)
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
	_, err = pgx.ForEachRow(rows, []any{&id, &state.version, &state.Capacity, &state.WIPLimit, &state.TimeZone, &kind, &state.contact, &userType, &state.durationOnly}, func() error {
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
		if state.durationOnly && len(state.loads) > 0 {
			return records.ErrConflict
		}
		if err = state.Check(state.loads); err != nil {
			return err
		}
	}
	presence, err := t.presenceLoads(states, period, true)
	if err != nil {
		return err
	}
	for _, loads := range presence {
		if err = personCalendar().Check(loads); err != nil {
			return err
		}
	}
	return nil
}

// Working hours, quantity and concurrency belong to each role. A human
// user can attend only one physical session, even across different roles.
func personCalendar() planning.Resource {
	return planning.Resource{Capacity: 1, TimeZone: "UTC"}
}

func (t *recordTx) presenceLoads(states map[string]*resourceState, period *planning.Interval, lock bool) (map[string][]planning.Load, error) {
	users := make(map[string][]planning.Load)
	for _, state := range states {
		if state.contact != "" {
			users[state.contact] = nil
		}
	}
	if len(users) == 0 {
		return nil, nil
	}
	// Serialize writers that selected disjoint roles of the same person.
	// Serializable retries protect against a snapshot predating a lock wait.
	people := "SELECT id FROM " + objectTable("User") + " WHERE id=ANY($1::text[]::uuid[])"
	if lock {
		people += " ORDER BY id FOR NO KEY UPDATE"
	}
	args := []any{sortedKeys(users)}
	where := ""
	if period != nil {
		where = " AND o." + attr("start") + "<$2 AND o." + attr("end") + ">$3"
		args = append(args, period.End, period.Start)
	}
	// Keep gaps between partial allocations. Overlapping roles within one
	// booking count once. Hidden sessions block time without exposing IDs.
	query := fmt.Sprintf(`WITH people AS MATERIALIZED (%s), sessions AS (
 SELECT p.id,range_agg(tstzrange(o.%s,o.%s,'[)')) AS spans
 FROM people p JOIN %s r ON r.%s=p.id JOIN %s o ON o.%s=r.id
 WHERE %s %s r.%s='person' %s GROUP BY p.id,o.%s)
 SELECT s.id::text,lower(span),upper(span) FROM sessions s CROSS JOIN LATERAL unnest(s.spans) AS span`,
		people, attr("start"), attr("end"), objectTable("PlanningResource"), attr("contactId"),
		objectTable("Occupancy"), attr("resourceId"), activeKeyPredicate("PlanningResource", "r"), activeKeyPredicate("Occupancy", "o"),
		attr("kind"), where, attr("bookingId"))
	rows, err := t.Query(t.ctx, query, args...)
	if err != nil {
		return nil, err
	}
	var id string
	load := planning.Load{Quantity: 1}
	_, err = pgx.ForEachRow(rows, []any{&id, &load.Start, &load.End}, func() error {
		users[id] = append(users[id], load)
		return nil
	})
	return users, err
}
