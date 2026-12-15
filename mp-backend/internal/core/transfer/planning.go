package transfer

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gofrs/uuid/v5"

	"mpcrm/internal/core/planning"
	"mpcrm/internal/core/records"
)

// Resolve both sides of the v1 Contact link before removing the source
// administrator. The regular identity remapper then binds their new User ID.
// No account is inferred from a name, phone number or other display value.
func PreparePlanning(plan *RestorePlan) error {
	objects := []string{"Performer", "PlanningResource", "ResourceSection", "Booking", "Occupancy"}
	if !slices.ContainsFunc(objects, func(name string) bool { return plan.Sections["records:"+name] != nil }) {
		return nil
	}
	entries := map[string]map[string]any{}
	for _, object := range append(objects, "ResourceWorkingHours", "User", "Task") {
		rows, err := sectionRows(plan.Sections, "records:"+object)
		if err != nil {
			return SectionError("legacy_planning")
		}
		for id, row := range rows {
			if !records.ValidID(id) || property(row, "identity")["id"] != id || property(row, "values")["record_id"] != id || property(row, "relations") == nil {
				return SectionError("legacy_planning")
			}
		}
		entries[object] = rows
	}
	s := archiveSchedule{plan: plan, rows: entries, resources: map[string]planning.Resource{}, people: map[string]string{}, accounts: map[string]string{}}
	if err := s.configuration(); err != nil {
		return err
	}
	if err := s.boardBookings(); err != nil {
		return err
	}
	if err := s.reservations(); err != nil {
		return err
	}
	// Only the in-memory restore plan gains generated rows. The confirmed
	// archive digest and its original list of sections must stay unchanged.
	for object, rows := range entries {
		if object != "Task" && len(rows) > 0 {
			plan.Sections["records:"+object] = entityJSON(rows)
		}
	}
	return nil
}

// An automatically managed v1 session might have no explicit Booking.task
// edge. It can become a native reservation only for the same task interval.
func (s *archiveSchedule) boardBookings() error {
	rows, err := sectionRows(s.plan.Sections, "collaboration")
	if err != nil {
		return SectionError("legacy_collaboration")
	}
	seen := map[string]bool{}
	for key, raw := range rows {
		if !strings.HasPrefix(key, "mp_board_booking_session/") {
			continue
		}
		row, _ := raw.(map[string]any)
		booking, task := stringValue(row, "booking_id"), stringValue(row, "task_id")
		session, target := s.rows["Booking"][booking], s.rows["Task"][task]
		linked, ok := singleResourceLink(session, "task")
		if !ok || linked != "" && linked != task || target == nil || seen[task] {
			return SectionError("legacy_planning")
		}
		seen[task] = true
		period, a := legacyInterval(session)
		interval, b := legacyInterval(target)
		if !a || !b || !period.Start.Equal(interval.Start) || !period.End.Equal(interval.End) {
			return SectionError("legacy_planning")
		}
		if linked == "" {
			delete(property(session, "relations"), "task")
			if err := taskLink(session, "task", task); err != nil {
				return err
			}
		}
	}
	return nil
}

type archiveSchedule struct {
	plan      *RestorePlan
	rows      map[string]map[string]any
	resources map[string]planning.Resource
	people    map[string]string // source User to Performer
	accounts  map[string]string // source Contact to human User
}

func singleResourceLink(row any, field string) (string, bool) {
	edges := property(row, "relations")
	raw, exists := edges[field]
	if !exists {
		return "", edges != nil
	}
	list, ok := raw.([]any)
	if !ok || len(list) > 1 {
		return "", false
	}
	if len(list) == 0 {
		return "", true
	}
	edge, _ := list[0].(map[string]any)
	id := stringValue(edge, "target_id")
	return id, records.ValidID(id) && edge["source_id"] == property(row, "identity")["id"]
}

