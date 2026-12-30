package metadata

import (
	"fmt"

	"mpcrm/internal/core/fieldtypes"
)

type members = map[string]SettingShape

func objectShape(m members, required ...string) SettingShape {
	return SettingShape{Kind: "object", Properties: m, Required: required}
}
func arrayShape(element SettingShape, min, max int) SettingShape {
	return SettingShape{Kind: "array", Items: &element, MinItems: min, MaxItems: max}
}
func keyedArrayShape(element SettingShape, min, max int, key string) SettingShape {
	shape := arrayShape(element, min, max)
	shape.itemKey = key
	return shape
}

func choiceShape(values ...string) SettingShape { return SettingShape{Kind: "text", Choices: values} }
func eitherShape(values ...SettingShape) SettingShape {
	return SettingShape{Kind: "oneOf", Alternatives: values}
}
func flagShape(names ...string) SettingShape {
	m := members{}
	for _, k := range names {
		m[k] = SettingShape{Kind: "boolean"}
	}
	return objectShape(m)
}

// These named settings are shared by the factory field-type declarations.
// A type opts in to each setting independently. References and authored
// expressions are inert configuration until the owning runtime is connected.
var structuredSettings = func() map[string]SettingShape {
	text := SettingShape{Kind: "text"}
	nonempty := SettingShape{Kind: "text", MinLength: 1}
	boolean := SettingShape{Kind: "boolean"}
	fixedBool := func(v bool) SettingShape { return SettingShape{Kind: "boolean", Const: &v} }
	integer := SettingShape{Kind: "integer"}
	condition := SettingShape{Kind: "document"}
	predicate := arrayShape(condition, 1, 0)
	filters := arrayShape(condition, 0, 0)
	validation := objectShape(members{
		"invalidWhen": predicate, "message": {Kind: "text", MinLength: 1, MaxLength: 512},
		"relatedObject": nonempty, "onEnter": predicate,
	}, "invalidWhen", "message")
	label := SettingShape{Kind: "text", MinLength: 1, MaxLength: fieldtypes.MaxOptionLabel}
	options := objectShape(members{
		"key": nonempty, "label": label, "labels": objectShape(members{"ru": label, "en": label}), "id": text, "order": integer,
		"color": text, "active": boolean, "icon": text, "description": {Kind: "text", MaxLength: 1000},
	}, "key", "label")
	list := keyedArrayShape(eitherShape(nonempty, options), 0, 1000, "key")
	rule := objectShape(members{"input": choiceShape("current", "persisted"), "conditions": filters, "optionKeys": arrayShape(nonempty, 0, 500)}, "conditions", "optionKeys")
	source := eitherShape(text, objectShape(members{"version": integer, "source": text}, "version", "source"))
	lookupMode := choiceShape("copy_once", "copy_on_relation_change", "sync")
	tag := objectShape(members{"id": nonempty, "kind": choiceShape("text", "number", "date", "field", "formula"), "text": text, "digits": integer,
		"date": choiceShape("year", "month", "day", "time", "date", "datetime"), "path": text, "mode": lookupMode, "expression": text}, "id", "kind")
	caption := SettingShape{Kind: "text", MinLength: 1, MaxLength: 512}
	translation := objectShape(members{"label": caption, "pluralLabel": caption, "fields": {Kind: "map", Values: &caption}})
	minID, maxID := int64(1), MaxIndexGroupID
	return map[string]SettingShape{
		"pipeline": pipelineShape(),
		"kanbanColumns": arrayShape(objectShape(members{
			"required": arrayShape(nonempty, 1, 200), "exitRequired": arrayShape(nonempty, 1, 200),
			"disabledTargets":  arrayShape(nonempty, 1, 1000),
			"entryAutomations": columnAutomations(), "exitAutomations": columnAutomations(),
			"field": nonempty, "key": nonempty, "entry": arrayShape(condition, 1, 100), "exit": arrayShape(condition, 1, 100),
		}, "field", "key"), 0, 10000),
		"translations": objectShape(members{"ru": translation, "en": translation}),
		"indexes": objectShape(members{
			"fields": keyedArrayShape(objectShape(members{"field": nonempty, "unique": boolean, "dedup": boolean}, "field"), 0, 0, "field"),
			"groups": keyedArrayShape(objectShape(members{"id": {Kind: "integer", Minimum: &minID, Maximum: &maxID}, "fields": arrayShape(nonempty, 2, MaxUniqueFields), "unique": fixedBool(true), "dedup": fixedBool(false)}, "fields", "unique"), 0, MaxUniqueSets, "id"),
		}),
		"apiAccess":         flagShape("read", "write"),
		"queryAccess":       flagShape("filter", "sort", "search"),
		"fieldPresentation": flagShape("create", "detail", "compact", "list", "layoutEditor", "copyable", "inlineEditable"),
		"workflowService":   flagShape("publishExternal"),
		"fieldDefault":      {Kind: "value"},
		"optionList":        list,

		"optionSource":       eitherShape(objectShape(members{"kind": choiceShape("local")}, "kind"), objectShape(members{"kind": choiceShape("catalog"), "catalogId": nonempty}, "kind", "catalogId")),
		"optionRules":        arrayShape(rule, 0, 20),
		"conditions":         predicate,
		"relationFilters":    {Kind: "map", Values: &filters},
		"fieldRules":         objectShape(members{"visible": predicate, "required": predicate, "editable": predicate, "validation": validation}),
		"visibilityRule":     objectShape(members{"visible": predicate}),
		"fieldFormula":       objectShape(members{"enabled": boolean, "expression": source}, "enabled", "expression"),
		LookupCalculation:    objectShape(members{"path": nonempty, "mode": lookupMode}, "path"),
		RollupCalculation:    objectShape(members{"path": nonempty, "aggregate": choiceShape("count", "count_distinct", "sum", "avg", "min", "max"), "filter": condition}, "path", "aggregate"),
		"expressionTemplate": objectShape(members{"tags": keyedArrayShape(tag, 0, 48, "id"), "source": text, "archivePrevious": text, "start": integer, "timeZone": text}),
	}
}()

