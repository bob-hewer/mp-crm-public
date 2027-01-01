package transfer

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/tasks"
)

// TaskTimer is the cursor for a live scheduled series. The record's own
// version, not the legacy job revision, fences newly scheduled work.
type TaskTimer struct {
	Actor, Series string
	Ordinal       int64
	Anchor        time.Time
}

func (p *RestorePlan) prepareTaskCollaboration(rows map[string]any) error {
	data, err := sectionRows(p.Sections, "collaboration")
	if err != nil {
		return SectionError("legacy_collaboration")
	}
	p.TaskTimers = map[string]TaskTimer{}
	series := map[string]bool{}
	crmLists := map[string]bool{}
	for key, raw := range data {
		table, _, _ := strings.Cut(key, "/")
		row, _ := raw.(map[string]any)
		id := stringValue(row, "task_id")
		task := rows[id]
		switch table {
		case "mp_board_booking_session":
			if p.Sections["records:Booking"] == nil {
				return SectionError("legacy_planning")
			}
		case "mp_task_list_location":
			if task == nil {
				return SectionError("legacy_collaboration")
			}
			list, ok := singleResourceLink(task, "lists")
			crm, kind := stringValue(row, "crm_id"), stringValue(row, "kind")
			if (kind == "crm") != (crm != "") || crm != "" && !metadata.ValidObjectKey(crm) {
				return SectionError("legacy_collaboration")
			}
			values := property(task, "values")
			if values == nil || values["importedLocation"] != nil || values["importedLocationObject"] != nil {
				return SectionError("legacy_collaboration")
			}
			values["importedLocation"] = kind
			if crm != "" {
				values["importedLocationObject"] = crm
			}
			switch kind {
			case "list":
				if !ok || list == "" {
					p.WarnAt("legacy_task_location", WarningLocation{Object: "Task", Section: "task", Setting: kind})
				}
			case "crm":
				if _, checked := crmLists[crm]; !checked {
					entity, err := sectionRows(p.Sections, "entity:"+crm)
					if err != nil {
						return SectionError("legacy_definition")
					}
					crmLists[crm] = !factoryObject(crm) && property(entity, "ui")["tasksEnabled"] == true
				}
				if !crmLists[crm] {
					p.WarnAt("legacy_task_location", WarningLocation{Object: "Task", Section: "task", Setting: kind})
				}
			case "inbox":
				// The current inbox follows the assignee and open status.
				p.WarnAt("legacy_task_location", WarningLocation{Object: "Task", Section: "task", Setting: kind})
			default:
				return SectionError("legacy_collaboration")
			}
		case "mp_task_reminder":
			if task == nil {
				return SectionError("legacy_collaboration")
			}
			if err := p.taskReminder(task, row); err != nil {
				return err
			}
		case "mp_task_repeat_occurrence":
			if task == nil {
				return SectionError("legacy_collaboration")
			}
			if err := p.taskOccurrence(task, row, series); err != nil {
				return err
			}
		}
	}
	return nil
}

func (p *RestorePlan) taskReminder(task any, row map[string]any) error {
	rules, ok := row["rules"].([]any)
	recipient := stringValue(row, "recipient")
	assignee, valid := singleResourceLink(task, "assignee")
	if !ok || !valid || !records.ValidID(recipient) {
		return SectionError("legacy_collaboration")
	}
	if len(rules) == 0 {
		return nil
	}
	values := property(task, "values")
	if recipient != assignee || values["reminderMinutes"] != nil || values["reminderOffsets"] != nil {
		p.Warn("legacy_task_reminder")
		return nil
	}
	// Only relative alarms with the same anchor keep their meaning.
	anchor := ""
	switch {
	case values["startAt"] != nil:
		anchor = "before_start"
	case values["dueAt"] != nil:
		anchor = "before_deadline"
	case values["scheduledEndAt"] != nil:
		anchor = "before_end"
	}
	seen := make(map[int64]bool)
	var offsets []any
	for _, raw := range rules {
		rule, _ := raw.(map[string]any)
		if anchor == "" || rule["kind"] != anchor {
			p.Warn("legacy_task_reminder")
			continue
		}
		number, ok := rule["minutes"].(json.Number)
		minutes, err := number.Int64()
		if !ok || err != nil || minutes < 0 || minutes > 43200 {
			return SectionError("legacy_collaboration")
		}
		if seen[minutes] {
			continue
		}
		if len(seen) == 0 {
			values["reminderMinutes"] = number
		} else {
			offsets = append(offsets, strconv.FormatInt(minutes, 10))
		}
		seen[minutes] = true
	}
	if len(offsets) > 0 {
		values["reminderOffsets"] = offsets
	}
	return nil
}

