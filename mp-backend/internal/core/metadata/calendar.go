package metadata

// Bindings from the accepted document are authoritative. Only the switch is
// authored, including when a second save predates the first server refresh.
func (c *Catalog) applyCalendarSwitch(name string, doc document, hasValues func(object, field string) (bool, error)) (bool, error) {
	settings, _ := doc["settings"].(document)
	prior := c.definitions.Objects[name]
	schedule := c.TaskSchedule(name)
	for _, b := range schedule.bindings() {
		if supplied, ok := settings[b.setting]; ok && (supplied != *b.field || *b.field == "") {
			return false, reservedFieldError(b.key)
		}
	}
	enabled, explicit := settings["calendarEnabled"].(bool)
	if _, present := settings["calendarEnabled"]; present && !explicit {
		return false, AtSourcePath("/settings/calendarEnabled", validateObjectSetting("calendarEnabled", settings["calendarEnabled"]))
	}
	tasks := settings["tasksEnabled"] == true
	if !explicit && !tasks && prior.Settings["calendarEnabled"] == nil && schedule == (RecordSchedule{}) {
		return false, nil
	}
	if c.HasRecordObject(name) && !c.ObjectSetting(name, "/settings/calendarEnabled").Editable {
		return false, ErrChangeForbidden
	}
	settings, err := checkedChildDocument(doc, "settings")
	if err != nil {
		return false, err
	}
	// A rename must not extend an older partial schedule into additional
	// synchronized Task fields. Only enabling a feature creates new bindings.
	activate := (!c.TasksEnabled(name) && tasks) || (enabled && string(prior.Settings["calendarEnabled"]) != "true")
	if !explicit {
		enabled = !prior.calendarDisabled()
	}
	enabled = tasks || enabled
	if explicit || activate || prior.Settings["calendarEnabled"] != nil {
		settings["calendarEnabled"] = enabled
	}
	for _, b := range schedule.bindings() {
		if field := *b.field; field != "" {
			settings[b.setting] = field
			if err := c.keepCalendarField(name, field, doc, settings, enabled, hasValues); err != nil {
				return false, err
			}
			continue
		}
		if !activate {
			continue
		}
		// A legacy date-only interval already covers entire civil days.
		if schedule.DateOnly {
			switch b.role {
			case "duration", "allDay":
				continue
			case "end":
				b.typ = "date"
			}
		}
		if err := c.createStandardField(name, doc, settings, b.key, b.typ, b.label, b.russian); err != nil {
			return false, err
		}
		settings[b.setting] = b.key
	}
	return true, nil
}

func (c *Catalog) keepCalendarField(name, field string, doc, settings document, enabled bool, hasValues func(object, field string) (bool, error)) error {
	prior := c.definitions.Objects[name]
	old := prior.Fields[field]
	fields, _ := doc["fields"].(document)
	if body, supplied := fields[field].(document); supplied && body["type"] != old.Type {
		return reservedFieldError(field)
	}
	values, err := c.retainStandardField(name, field, doc, settings)
	if err != nil {
		return err
	}
	if values["deleted"] == true {
		return ErrChangeForbidden
	}
	hidden := string(old.Settings["hidden"]) == "true"
	delete(values, "archived")
	delete(values, "hidden")
	if enabled {
		// An existing active calendar may already have a hidden component.
		if hidden && !prior.calendarDisabled() {
			values["hidden"] = true
		}
		return nil
	}
	if !prior.calendarDisabled() || !hidden && !old.Inactive() {
		hidden, err = hasValues(name, field)
		if err != nil {
			return err
		}
	}
	if hidden {
		values["hidden"] = true
	} else {
		values["archived"] = true
	}
	return nil
}
