package metadata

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
		"entry": predicate, "exit": predicate, "required": fields, "wip": limit, "perAssignee": limit,
	}, "key", "kind")
	effect := objectShape(members{
		"field": key, "kind": choiceShape("set", "clear", "now", "actor"), "value": {Kind: "value"},
	}, "field", "kind")
	transition := objectShape(members{
		"from": key, "to": key, "roles": arrayShape(key, 1, 100), "required": fields,
		"effects": keyedArrayShape(effect, 1, 30, "field"), "hooks": arrayShape(key, 1, 30),
	}, "from", "to")
	graph := members{
		"key": key, "assignee": key, "wip": limit, "perAssignee": limit,
		"stages":      keyedArrayShape(stage, 3, 200, "key"),
		"transitions": arrayShape(transition, 2, 2000),
	}
	alternative := objectShape(graph, "key", "stages", "transitions")
	return objectShape(members{
		"field": key, "key": key, "label": {Kind: "text", MinLength: 1, MaxLength: 120}, "selector": key, "alternatives": keyedArrayShape(alternative, 1, 29, "key"),
		"assignee": key, "wip": limit, "perAssignee": limit,
		"stages": graph["stages"], "transitions": graph["transitions"],
	}, "field", "stages", "transitions")
}
