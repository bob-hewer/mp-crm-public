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
	if !f.valid(raw, false) {
		return nil, false
	}
	return raw, true
}

// V1 operands can cross one singular link. The query compiler shares that
// prefix and each list of alternatives on one link. The current card adds
// one more membership at read time.
func (f *viewFilter) valid(raw json.RawMessage, cardScope bool) bool {
	p, err := expressions.BindPredicate(f.cat, f.object, "", []json.RawMessage{raw})
	if err != nil {
		return false
	}
	paths := map[string]bool{}
	for key, path := range p.Inputs {
		if len(path.Steps) > 0 {
			step := path.Steps[0]
			paths[step.Link.Key+":"+step.Target] = true
		} else if path.Kind == "relation" {
			_, target, _ := f.cat.DisplayLink(f.object, key)
			paths[path.Attribute.Key+":"+target] = true
		} else if path.Kind == "objectType" {
			paths[path.Attribute.Key] = true
		}
	}
	joins := len(paths) + membershipChecks(p.Tree, p.Inputs)
	if cardScope {
		joins++
	}
	return joins <= expressions.MaxQueryJoins
}

func membershipChecks(n *expressions.Node, inputs map[string]expressions.Path) int {
	// Binding rewrites has on a to-many link into contains on the ID list.
	path := inputs[n.Field]
	if path.Attribute.Storage == "reference" && strings.HasSuffix(path.Kind, "[]") && (n.Op == "contains" || n.Op == "isNull") {
		return 1
	}
	count := 0
	for _, child := range n.Args {
		count += membershipChecks(child, inputs)
	}
	return count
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
	negated := op == "is_not_null" || op == "not_contains" || op == "not_starts_with" || op == "not_ends_with"
	switch op {
	case "eq", "ne", "gt", "gte", "lt", "lte", "contains":
	case "not_contains":
		op = "contains"
	case "starts_with", "not_starts_with":
		op = "startsWith"
	case "ends_with", "not_ends_with":
		op = "endsWith"
	case "in":
		op = "oneOf"
	case "not_in":
		op = "notOneOf"
	case "is_null", "is_not_null":
		op = "isNull"
	default:
		return nil
	}
	if f.object == "Task" && raw == "taskOutcome" && op != "isNull" {
		items, list := value.([]any)
		if op == "eq" || op == "ne" {
			items = []any{value}
			if op == "eq" {
				op = "oneOf"
			} else {
				op = "notOneOf"
			}
		} else if !list || op != "oneOf" && op != "notOneOf" {
			return nil
		}
		value, ok = taskOutcomeOptions(items)
		if !ok {
			return nil
		}
	}
	term := map[string]any{"field": field, "op": op}
	if op != "isNull" {
		if source, ok := value.(map[string]any); ok {
			if expr, found := source["$expr"]; found && len(source) == 1 {
				return f.expressionCondition(field, op, expr, negated)
			}
			if entityKeys(source, "$field", "$object", "$scope") {
				if source["$scope"] != nil && source["$scope"] != "record" {
					return nil
				}
				key := f.operandPath(stringValue(source, "$field"), DestinationObject(stringValue(source, "$object")))
				return f.referenceCondition(field, op, key, negated)
			}
			value = contextOperand(source)
		}
		if value == nil {
			return nil
		}
		term["value"] = value
	}
	condition := negateCondition(term, negated)
	// A negative scalar comparison did not match NULL in v1. The empty
	// exclusion list is special: it excludes nothing, including NULL.
	items, _ := value.([]any)
	if !kind.Collection && op != "isNull" && (negated || op == "ne" || op == "notOneOf" && len(items) > 0) {
		return requireInputs(condition, field)
	}
	return condition
}

func negateCondition(term map[string]any, negate bool) map[string]any {
	if negate {
		return map[string]any{"op": "not", "args": []any{term}}
	}
	return term
}

func contextOperand(source map[string]any) any {
	if !entityKeys(source, "$context", "timeZone") {
		return nil
	}
	switch source["$context"] {
	case "current_user":
		return map[string]string{"context": "actor"}
	case "current_datetime":
		return map[string]string{"context": "now"}
	case "current_date", "current_year":
		result := map[string]any{"context": "today"}
		if source["$context"] == "current_year" {
			result["context"] = "currentYear"
		}
		if zone, present := source["timeZone"]; present {
			result["timeZone"] = zone
		}
		return result
	}
	return nil
}

func (f *viewFilter) operandPath(path, target string) string {
	object, prefix := f.object, ""
	if root, child, related := strings.Cut(path, "."); related {
		link := f.link(viewFieldKey(object, root), target)
		_, next, ok := f.cat.DisplayLink(object, link)
		if !ok {
			return ""
		}
		object, path, prefix = next, child, link+"."
	} else if target != "" {
		return ""
	}
	if key := f.tableAttribute(object, path, false); key != "" {
		return prefix + key
	}
	return ""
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
	case "is_null", "is_not_null":
		// The old unqualified check covered every allowed target. Testing
		// the discriminator keeps that scope on a polymorphic relation.
		field := f.link(key, "")
		if binding, ok := f.cat.RelationBinding(f.object, key); ok && binding.TargetObject == "" {
			for _, a := range f.cat.Attributes(f.object) {
				if a.Field == key && a.Role == "type" {
					field = a.Key
					break
				}
			}
		}
		return negateCondition(map[string]any{"op": "isNull", "field": field}, op == "is_not_null")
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
			target, value = "User", contextOperand(source)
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
