package transfer

import (
	"encoding/json"
	"strings"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

// A saved view is checked per reader, including access to each literal record
// reference. Shared layouts and dashboard documents have no such check.
type viewFilter struct {
	*presentationBuilder
	object             string
	allowLinks, linked bool
}

func (f *viewFilter) convert(list []any) (json.RawMessage, bool) {
	raw, ok := f.group("and", list)
	if !ok || len(raw) == 0 {
		return nil, ok
	}
	if _, err := expressions.BindPredicate(f.cat, f.object, "", []json.RawMessage{raw}); err != nil {
		return nil, false
	}
	return raw, true
}

// Preserve the whole tree or omit it. Dropping one unsupported condition
// could change the meaning of its group, especially under negation.
func (f *viewFilter) group(logic string, list []any) (json.RawMessage, bool) {
	if logic != "and" && logic != "or" {
		return nil, false
	}
	var args []json.RawMessage
	for _, raw := range list {
		item, ok := raw.(map[string]any)
		if !ok {
			return nil, false
		}
		if group, ok := item["filters"].([]any); ok {
			if !entityKeys(item, "logic", "filters") {
				return nil, false
			}
			child, valid := f.group(stringValue(item, "logic"), group)
			if !valid || child == nil {
				return nil, false
			}
			args = append(args, child)
			continue
		}
		if !entityKeys(item, "field", "op", "value") {
			return nil, false
		}
		term := f.condition(stringValue(item, "field"), stringValue(item, "op"), item["value"])
		if term == nil {
			return nil, false
		}
		args = append(args, entityJSON(term))
	}
	switch len(args) {
	case 0:
		return nil, true
	case 1:
		return args[0], true
	default:
		return entityJSON(map[string]any{"op": logic, "args": args}), true
	}
}

func (f *viewFilter) condition(raw, op string, value any) map[string]any {
	key := viewFieldKey(f.object, raw)
	_, kind, ok := f.tableField(f.object, key)
	if !ok {
		return nil
	}
	if kind.Relation != "" {
		return f.relation(key, op, value)
	}
	field := f.tableAttribute(f.object, raw, false)
	if field == "" {
		return nil
	}
	negated := op == "is_not_null" || op == "not_contains" || op == "not_starts_with"
	switch op {
	case "eq", "ne", "gt", "gte", "lt", "lte", "contains":
	case "not_contains":
		op = "contains"
	case "starts_with", "not_starts_with":
		op = "startsWith"
	case "in":
		op = "oneOf"
	case "not_in":
		op = "notOneOf"
	case "is_null", "is_not_null":
		op = "isNull"
	default:
		return nil
	}
	term := map[string]any{"field": field, "op": op}
	if op != "isNull" {
		if source, ok := value.(map[string]any); ok {
			value = f.operand(source)
		}
		if value == nil {
			return nil
		}
		term["value"] = value
	}
	return negateCondition(term, negated)
}

func negateCondition(term map[string]any, negate bool) map[string]any {
	if negate {
		return map[string]any{"op": "not", "args": []any{term}}
	}
	return term
}

func (f *viewFilter) operand(source map[string]any) any {
	if entityKeys(source, "$context", "timeZone") {
		switch source["$context"] {
		case "current_user":
			return map[string]string{"context": "actor"}
		case "current_datetime":
			return map[string]string{"context": "now"}
		case "current_date":
			result := map[string]any{"context": "today"}
			if zone, present := source["timeZone"]; present {
				result["timeZone"] = zone
			}
			return result
		}
		return nil
	}
	// V1 reduces a direct current-record reference to the same operand
	// as $field. Do not copy expressions that require the old evaluator.
	if raw, ok := source["$expr"].(string); ok && len(source) == 1 {
		path := strings.TrimSpace(raw)
		if quoted, ok := strings.CutPrefix(path, "ref("); ok {
			quoted, closed := strings.CutSuffix(quoted, ")")
			if !closed || len(quoted) < 2 || quoted[0] != quoted[len(quoted)-1] || quoted[0] != '"' && quoted[0] != '\'' {
				return nil
			}
			path = quoted[1 : len(quoted)-1]
		}
		key, ok := strings.CutPrefix(path, "currentRecord.values.")
		if !ok {
			return nil
		}
		source = map[string]any{"$field": key}
	}
	if !entityKeys(source, "$field", "$object", "$scope") || source["$scope"] != nil && source["$scope"] != "record" {
		return nil
	}
	path, target := stringValue(source, "$field"), DestinationObject(stringValue(source, "$object"))
	object, prefix := f.object, ""
	if root, child, related := strings.Cut(path, "."); related {
		link := f.link(viewFieldKey(object, root), target)
		_, next, ok := f.cat.DisplayLink(object, link)
		if !ok {
			return nil
		}
		object, path, prefix = next, child, link+"."
	} else if target != "" {
		return nil
	}
	if key := f.tableAttribute(object, path, false); key != "" {
		return map[string]string{"field": prefix + key}
	}
	return nil
}

func (f *viewFilter) link(key, target string) string {
	binding, ok := f.cat.RelationBinding(f.object, key)
	if _, _, readable := f.tableField(f.object, key); !ok || !readable {
		return ""
	}
	if binding.TargetObject == "" && target != "" {
		// QueryLink and DisplayLink check the explicit polymorphic target.
		return key + ":" + target
	}
	if target != "" && binding.TargetObject != target {
		return ""
	}
	return key
}

func (f *viewFilter) relation(key, op string, raw any) map[string]any {
	items := []any{raw}
	switch op {
	case "has", "not_has":
	case "eq", "ne", "in", "not_in":
		if !f.cat.SingularLink(f.object, key) {
			return nil
		}
		if op == "in" || op == "not_in" {
			items, _ = raw.([]any)
			if len(items) == 0 {
				return nil
			}
		}
	default:
		return nil
	}
	var terms []map[string]any
	for _, item := range items {
		source, _ := item.(map[string]any)
		target := DestinationObject(stringValue(source, "objectKey"))
		var value any
		switch {
		case source["$context"] == "current_user" && entityKeys(source, "$context", "timeZone"):
			target, value = "User", f.operand(source)
		case f.allowLinks:
			id := stringValue(source, "recordId")
			if (key == "createdBy" || key == "updatedBy") && source == nil {
				target = "User"
				id, _ = item.(string)
			} else if !entityKeys(source, "objectKey", "recordId") {
				return nil
			}
			if !records.ValidID(id) || target == "" {
				return nil
			}
			if mapped := f.identities[id]; mapped != "" {
				id = mapped
			}
			f.linked, value = true, id
		default:
			return nil
		}
		field := f.link(key, target)
		if field == "" {
			return nil
		}
		terms = append(terms, map[string]any{"op": "has", "field": field, "value": value})
	}
	term := terms[0]
	if len(terms) > 1 {
		term = map[string]any{"op": "or", "args": terms}
	}
	return negateCondition(term, op == "not_has" || op == "ne" || op == "not_in")
}