func (s *archiveSchedule) configuration() error {
	bad := SectionError("legacy_planning")
	for user, row := range s.rows["User"] {
		contact, ok := singleResourceLink(row, "contact")
		if !ok {
			return bad
		}
		if contact == "" {
			continue
		}
		delete(property(row, "relations"), "contact")
		if !slices.Contains([]string{"user", "human"}, stringValue(property(row, "values"), "accountType")) {
			s.plan.Warn("legacy_planning")
			continue
		}
		if s.accounts[contact] != "" {
			return bad
		}
		s.accounts[contact] = user
	}
	kinds := map[string]string{}
	for id, row := range s.rows["ResourceSection"] {
		values := property(row, "values")
		kind := stringValue(values, "kind")
		if !slices.Contains([]string{"person", "equipment", "place"}, kind) {
			return bad
		}
		kinds[id] = kind
		delete(values, "kind")
	}
	for _, object := range []string{"Performer", "PlanningResource"} {
		for id, row := range s.rows[object] {
			section, ok := singleResourceLink(row, "section")
			kind := kinds[section]
			if !ok || kind == "" || (kind == "person") != (object == "Performer") || !records.ValidID(id) {
				return bad
			}
			if _, duplicate := s.resources[id]; duplicate {
				return bad
			}
			values := property(row, "values")
			if values == nil {
				return bad
			}
			values["kind"] = kind
			if object == "Performer" {
				contact, ok := singleResourceLink(row, "contact")
				if !ok {
					return bad
				}
				user := s.accounts[contact]
				delete(property(row, "relations"), "contact")
				if user == "" {
					s.plan.Warn("legacy_planning")
				} else if property(row, "identity")["deleted_at"] == nil {
					// v1 allowed several performer roles for one contact. There is only
					// one active slot per account in Go. Never choose by map iteration.
					if _, exists := s.people[user]; exists {
						s.people[user] = ""
						s.plan.Warn("legacy_planning")
					} else {
						s.people[user] = id
					}
				} else if err := taskLink(row, "contact", user); err != nil {
					return err
				}
			}
			if err := s.calendar(id, row); err != nil {
				return err
			}
		}
	}
	for _, user := range s.accounts {
		id := s.people[user]
		if id == "" {
			s.plan.Warn("legacy_planning")
			continue
		}
		if err := taskLink(s.rows["Performer"][id], "contact", user); err != nil {
			return err
		}
	}
	return nil
}

var weeklyHours = regexp.MustCompile(`^([1-7]) ([0-2][0-9]):([0-5][0-9])-([0-2][0-9]):([0-5][0-9])$`)

func splitWeeklyHours(text string) ([]planning.WorkingHours, bool) {
	groups := weeklyHours.FindStringSubmatch(text)
	if groups == nil {
		return nil, false
	}
	number := func(i int) int { n, _ := strconv.Atoi(groups[i]); return n }
	day, start, end := number(1), number(2)*60+number(3), number(4)*60+number(5)
	if start >= 1440 || end > 1440 || start == end {
		return nil, false
	}
	first := planning.WorkingHours{Weekday: day, StartMinute: start, EndMinute: end}
	if end > start {
		return []planning.WorkingHours{first}, true
	}
	first.EndMinute = 1440
	if end == 0 {
		return []planning.WorkingHours{first}, true
	}
	return []planning.WorkingHours{first, {Weekday: day%7 + 1, EndMinute: end}}, true
}

func (s *archiveSchedule) calendar(id string, row any) error {
	bad := SectionError("legacy_planning")
	values := property(row, "values")
	var legacy struct {
		Capacity       *int64
		WipLimit       *int64
		WorkingHours   []string
		TimeZone       string
		ShowInCalendar *bool
	}
	if json.Unmarshal(entityJSON(values), &legacy) != nil {
		return bad
	}
	calendar := planning.Resource{Capacity: 1, TimeZone: legacy.TimeZone}
	if legacy.Capacity != nil {
		calendar.Capacity = *legacy.Capacity
	}
	if legacy.WipLimit != nil {
		calendar.WIPLimit = *legacy.WipLimit
		// The source counted open tasks, not simultaneous reservations. Zero
		// explicitly blocked assignment there and is not a valid new WIP limit.
		s.plan.Warn("legacy_planning")
		if calendar.WIPLimit == 0 {
			delete(values, "wipLimit")
		}
	}
	if legacy.ShowInCalendar != nil && !*legacy.ShowInCalendar || legacy.ShowInCalendar == nil && values["kind"] == "equipment" {
		s.plan.Warn("legacy_resource_calendar")
	}
	delete(values, "showInCalendar")
	delete(values, "workingHours")
	// Per-resource allowlists have no counterpart in the record ACL. Do
	// not convert a single resource grant to a global permission.
	for _, name := range []string{"allBookingUsers", "allManagers"} {
		if values[name] != nil {
			s.plan.Warn("legacy_permission")
		}
		delete(values, name)
	}
	for _, name := range []string{"bookingUsers", "managers"} {
		links := property(row, "relations")
		if raw, exists := links[name]; exists {
			list, ok := raw.([]any)
			if !ok {
				return bad
			}
			if len(list) > 0 {
				s.plan.Warn("legacy_permission")
			}
			delete(links, name)
		}
	}
	seen := map[planning.WorkingHours]bool{}
	for _, text := range legacy.WorkingHours {
		windows, ok := splitWeeklyHours(text)
		if !ok {
			return bad
		}
		for _, window := range windows {
			if seen[window] {
				continue
			}
			seen[window] = true
			calendar.Hours = append(calendar.Hours, window)
			title := fmt.Sprintf("%d %02d:%02d-%02d:%02d", window.Weekday, window.StartMinute/60, window.StartMinute%60, window.EndMinute/60, window.EndMinute%60)
			key := uuid.NewV5(uuid.NamespaceURL, "mpcrm/working-hours/"+id+"/"+title).String()
			if s.rows["ResourceWorkingHours"][key] != nil {
				return bad
			}
			hour := taskCatalogueRow(key, title)
			cols := property(hour, "values")
			cols["weekday"], cols["startMinute"], cols["endMinute"] = window.Weekday, window.StartMinute, window.EndMinute
			if err := taskLink(hour, "resource", id); err != nil {
				return err
			}
			s.rows["ResourceWorkingHours"][key] = hour
		}
	}
	s.resources[id] = calendar
	return nil
}