func isStructuredSettingKind(kind string) bool { _, ok := structuredSettings[kind]; return ok }
func structuredSettingPath(decl SettingDefinition, path []string) bool {
	s, err := declaredSettingShape(decl)
	return err == nil && s.path(path)
}

func validateStructuredSetting(decl SettingDefinition, value any) error {
	s, err := declaredSettingShape(decl)
	if err != nil {
		return err
	}
	if err := s.validate(value); err != nil {
		return err
	}
	switch decl.Kind {
	case "indexes":
		if len(value.(map[string]any)) == 0 {
			return InvalidSetting("missing_member", nil, fmt.Errorf("%w: expected fields or groups", ambiguousSource))
		}
	case "fieldRules":
		props, _ := value.(map[string]any)["validation"].(map[string]any)
		if _, ok := props["onEnter"]; ok && props["relatedObject"] == nil {
			return InvalidSetting("missing_member", nil, fmt.Errorf("%w: validation.onEnter requires relatedObject", ambiguousSource))
		}
	case "optionList":
		// Referencing an option by key is ambiguous when two items share it.
		keys := map[string]bool{}
		for i, raw := range value.([]any) {
			key, ok := raw.(string)
			if !ok {
				item := raw.(map[string]any)
				key = item["key"].(string)
				if labels, ok := item["labels"].(map[string]any); ok {
					names := map[string]string{}
					for lang, label := range labels {
						names[lang] = label.(string)
					}
					if !fieldtypes.ValidOptionLabels(names, fieldtypes.MaxOptionLabel) {
						return AtSourcePath(fmt.Sprintf("/%d/labels", i), InvalidSetting("invalid_option_labels", nil, fmt.Errorf("invalid option labels")))
					}
				}
			}
			if !fieldtypes.ValidOption(key) {
				err := InvalidSetting("invalid_option_key", nil, fmt.Errorf("invalid option key"))
				if !ok {
					err = AtSourcePath("/key", err)
				}
				return sourceArrayIndex(fmt.Sprintf("/%d", i), "key", err)
			}
			if keys[key] {
				return InvalidSetting("duplicate_option_key", nil, fmt.Errorf("%w: duplicate option key", ambiguousSource))
			}
			keys[key] = true
		}
	}
	return nil
}
