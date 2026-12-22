package metadata

func columnAutomations() SettingShape {
	return keyedArrayShape(objectShape(members{
		"key": {Kind: "text", MinLength: 1, MaxLength: 63}, "phase": choiceShape("before", "after"),
	}, "key", "phase"), 1, 30, "key")
}

// The manager validates the wire shape. Binding stages, conditions, permissions
// and effect operands against the complete catalog belongs to core/pipelines.
func pipelineShape() SettingShape {
	minimum, maximum := int64(1), int64(1_000_000_000)
	limit := SettingShape{Kind: "integer", Minimum: &minimum, Maximum: &maximum}
	key := SettingShape{Kind: "text", MinLength: 1, MaxLength: 128}
	fields := arrayShape(key, 1, 200)
	predicate := arrayShape(SettingShape{Kind: "document"}, 1, 100)
	stage := objectShape(members{
		"key": key, "kind": choiceShape("start", "normal", "success", "failure"),
		"entryAutomations": columnAutomations(), "exitAutomations": columnAutomations(),
		"entry": predicate, "exit": predicate, "required": fields, "exitRequired": fields, "wip": limit, "perAssignee": limit,
	}, "key", "kind")
	effect := objectShape(members{
		"field": key, "kind": choiceShape("set", "clear", "now", "actor"), "value": {Kind: "value"},
	}, "field", "kind")
	transition := objectShape(members{
		"from": key, "to": key, "disabled": {Kind: "boolean"}, "roles": arrayShape(key, 1, 100), "required": fields,
		"conditions": predicate, "automations": columnAutomations(),
		"effects": keyedArrayShape(effect, 1, 30, "field"), "hooks": arrayShape(key, 1, 30),
	}, "from", "to")
	label := SettingShape{Kind: "text", MinLength: 1, MaxLength: 120}
	graph := members{
		"key": key, "assignee": key, "wip": limit, "perAssignee": limit,
		"completeLabel": label, "cancelLabel": label,
		"stages":      keyedArrayShape(stage, 3, 200, "key"),
		"transitions": arrayShape(transition, 2, 2000),
	}
	alternative := objectShape(graph, "key", "stages", "transitions")
	return objectShape(members{
		"field": key, "key": key, "label": label, "selector": key, "alternatives": keyedArrayShape(alternative, 1, 29, "key"),
		"completeLabel": label, "cancelLabel": label,
		"assignee": key, "wip": limit, "perAssignee": limit,
		"stages": graph["stages"], "transitions": graph["transitions"],
	}, "field", "stages", "transitions")
}
