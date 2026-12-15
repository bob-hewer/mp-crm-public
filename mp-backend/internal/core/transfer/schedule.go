package transfer

import (
	"strings"

	"mpcrm/internal/core/metadata"
)

var scheduleRoles = map[string]string{
	"startField": "scheduleStartField", "endField": "scheduleEndField", "allDayField": "scheduleAllDayField", "durationField": "scheduleDurationField",
}

// Calendar layout options do not control the task schedule. Reject the
// complete schedule when a driver is unavailable instead of synchronizing
// a start while silently losing the matching end. Deadlines are independent.
func adaptScheduleSetting(doc, ui map[string]any, setting string, loc *WarningLocation) bool {
	fields := property(doc, "fields")
	valid := func(key, field string) bool {
		info := property(fields, field)
		return info["deleted"] != true && info["archived"] != true && metadata.ScheduleFieldType(key, stringValue(info, "type"))
	}
	if setting == "taskDeadlineField" {
		loc.Field = stringValue(ui, setting)
		return valid(setting, loc.Field)
	}
	schedule := property(ui, "schedule")
	mapping := property(schedule, "mapping")
	loc.Field = stringValue(mapping, "startField")
	if schedule["archived"] == true {
		loc.Setting = "schedule.archived"
		return false
	}
	if loc.Field == "" || mapping["enabled"] == false {
		return false
	}
	startType := stringValue(property(fields, loc.Field), "type")
	seen := map[string]bool{stringValue(ui, "taskDeadlineField"): true}
	for _, role := range []string{"startField", "endField", "allDayField", "durationField"} {
		field := stringValue(mapping, role)
		if field == "" && mapping[role] == nil {
			continue
		}
		if seen[field] || !valid(scheduleRoles[role], field) || role == "endField" && stringValue(property(fields, field), "type") != startType || (role == "durationField" || role == "allDayField") && startType != "datetime" {
			loc.Field = field
			return false
		}
		seen[field] = true
	}
	return true
}

// A board owner's explicit manual switch overrides the object default.
// A nonempty resource selection always enables the source, as in v1.
func (p *RestorePlan) bookingSources() (map[string]bool, error) {
	rows, err := sectionRows(p.Sections, "settings")
	if err != nil {
		return nil, SectionError("legacy_setting")
	}
	out := map[string]bool{}
	// A source that inherits the object default still owns its row.
	// Validate uniqueness independently of which override is visited first.
	seen := map[string]bool{}
	for key, raw := range rows {
		if !strings.HasPrefix(key, "mp_task_board_list/") {
			continue
		}
		row, _ := raw.(map[string]any)
		object := stringValue(row, "crm_owner")
		if object == "" {
			continue
		}
		if seen[object] || object != stringValue(row, "list_id") || !metadata.ValidObjectKey(object) || row["record_owner"] != nil {
			return nil, SectionError("legacy_setting")
		}
		seen[object] = true
		resources, _ := row["resource_ids"].([]any)
		manual, set := property(row, "crm_options")["manualBooking"].(bool)
		if len(resources) > 0 || set {
			out[object] = len(resources) > 0 || manual
		}
	}
	return out, nil
}
