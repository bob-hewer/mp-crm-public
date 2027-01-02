package schema

import (
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"slices"

	"mpcrm/internal/core/metadata"
)

// CheckTransition runs while holding the migration lock. A storage-equivalent
// rename or a changed relation allowlist is still a change to existing values.
// Interpretation changes need an explicit conversion and are refused here.
func CheckTransition(previous, next []byte) error {
	before, err := metadata.DecodeDefinitions(previous)
	if err != nil {
		return fmt.Errorf("decode applied metadata: %w", err)
	}
	after, err := metadata.DecodeDefinitions(next)
	if err != nil {
		return fmt.Errorf("decode proposed metadata: %w", err)
	}
	if err := checkCatalogTransition(before, after); err != nil {
		return err
	}
	// User's protected inverse is introduced with its factory membership object.
	// Older business objects could use the same name and even the same edge
	// shape. Adopting their existing user links would silently grant authority.
	for _, membership := range []struct{ field, object string }{{"roles", "Role"}, {"groups", "Group"}} {
		was := before.Objects["User"].Relations[membership.field]
		now := after.Objects["User"].Relations[membership.field]
		if _, exists := before.Objects[membership.object]; exists && was.InverseOf == "" && now.InverseOf == "users" {
			return fmt.Errorf("existing %s object conflicts with factory membership and requires an explicit migration", membership.object)
		}
	}
	for key, old := range before.FieldTypes {
		updated, ok := after.FieldTypes[key]
		if !ok || old.Collection != updated.Collection || old.Relation != updated.Relation || !reflect.DeepEqual(old.Attributes, updated.Attributes) {
			return fmt.Errorf("type %s changed its value contract and requires a migration", key)
		}
		for name, setting := range old.Settings {
			next, exists := updated.Settings[name]
			// Publication converts creation switches and reports retired
			// exclusions. Only match their exact historical declarations.
			if !exists && creationDeclaration(key, name, setting, updated) {
				continue
			}
			// The loader converts the retired mode to a persisted-record
			// predicate. Only the two exact shipped choice lists can migrate.
			if name == "editability" && next.Kind == "text" &&
				(slices.Equal(next.Choices, []string{"editable", "read_only"}) ||
					slices.Equal(next.Choices, []string{"editable", "read_only", "api_only"})) &&
				slices.Equal(setting.Choices, append(slices.Clone(next.Choices), "read_only_after_create")) {
				setting.Choices = next.Choices
			}
			if !exists || !reflect.DeepEqual(setting, next) {
				return fmt.Errorf("changing the declaration of %s.%s requires a migration", key, name)
			}
		}
	}
	for _, key := range slices.Sorted(maps.Keys(before.Objects)) {
		old := before.Objects[key]
		updated, ok := after.Objects[key]
		if !ok {
			return migrationRequired(key, fmt.Errorf("removing object %s requires a migration", key))
		}
		if old.Deleted() && !updated.Deleted() {
			return metadata.AtObjectSource(key, metadata.InvalidSetting("reserved_name", nil, metadata.ErrInvalidChange))
		}
		for _, field := range []string{"team", "contact", "contacts"} {
			setting := field + "Enabled"
			if _, exists := old.Fields[field]; exists && (old.Settings[setting] == nil) != (updated.Settings[setting] == nil) {
				return metadata.AtObjectSource(key, metadata.AtSourcePath("/fields/"+field, metadata.InvalidSetting("reserved_name", nil, metadata.ErrInvalidChange)))
			}
		}
		if old.Settings["catalogCategoryField"] == nil && updated.Settings["catalogCategoryField"] != nil {
			if _, exists := old.Fields["category"]; exists {
				return metadata.AtObjectSource(key, metadata.AtSourcePath("/fields/category", metadata.InvalidSetting("reserved_name", nil, metadata.ErrInvalidChange)))
			}
		}
		if err := stableSettings(key, "", old.Settings, updated.Settings, nil); err != nil {
			return fmt.Errorf("object %s: %w", key, err)
		}
		for _, name := range slices.Sorted(maps.Keys(old.Fields)) {
			field := old.Fields[name]
			newField, ok := updated.Fields[name]
			if !ok {
				return migrationRequired(key, fmt.Errorf("removing %s.%s requires a migration", key, name), "fields", name)
			}
			if newField.Type != field.Type {
				return migrationRequired(key, fmt.Errorf("retyping %s.%s requires a migration", key, name), "fields", name, "type")
			}
			if (field.Type == "enum" || field.Type == "multi_enum") && inlineCatalogMove(key, name, field, newField, before, after) {
				field.Settings = maps.Clone(field.Settings)
				if field.Settings == nil {
					field.Settings = map[string]json.RawMessage{}
				}
				delete(field.Settings, "options")
				field.Settings["optionSource"] = newField.Settings["optionSource"]
			}
			ft := before.FieldTypes[field.Type]
			if _, legacy := ft.Settings["allowCreate"]; legacy && creationDeclaration(field.Type, "allowCreate", ft.Settings["allowCreate"], after.FieldTypes[field.Type]) {
				ft.Settings = maps.Clone(ft.Settings)
				ft.Settings["allowCreateRelation"] = ft.Settings["allowCreate"]
			}
			if err := stableSettings(key, name, field.Settings, newField.Settings, &ft); err != nil {
				return fmt.Errorf("field %s.%s: %w", key, name, err)
			}
		}
		for _, name := range slices.Sorted(maps.Keys(old.Relations)) {
			r := old.Relations[name]
			current := updated.Relations[name]
			if r.InverseOf != current.InverseOf {
				return migrationRequired(key, fmt.Errorf("changing the storage owner of %s.%s requires a migration", key, name), "relations", name, "inverseOf")
			}
			targets := current.Targets
			for _, target := range r.Targets {
				if !slices.Contains(targets, target) {
					return migrationRequired(key, fmt.Errorf("removing target %s from %s.%s requires a migration", target, key, name), "relations", name, "targets")
				}
			}
		}
	}
	return nil
}

