package metadata

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"

	"mpcrm/internal/core/fieldtypes"
)

// Common object settings are available before the first field exists. Other
// factory-defined settings retain their own values and manager protections.
var baseObjectSettings = map[string]SettingDefinition{
	"objectType":            {Kind: "text", Choices: []string{string(BasicObject), string(ContactObject), string(CatalogObject)}},
	"openCard":              {Kind: "text", Choices: []string{"panel", "dialog"}},
	"createCard":            {Kind: "text", Choices: []string{"panel", "dialog"}},
	"openRelatedCard":       {Kind: "text", Choices: []string{"panel", "dialog"}},
	"createRelatedCard":     {Kind: "text", Choices: []string{"panel", "dialog"}},
	"openCalendarCard":      {Kind: "text", Choices: []string{"panel", "dialog"}},
	"createCalendarCard":    {Kind: "text", Choices: []string{"panel", "dialog"}},
	"openBoardCard":         {Kind: "text", Choices: []string{"panel", "dialog"}},
	"createBoardCard":       {Kind: "text", Choices: []string{"panel", "dialog"}},
	"assigneeEnabled":       {Kind: "boolean"},
	"teamEnabled":           {Kind: "boolean"},
	"contactEnabled":        {Kind: "boolean"},
	"contactsEnabled":       {Kind: "boolean"},
	"contactTargets":        {Kind: "textList"},
	"groupEnabled":          {Kind: "boolean"},
	"tasksEnabled":          {Kind: "boolean"},
	"historyEnabled":        {Kind: "boolean"},
	"priorityEnabled":       {Kind: "boolean"},
	"priorityField":         {Kind: "text"},
	"bookingEnabled":        {Kind: "boolean"},
	"calendarEnabled":       {Kind: "boolean"},
	"kanbanEnabled":         {Kind: "boolean"},
	"kanbanColumns":         {Kind: "kanbanColumns"},
	"kanbanField":           {Kind: "text"},
	"kanbanColorColumns":    {Kind: "boolean"},
	"kanbanCreateInOptions": {Kind: "textList"},
	"kanbanTotalField":      {Kind: "text"},
	"kanbanTotalOperation":  {Kind: "text", Choices: []string{"sum", "avg", "min", "max", "count"}},
	"scheduleStartField":    {Kind: "text"},
	"scheduleEndField":      {Kind: "text"},
	"scheduleDurationField": {Kind: "text"},
	"scheduleAllDayField":   {Kind: "text"},
	"taskDeadlineField":     {Kind: "text"},
	"archived":              {Kind: "boolean"},
	"deleted":               {Kind: "boolean"},

	"indexes":             {Kind: "indexes"},
	"pipeline":            {Kind: "pipeline"},
	"label":               {Kind: "text"},
	"pluralLabel":         {Kind: "text"},
	"translations":        {Kind: "translations"},
	"icon":                {Kind: "text"},
	"color":               {Kind: "text"},
	"showNavigation":      {Kind: "boolean"},
	"allowCreateManual":   {Kind: "boolean"},
	"allowCreateRelation": {Kind: "boolean"},
	"preventDeleteWhen":   {Kind: "conditions"},
	"description":         {Kind: "text"},
	"titleField":          {Kind: "text"},
	"searchFields":        {Kind: "textList"},
	"implicitName":        {Kind: "boolean"},
}

func validateObjectSetting(key string, value any) error {
	if err := validateSetting(baseObjectSettings, key, value); err != nil {
		return err
	}
	text, _ := value.(string)
	switch key {
	case "icon":
		if text == "" || !fieldtypes.ValidOptionIcon(text) {
			return InvalidSetting("invalid_icon", nil, fmt.Errorf("expected a lowercase icon key"))
		}
	case "color":
		if text == "" || !fieldtypes.ValidOptionColor(text) {
			return InvalidSetting("invalid_color", nil, fmt.Errorf("expected a palette name or a six-digit RGB color"))
		}
	}
	return nil
}

// An object title uses a live scalar text field from that same object. The
// legacy object definition supports these four text or contact types. A
// credential, collection or derived attribute must never supply a title.
func canTitleObject(f Field, types map[string]FieldType) bool {
	switch f.Type {
	case "short_text", "long_text", "email", "phone":
	default:
		return false
	}
	ft := types[f.Type]
	if f.IsCredential() || string(f.Settings["archived"]) == "true" || string(f.Settings["deleted"]) == "true" || ft.Collection || ft.Relation != "" || len(ft.Attributes) != 1 {
		return false
	}
	a := ft.Attributes[0]
	return a.Kind == "text" && a.Storage == "column" && a.Suffix == ""
}

// Install the ordinary title field during compilation so authoring, direct file
// publication and restart see the same definition. A compatible name field
// defaults to required, but callers can explicitly opt out before publication.
func installTitle(o *Object, types map[string]FieldType) {
	if _, available := types["short_text"]; !available {
		return
	}
	if o.Fields == nil {
		o.Fields = map[string]Field{}
	}
	f, exists := o.Fields["name"]
	if !exists {
		// Historically even objects with an explicit title received a name
		// column. Only new definitions that opt out can omit that column.
		if string(o.Settings["implicitName"]) == "false" {
			return
		}
		f = Field{Type: "short_text"}
	}
	if f.Type == "short_text" && canTitleObject(f, types) && types["short_text"].Settings["required"].Kind == "boolean" {
		if _, explicit := f.Settings["required"]; !explicit {
			if f.Settings == nil {
				f.Settings = map[string]json.RawMessage{}
			}
			f.Settings["required"] = json.RawMessage("true")
		}
	}
	o.Fields["name"] = f
	if _, chosen := o.Settings["titleField"]; chosen || !canTitleObject(f, types) {
		return
	}
	if o.Settings == nil {
		o.Settings = map[string]json.RawMessage{}
	}
	o.Settings["titleField"] = json.RawMessage(`"name"`)
}

