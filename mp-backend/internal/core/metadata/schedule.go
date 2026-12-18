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
	setting, role string
	field         *string
}

func (s *RecordSchedule) bindings() []scheduleBinding {
	return []scheduleBinding{
		{"scheduleStartField", "start", &s.Start},
		{"scheduleEndField", "end", &s.End},
		{"scheduleDurationField", "duration", &s.Duration},
		{"scheduleAllDayField", "allDay", &s.AllDay},
		{"taskDeadlineField", "deadline", &s.Deadline},
	}
}

func (c *Catalog) TaskSchedule(object string) RecordSchedule {
	o := c.definitions.Objects[object]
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
func (c *Catalog) scheduleRoles(object string) map[string]string {
	s := c.TaskSchedule(object)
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

func scheduleCandidate(setting string, f Field) bool {
	return ScheduleFieldType(setting, f.Type) && string(f.Settings["archived"]) != "true" && string(f.Settings["deleted"]) != "true" && !f.IsCredential()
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
		if json.Unmarshal(raw, &field) != nil || used[field] || !scheduleCandidate(key, o.Fields[field]) ||
			key == "scheduleEndField" && o.Fields[field].Type != start ||
			(key == "scheduleDurationField" || key == "scheduleAllDayField") && start != "datetime" {
			return AtSourcePath("/settings/"+key, InvalidSetting("invalid_schedule_field", nil, fmt.Errorf("%s must name a distinct, compatible active schedule field", key)))
		}
		used[field] = true
		if key == "scheduleStartField" {
			start = o.Fields[field].Type
		}
	}
	return nil
}