func creationDeclaration(key, name string, setting metadata.SettingDefinition, updated metadata.FieldType) bool {
	boolean := metadata.SettingDefinition{Kind: "boolean"}
	if !reflect.DeepEqual(updated.Settings["allowCreateRelation"], boolean) {
		return false
	}
	switch key {
	case "parent", "parent_many":
		if name == "disabledCreateTargets" {
			return reflect.DeepEqual(setting, metadata.SettingDefinition{Kind: "textList"})
		}
	case "relation", "relation_many":
	default:
		return false
	}
	return name == "allowCreate" && reflect.DeepEqual(setting, boolean)
}

// A one-time source split can only point to the catalog derived for this
// exact field. Existing bindings and published option identities stay fixed.
func inlineCatalogMove(object, field string, old, next metadata.Field, before, after metadata.Definitions) bool {
	if next.Settings["optionSource"] == nil || next.Settings["options"] != nil {
		return false
	}
	var prior, source struct{ Kind, CatalogID string }
	if raw := old.Settings["optionSource"]; raw != nil && (json.Unmarshal(raw, &prior) != nil || prior.Kind != "local") {
		return false
	}
	if json.Unmarshal(next.Settings["optionSource"], &source) != nil || source.Kind != "catalog" || source.CatalogID != metadata.FieldCatalogID(object, field) {
		return false
	}
	if _, exists := before.OptionCatalogs[source.CatalogID]; exists {
		return false
	}
	items := old.Settings["options"]
	if items == nil {
		items = json.RawMessage("[]")
	}
	return compatibleOptions(items, after.OptionCatalogs[source.CatalogID].Options, migratingOptions)
}

// The UUID outlives each consumer. Removing an option from an independent
// catalog leaves its key on existing records for a possible later return.
// Moving older embedded lists into standalone sources must remain lossless.
func checkCatalogTransition(before, after metadata.Definitions) error {
	for id, prior := range before.OptionCatalogs {
		next, ok := after.OptionCatalogs[id]
		if !ok || prior.Key != "" && next.Key == "" || !compatibleOptions(prior.Options, next.Options, standaloneOptions) {
			return fmt.Errorf("incompatible change to catalog %s", id)
		}
	}
	for key, object := range before.Objects {
		raw := object.Settings["optionCatalogs"]
		if raw == nil || after.Objects[key].Settings["optionCatalogs"] != nil {
			continue
		}
		var catalogs map[string]json.RawMessage
		if err := json.Unmarshal(raw, &catalogs); err != nil {
			return err
		}
		for id, options := range catalogs {
			if !compatibleOptions(options, after.OptionCatalogs[id].Options, migratingOptions) {
				return migrationRequired(key, fmt.Errorf("missing options in catalog %s", id), "settings", "optionCatalogs", id)
			}
		}
		delete(object.Settings, "optionCatalogs")
	}
	return nil
}

func migrationRequired(object string, err error, path ...string) error {
	reason := metadata.InvalidSetting("migration_required", nil, err)
	return metadata.AtObjectSource(object, metadata.AtSourcePath(metadata.SourcePointer(path...), reason))
}