func (p *RestorePlan) taskOccurrence(task any, row map[string]any, series map[string]bool) error {
	var src struct {
		Task     string     `json:"task_id"`
		Series   string     `json:"series_id"`
		Actor    string     `json:"actor_id"`
		Anchor   *time.Time `json:"anchor_at"`
		Slot     *time.Time `json:"slot_at"`
		Position int64
		Active   *bool
		Rule     struct {
			Mode, Unit, TimeZone, Until string
			Interval, MonthPosition     int
			Weekdays                    []int
		}
	}
	bad := SectionError("legacy_collaboration")
	if json.Unmarshal(entityJSON(row), &src) != nil || src.Active == nil || !records.ValidID(src.Series) || !records.ValidID(src.Actor) || src.Position < 1 {
		return bad
	}
	if !*src.Active {
		p.Warn("legacy_task_repeat_history")
		return nil
	}
	values := property(task, "values")
	r := src.Rule
	if r.Mode != "scheduled" || r.Interval > 365 || property(task, "identity")["deleted_at"] != nil {
		p.Warn("legacy_task_repeat")
		return nil
	}
	due, err := time.Parse(time.RFC3339Nano, stringValue(values, "dueAt"))
	if err != nil || src.Anchor == nil || src.Slot == nil || !src.Slot.Equal(due) || r.Interval < 1 || series[src.Series] || p.TaskTimers[src.Task].Actor != "" {
		return bad
	}
	series[src.Series] = true
	if values["startAt"] != nil {
		start, err := time.Parse(time.RFC3339Nano, stringValue(values, "startAt"))
		if err != nil {
			return bad
		}
		if !start.Equal(due) {
			p.Warn("legacy_task_repeat")
			return nil
		}
	}
	zone, err := time.LoadLocation(r.TimeZone)
	if err != nil || r.TimeZone == "Local" || r.TimeZone == "" {
		p.Warn("legacy_task_repeat")
		return nil
	}
	repeat := tasks.Repeat{Unit: r.Unit, Every: r.Interval, Zone: r.TimeZone, Nth: r.MonthPosition}
	names := []string{"mon", "tue", "wed", "thu", "fri", "sat", "sun"}
	if repeat.Nth != 0 {
		if len(r.Weekdays) > 0 {
			return bad
		}
		repeat.Weekdays = []string{names[(int(src.Anchor.In(zone).Weekday())+6)%7]}
	}
	for _, day := range r.Weekdays {
		if day < 0 || day >= len(names) {
			return bad
		}
		repeat.Weekdays = append(repeat.Weekdays, names[day])
	}
	if r.Until != "" {
		stop, err := time.ParseInLocation(time.DateOnly, r.Until, zone)
		if err != nil {
			return bad
		}
		end := stop.AddDate(0, 0, 1).Add(-time.Microsecond).UTC()
		if due.After(end) {
			return bad
		}
		repeat.Until = &end
	}
	if _, err := repeat.Next(*src.Anchor, due); err != nil {
		return bad
	}
	for _, key := range []string{"repeat", "repeatEvery", "repeatZone", "repeatWeekdays", "repeatNth", "repeatUntil", "afterCompletion"} {
		if values[key] != nil {
			return bad
		}
	}
	values["repeat"], values["repeatEvery"], values["repeatZone"] = repeat.Unit, repeat.Every, repeat.Zone
	if repeat.Nth != 0 {
		values["repeatNth"] = repeat.Nth
	}
	if len(repeat.Weekdays) > 0 {
		values["repeatWeekdays"] = repeat.Weekdays
	}
	if repeat.Until != nil {
		values["repeatUntil"] = repeat.Until.Format(time.RFC3339Nano)
	}
	p.TaskTimers[src.Task] = TaskTimer{Actor: src.Actor, Series: src.Series, Ordinal: src.Position - 1, Anchor: *src.Anchor}
	// The old worker produced the successor when the current slot arrived.
	// The Go worker materializes it when the successor itself becomes due.
	p.Warn("legacy_task_repeat_timing")
	return nil
}
