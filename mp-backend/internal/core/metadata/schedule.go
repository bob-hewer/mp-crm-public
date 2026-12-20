package metadata

import (
	"encoding/json"
	"fmt"
	"slices"
)

// Schedule fields belong to the business record independently of tasks and
// pipelines. With tasks enabled, the root shares the configured roles only.
type RecordSchedule struct {
	Start, End, AllDay, Duration, Deadline string
	DateOnly                               bool
}

func (c *Catalog) TasksEnabled(object string) bool {
	return string(c.definitions.Objects[object].Settings["tasksEnabled"]) == "true"
}

func (c *Catalog) BookingEnabled(object string) bool {
	return c.TasksEnabled(object) && string(c.definitions.Objects[object].Settings["bookingEnabled"]) == "true"
}

var scheduleTypes = map[string][]string{
	"scheduleStartField":    {"date", "datetime"},
	"scheduleEndField":      {"date", "datetime"},
	"scheduleDurationField": {"integer", "duration"},
	"scheduleAllDayField":   {"boolean"},
	"taskDeadlineField":     {"datetime", "date"},
}

type scheduleBinding struct {
	setting, role, key, typ, label, russian string
	field                                   *string
}

func (s *RecordSchedule) bindings() []scheduleBinding {
	return []scheduleBinding{
		{"scheduleStartField", "start", "scheduleStart", "datetime", "Start", "Начало", &s.Start},
		{"scheduleEndField", "end", "scheduleEnd", "datetime", "End", "Окончание", &s.End},
		{"scheduleDurationField", "duration", "scheduleDuration", "duration", "Duration", "Длительность", &s.Duration},
		{"scheduleAllDayField", "allDay", "scheduleAllDay", "boolean", "All day", "Весь день", &s.AllDay},
		{"taskDeadlineField", "deadline", "scheduleDeadline", "datetime", "Deadline", "Срок", &s.Deadline},
	}
}

func (c *Catalog) TaskSchedule(object string) RecordSchedule {
	return c.recordFields[object].schedule
}

func (o Object) schedule() RecordSchedule {
	var s RecordSchedule
	for _, binding := range s.bindings() {
		if raw := o.Settings[binding.setting]; raw != nil {
			_ = json.Unmarshal(raw, binding.field)
		}
	}
	s.DateOnly = o.Fields[s.Start].Type == "date"
	return s
}

// Index the public bindings once. Internal synchronization also uses bindings
// whose setting is hidden, but a client must not discover those associations.
func (c *Catalog) scheduleRoles(object string, s RecordSchedule) map[string]string {
	if c.definitions.Objects[object].calendarDisabled() {
		return nil
	}
	var roles map[string]string
	for _, binding := range s.bindings() {
		field := *binding.field
		if object == "Task" {
			field = binding.role
		} else if field == "" || !c.ObjectSetting(object, "/settings/"+binding.setting).Visible {
			continue
		}
		if roles == nil {
			roles = make(map[string]string)
		}
		roles[field] = binding.role
	}
	return roles
}

// ScheduleRole describes a presentation component. Callers must still check
// the field's own use policy and the reader's field and attribute grants.
func (c *Catalog) ScheduleRole(object, field string) string {
	return c.recordFields[object].scheduleRoles[field]
}

// ScheduleFieldType checks the scalar role before publishing an object.
func ScheduleFieldType(setting, typ string) bool { return slices.Contains(scheduleTypes[setting], typ) }

func scheduleCandidate(setting string, f Field, disabled bool) bool {
	return ScheduleFieldType(setting, f.Type) && !f.IsCredential() && string(f.Settings["deleted"]) != "true" &&
		(disabled || string(f.Settings["archived"]) != "true")
}

func (o Object) calendarDisabled() bool {
	return string(o.Settings["calendarEnabled"]) == "false" && string(o.Settings["tasksEnabled"]) != "true"
}

func validateSchedule(o Object) error {
	var start string
	used := map[string]bool{}
	var s RecordSchedule
	for _, binding := range s.bindings() {
		key := binding.setting
		raw := o.Settings[key]
		if raw == nil {
			continue
		}
		var field string
		if json.Unmarshal(raw, &field) != nil || used[field] || !scheduleCandidate(key, o.Fields[field], o.calendarDisabled()) ||
			key == "scheduleEndField" && o.Fields[field].Type != start ||
			(key == "scheduleDurationField" || key == "scheduleAllDayField") && start != "datetime" {
			return AtSourcePath("/settings/"+key, InvalidSetting("invalid_schedule_field", nil, fmt.Errorf("%s must name a distinct, compatible schedule field", key)))
		}
		used[field] = true
		if key == "scheduleStartField" {
			start = o.Fields[field].Type
		}
	}
	return nil
}