// Reject changes which could reinterpret or invalidate existing data until a
// conversion is available. Management permissions are checked by the loader.
func stableSettings(object, field string, before, after map[string]json.RawMessage, ft *metadata.FieldType) error {
	keys := map[string]bool{}
	for key := range before {
		keys[key] = true
	}
	for key := range after {
		keys[key] = true
	}
	for _, key := range slices.Sorted(maps.Keys(keys)) {
		old, next := before[key], after[key]
		if string(old) == string(next) || key == "label" || key == "description" {
			continue
		}
		if ft != nil && key == "optionSource" {
			var previous, proposed struct{ CatalogID string }
			if len(old) > 0 && json.Unmarshal(old, &previous) != nil || len(next) > 0 && json.Unmarshal(next, &proposed) != nil || previous.CatalogID != proposed.CatalogID {
				return migrationRequired(object, fmt.Errorf("changing option catalog requires conversion"), "fields", field, "settings", key)
			}
		}
		if ft == nil {
			if key == "allowManualCreate" && next == nil && (string(old) == "true" || string(old) == "false") {
				continue // The object loader renamed this switch to allowCreateManual.
			}
			if object == "Task" && key == "taskFieldScopes" {
				continue // Display scope changes preserve stored values.
			}
			// Only allow known changes to the object contract. In particular,
			// implicitName affects generated storage and is fixed at creation.
			switch key {
			case "openCard", "createCard", "openRelatedCard", "createRelatedCard",
				"openCalendarCard", "createCalendarCard", "openBoardCard", "createBoardCard",
				"pluralLabel", "translations", "color", "icon", "showNavigation", "allowCreateManual", "allowCreateRelation", "preventDeleteWhen", "titleField", "searchFields", "historyEnabled":
				continue
			case "catalogCategoryField":
				if old == nil {
					continue
				}
			case "objectType", "kanbanEnabled", "kanbanField", "kanbanColumns", "kanbanColorColumns", "kanbanCreateInOptions",
				"kanbanTotalField", "kanbanTotalOperation", "priorityEnabled", "priorityField",
				"teamEnabled", "contactEnabled", "contactsEnabled", "contactTargets",
				"assigneeEnabled", "groupEnabled", "calendarEnabled", "tasksEnabled", "bookingEnabled", "scheduleStartField",
				"scheduleEndField", "scheduleDurationField", "scheduleAllDayField", "taskDeadlineField":
				// The compiler validates these bindings. Field storage and
				// option identities are checked independently below.
				continue
			case "pipeline":
				// Activation checks all current values, including archived rows.
				continue
			case "indexes":
				// The SQL planner checks existing rows while installing each key.
				continue
			case "archived", "deleted":
				continue
			}
		} else if decl, declared := ft.Settings[key]; declared {
			switch key {
			case "options":
				if (decl.Kind == "textList" || decl.Kind == "optionList") && compatibleOptions(old, next, inlineOptions) {
					continue
				}
			case "access", "systemManaged", "pipelineRole", "pipelinePolicyRevision", "workflowService", "version":
				// Internal contracts are established at creation. Reinterpreting
				// accepted values (in particular credentials) needs a conversion.
			default:
				// Ordinary settings configure the field. The SQL planner separately
				// checks any requested constraint against the actual stored rows.
				continue
			}
		}
		err := fmt.Errorf("changing setting %s requires a migration", key)
		if ft == nil {
			return migrationRequired(object, err, "settings", key)
		}
		return migrationRequired(object, err, "fields", field, "settings", key)
	}
	return nil
}

type optionTransition int

const (
	inlineOptions optionTransition = iota
	migratingOptions
	standaloneOptions
)

// Introducing a first inline list may narrow an unrestricted field. A shared
// UUID already names a finite list, even when it is empty.
func compatibleOptions(before, after json.RawMessage, change optionTransition) bool {
	index := func(raw json.RawMessage) (map[string]string, bool) {
		var items []json.RawMessage
		if json.Unmarshal(raw, &items) != nil || items == nil || change == inlineOptions && len(items) == 0 {
			return nil, false
		}
		options := make(map[string]string, len(items))
		for _, item := range items {
			var key, id string
			if json.Unmarshal(item, &key) != nil {
				var opt struct {
					Key string
					ID  string
				}
				if json.Unmarshal(item, &opt) != nil {
					return nil, false
				}
				key, id = opt.Key, opt.ID
			}
			if _, dup := options[key]; dup || key == "" {
				return nil, false
			}
			options[key] = id
		}
		return options, true
	}
	old, ok := index(before)
	if !ok {
		return false
	}
	next, ok := index(after)
	if !ok {
		return false
	}
	for key, id := range old {
		newID, exists := next[key]
		if !exists && change == standaloneOptions {
			continue
		}
		if !exists || id != newID {
			return false
		}
	}
	return true
}
