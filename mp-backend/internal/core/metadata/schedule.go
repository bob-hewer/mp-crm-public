package metadata

import (
	"encoding/json"
	"fmt"
	"slices"
)

// Schedule fields live on the business record even when it has no task or
// pipeline. Only a complete binding participates in root task synchronization.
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

func (c *Catalog) TaskSchedule(object string) RecordSchedule {
	o := c.definitions.Objects[object]
	var s RecordSchedule
	for key, dst := range map[string]*string{"scheduleStartField": &s.Start, "scheduleEndField": &s.End, "scheduleDurationField": &s.Duration, "scheduleAllDayField": &s.AllDay, "taskDeadlineField": &s.Deadline} {
		if raw := o.Settings[key]; raw != nil {
			_ = json.Unmarshal(raw, dst)
		}
	}
	s.DateOnly = o.Fields[s.Start].Type == "date"
	return s
}

// ScheduleFieldType checks the scalar role before publishing an object.
func ScheduleFieldType(setting, typ string) bool { return slices.Contains(scheduleTypes[setting], typ) }

func scheduleCandidate(setting string, f Field) bool {
	return ScheduleFieldType(setting, f.Type) && string(f.Settings["archived"]) != "true" && string(f.Settings["deleted"]) != "true" && !f.IsCredential()
}

func validateSchedule(o Object) error {
	var start string
	used := map[string]bool{}
	for _, key := range []string{"scheduleStartField", "scheduleEndField", "scheduleDurationField", "scheduleAllDayField", "taskDeadlineField"} {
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