// TitleField returns the compiled title, including the default installed for
// compatible name fields. A schema may expose it only if the field is readable.
func (c *Catalog) TitleField(object string) string {
	var field string
	if json.Unmarshal(c.definitions.Objects[object].Settings["titleField"], &field) != nil {
		return ""
	}
	return field
}

type Translation struct {
	Label       string            `json:"label,omitempty"`
	PluralLabel string            `json:"pluralLabel,omitempty"`
	Fields      map[string]string `json:"fields,omitempty"`
}

// Only the schema handler may forward field captions, after checking the
// projection of the current principal. Catalog responses use object text alone.
func (c *Catalog) Translations(object string) map[string]Translation {
	raw := c.definitions.Objects[object].Settings["translations"]
	var messages map[string]Translation
	if len(raw) == 0 || !c.ObjectSetting(object, "/settings/translations").Visible || json.Unmarshal(raw, &messages) != nil {
		return nil
	}
	for locale, text := range messages {
		if !c.ObjectSetting(object, "/settings/label").Visible {
			text.Label = ""
		}
		if !c.ObjectSetting(object, "/settings/pluralLabel").Visible {
			text.PluralLabel = ""
		}
		for field := range text.Fields {
			if !c.translatable(object, field) {
				delete(text.Fields, field)
			}
		}
		messages[locale] = text
	}
	return messages
}

func (c *Catalog) translatable(object, field string) bool {
	return c.FieldSetting(object, field, "/key").Visible && c.FieldSetting(object, field, "/settings/label").Visible
}

func validateObjectTitle(o Object, types map[string]FieldType) error {
	if translations := o.Settings["translations"]; len(translations) > 0 {
		var messages map[string]Translation
		if err := json.Unmarshal(translations, &messages); err != nil {
			return err
		}
		for locale, text := range messages {
			for field := range text.Fields {
				if _, ok := o.Fields[field]; !ok {
					return AtSourcePath("/settings/translations/"+locale+"/fields/"+escapePointer(field), InvalidSetting("invalid_field", nil, fmt.Errorf("%w: translated field %q is undefined", ambiguousSource, field)))
				}
			}
		}
	}
	raw, ok := o.Settings["titleField"]
	if !ok {
		if string(o.Settings["implicitName"]) == "false" {
			return AtSourcePath("/settings/titleField", InvalidSetting("invalid_title_field", nil,
				fmt.Errorf("%w: a custom initial title must refer to a field", ambiguousSource)))
		}
		return nil
	}
	var key string
	if err := json.Unmarshal(raw, &key); err != nil {
		return err
	}
	f, found := o.Fields[key]
	if !found || !canTitleObject(f, types) {
		return AtSourcePath("/settings/titleField", InvalidSetting("invalid_title_field", nil,
			fmt.Errorf("%w: titleField %q must name an active scalar text field of the object", ambiguousSource, key)))
	}
	return nil
}

// AvailableObjectSettings describes the basic properties visible through the
// manager, even when unset. Title candidates are limited to listed field keys.
func (c *Catalog) AvailableObjectSettings(object string) (map[string]SettingDescription, bool) {
	o, ok := c.definitions.Objects[object]
	if !ok || !c.ObjectAccess(object).Visible {
		return nil, false
	}
	out := map[string]SettingDescription{}
	for name, decl := range baseObjectSettings {
		if !c.ObjectSetting(object, "/settings/"+name).Visible {
			continue
		}
		if name == "objectType" && !c.InstanceObject(object) {
			decl.Choices = []string{string(c.ObjectType(object))}
		}
		if name == "contactTargets" {
			for _, key := range c.RelationTargetCandidates() {
				if c.ObjectType(key) == ContactObject && c.ObjectAccess(key).Visible {
					decl.Choices = append(decl.Choices, key)
				}
			}
		}
		if objectFieldSetting(name) || name == "searchFields" {
			for _, key := range slices.Sorted(maps.Keys(o.Fields)) {
				if c.listedFieldAccess(object, key).Visible && c.canBindObjectField(object, name, key, "") {
					decl.Choices = append(decl.Choices, key)
				}
			}
		}
		desc := SettingDescription{SettingDefinition: decl}
		if s, err := declaredSettingShape(decl); err == nil {
			shape := s.clone()
			if name == "indexes" {
				var choices []string
				for _, key := range slices.Sorted(maps.Keys(o.Fields)) {
					if uniqueMemberColumns(o, c.definitions.FieldTypes, key) > 0 && c.FieldAccess(object, key).Visible && c.FieldSetting(object, key, "/key").Visible {
						choices = append(choices, key)
					}
				}
				single, group := shape.Properties["fields"].Items.Properties, shape.Properties["groups"].Items.Properties
				field := single["field"]
				field.Choices = choices
				single["field"] = field
				group["fields"].Items.Choices = slices.Clone(choices)
			}
			desc.Shape = &shape
		}
		out[name] = desc
	}
	return out, true
}

func (c *Catalog) DeleteConditions(object string) json.RawMessage {
	return slices.Clone(c.definitions.Objects[object].Settings["preventDeleteWhen"])
}