func legacyInterval(row any) (planning.Interval, bool) {
	values := property(row, "values")
	start, err1 := time.Parse(time.RFC3339Nano, stringValue(values, "startAt"))
	end, err2 := time.Parse(time.RFC3339Nano, stringValue(values, "scheduledEndAt"))
	interval := planning.Interval{Start: start, End: end}
	return interval, err1 == nil && err2 == nil && interval.Valid()
}

// Every Go allocation belongs to a Booking. A standalone v1 slot keeps
// its identity, while the new parent inherits its interval and lifecycle.
func (s *archiveSchedule) parentBooking(id string, row any, task string) (string, error) {
	key := uuid.NewV5(uuid.NamespaceURL, "mpcrm/standalone-booking/"+id).String()
	if s.rows["Booking"][key] != nil {
		return "", SectionError("legacy_planning")
	}
	values := property(row, "values")
	parent := taskCatalogueRow(key, stringValue(values, "name"))
	parent["identity"] = maps.Clone(property(row, "identity"))
	property(parent, "identity")["id"] = key
	for _, column := range []string{"startAt", "scheduledEndAt"} {
		property(parent, "values")[column] = values[column]
	}
	if task != "" {
		if err := taskLink(parent, "task", task); err != nil {
			return "", err
		}
	}
	delete(property(row, "relations"), "booking")
	if err := taskLink(row, "booking", key); err != nil {
		return "", err
	}
	s.rows["Booking"][key] = parent
	return key, nil
}

func (s *archiveSchedule) reservations() error {
	bad := SectionError("legacy_planning")
	loads := map[string][]planning.Load{}
	full := map[string]map[string]bool{}
	for id, row := range s.rows["Occupancy"] {
		booking, b := singleResourceLink(row, "booking")
		performer, p := singleResourceLink(row, "performer")
		resource, r := singleResourceLink(row, "resource")
		task, t := singleResourceLink(row, "task")
		interval, ok := legacyInterval(row)
		if !ok || !b || !p || !r || !t || (performer == "") == (resource == "") || booking != "" && task != "" {
			return bad
		}
		if performer != "" {
			if s.rows["Performer"][performer] == nil {
				return bad
			}
			resource = performer
		}
		if _, ok := s.resources[resource]; !ok {
			return bad
		}
		if booking == "" {
			var err error
			booking, err = s.parentBooking(id, row, task)
			if err != nil {
				return err
			}
		}
		delete(property(row, "relations"), "task")
		parent := s.rows["Booking"][booking]
		session, ok := legacyInterval(parent)
		if !ok || interval.Start.Before(session.Start) || interval.End.After(session.End) {
			return bad
		}
		if property(row, "identity")["deleted_at"] != nil {
			continue
		}
		if property(parent, "identity")["deleted_at"] != nil {
			return bad
		}
		var quantity int64
		if json.Unmarshal(entityJSON(property(row, "values")["quantity"]), &quantity) != nil {
			return bad
		}
		loads[resource] = append(loads[resource], planning.Load{Interval: interval, Quantity: quantity})
		if full[booking] == nil {
			full[booking] = map[string]bool{}
		}
		if interval.Start.Equal(session.Start) && interval.End.Equal(session.End) {
			full[booking][resource] = true
		}
	}
	for resource, calendar := range s.resources {
		if err := calendar.Check(loads[resource]); err != nil {
			return bad
		}
	}
	for id, row := range s.rows["Booking"] {
		user, u := singleResourceLink(row, "responsible")
		task, t := singleResourceLink(row, "task")
		if !u || !t {
			return bad
		}
		delete(property(row, "relations"), "responsible")
		if user == "" {
			continue
		}
		person := s.people[user]
		assignee, ok := singleResourceLink(s.rows["Task"][task], "assignee")
		if !ok || assignee != user || person == "" || !full[id][person] {
			// A v1 booking could name a responsible user who did not occupy a
			// full resource window. Preserve the booking, never invent a slot.
			s.plan.Warn("legacy_planning")
			continue
		}
		if err := taskLink(row, "performer", person); err != nil {
			return err
		}
	}
	return nil
}
