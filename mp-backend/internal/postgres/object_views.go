package postgres

import (
	"encoding/json"

	"mpcrm/internal/core/records"
)

func (t *recordTx) describeObjectViews(view *records.RecordSchema) {
	object := view.Object
	settings := t.defs.Objects[object].Settings
	visible := func(name string) bool {
		return t.cat.ObjectSetting(object, "/settings/"+name).Visible
	}
	flag := func(name string, force bool) *bool {
		if !force && (settings[name] == nil || !visible(name)) {
			return nil
		}
		value := force || string(settings[name]) == "true"
		return &value
	}
	field := func(name string) string {
		var key string
		if raw := settings[name]; raw != nil && visible(name) && json.Unmarshal(raw, &key) == nil {
			if _, ok := view.Fields[key]; ok {
				return key
			}
		}
		return ""
	}
	v := records.ViewDefaults{
		HistoryEnabled:     flag("historyEnabled", false),
		PriorityEnabled:    flag("priorityEnabled", false),
		CalendarEnabled:    flag("calendarEnabled", t.cat.TasksEnabled(object)),
		KanbanEnabled:      flag("kanbanEnabled", len(view.Pipelines) != 0),
		KanbanColorColumns: flag("kanbanColorColumns", false),
		KanbanField:        field("kanbanField"),
		ScheduleStartField: field("scheduleStartField"),
	}
	if key := field("priorityField"); v.PriorityEnabled != nil && key != "" && key == t.cat.PriorityField(object) {
		v.PriorityField = key
	}
	if v.ScheduleStartField != "" {
		v.ScheduleEndField = field("scheduleEndField")
		v.ScheduleAllDayField = field("scheduleAllDayField")
		v.ScheduleDurationField = field("scheduleDurationField")
	}
	if len(view.Pipelines) != 0 {
		v.KanbanField = view.Pipelines[0].Field
	}
	// A choice key is scoped to its own catalog. Never forward another
	// field's restrictions when the pipeline overrides the grouping.
	if raw := settings["kanbanCreateInOptions"]; raw != nil && v.KanbanField == field("kanbanField") &&
		view.Fields[v.KanbanField].Settings["options"] != nil && visible("kanbanCreateInOptions") {
		_ = json.Unmarshal(raw, &v.KanbanCreateInOptions)
	}
	if total := field("kanbanTotalField"); total != "" && visible("kanbanTotalOperation") {
		v.KanbanTotalField = total
		_ = json.Unmarshal(settings["kanbanTotalOperation"], &v.KanbanTotalOperation)
	}
	if v.HistoryEnabled != nil || v.PriorityEnabled != nil || v.CalendarEnabled != nil || v.ScheduleStartField != "" || v.KanbanEnabled != nil ||
		v.KanbanField != "" || v.KanbanColorColumns != nil || v.KanbanTotalField != "" {
		view.Views = &v
	}
}
