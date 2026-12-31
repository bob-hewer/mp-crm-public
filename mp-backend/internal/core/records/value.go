package records

import (
	"errors"
	"slices"
	"strconv"
	"strings"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/metadata"
)

// FieldValue represents one explicitly supplied logical field, including its
// empty value. Roles belonging to one tuple are kept in the same item. Type
// definitions and settings live in the shared catalog, outside individual rows.
type FieldValue struct {
	typeKey string
	items   []Item
	refs    []Ref
}

func (v FieldValue) Type() string { return v.typeKey }
func (v FieldValue) Items() []Item {
	out := make([]Item, len(v.items))
	for i, it := range v.items {
		dst := Item{}
		for k, x := range it {
			dst[k], _ = copyJSON(x, 0)
		}
		out[i] = dst
	}
	return out
}

// Empty tests the entire logical value. Zero and false are both explicit
// values, and a partially populated compound is never a blank destination.
func (v FieldValue) Empty() bool {
	if len(v.refs) != 0 {
		return false
	}
	for _, item := range v.items {
		for _, x := range item {
			if !emptyFieldAtom(v.typeKey, x) {
				return false
			}
		}
	}
	return true
}
func (v FieldValue) References() []Ref { return slices.Clone(v.refs) }

func (v FieldValue) materialize(key string, t metadata.FieldType, out *Input) {
	if t.Relation != "" {
		out.Relations[key] = v.References()
		return
	}
	items := v.Items()
	if t.Collection {
		list := make([]any, 0, len(items))
		for _, it := range items {
			if len(t.Attributes) == 1 {
				list = append(list, it[t.Attributes[0].Role])
			} else {
				list = append(list, map[string]any(it))
			}
		}
		out.Columns[key] = list
		return
	}
	for _, a := range t.Attributes {
		var x any
		if len(items) > 0 {
			x = items[0][a.Role]
		}
		out.Columns[key+a.Suffix] = x
	}
}

func multiple(t metadata.FieldType) bool {
	return t.Collection || t.Relation == "many" || t.Relation == "parents"
}
func pointer(key string) string {
	return "/" + strings.ReplaceAll(strings.ReplaceAll(key, "~", "~0"), "/", "~1")
}
func emptyFieldAtom(kind string, x any) bool {
	if kind == "rich_text" && x != nil {
		doc, err := document.Parse(x)
		return err == nil && strings.TrimSpace(doc.Text()) == ""
	}
	return emptyAtom(x)
}

// MissingRequiredInput tests one stored input in a complete proposed value.
// A draft may omit that input entirely. The caller decides when to enforce it.
func MissingRequiredInput(kind string, value any) bool {
	if list, ok := value.([]any); ok {
		return len(list) == 0
	}
	return emptyFieldAtom(kind, value)
}

func emptyAtom(x any) bool {
	if x == nil {
		return true
	}
	if s, ok := x.(string); ok {
		return strings.TrimSpace(s) == ""
	}
	return false
}

func decodeField(key string, f metadata.Field, t metadata.FieldType, targets []string, raw map[string]any, constraints valueConstraints) (FieldValue, error) {
	v := FieldValue{typeKey: f.Type}
	write := constraints.fieldType != ""
	required := constraints.required
	var problems []error
	if t.Relation != "" {
		refs, e := decodeReferences(key, t, targets, raw, write)
		if e != nil {
			return v, e
		}
		v.refs = refs
		if required && len(refs) == 0 {
			return v, issue(key, "required")
		}
		return v, nil
	}
	if t.Collection {
		list, ok := raw[key].([]any)
		if raw[key] != nil && !ok {
			return v, issue(key, "expected_array")
		}
		if len(list) == 0 && required {
			return v, issue(key, "required")
		}
		if write && len(list) > maxCollectionItems {
			return v, limitIssue(key, "max_items", "maxItems", maxCollectionItems)
		}
		var seen map[string]bool
		if write && (f.Type == "multi_enum" || f.Type == "attachments") {
			seen = map[string]bool{}
		}
		for i, item := range list {
			path := pointer(key) + "/" + strconv.Itoa(i)
			roles, ok := item.(map[string]any)
			compound := len(t.Attributes) > 1
			if compound && (!ok || len(roles) != len(t.Attributes)) {
				e := issue(key, "invalid_item")
				e.Path = path
				problems = append(problems, e)
				continue
			}
			tuple := Item{}
			for _, a := range t.Attributes {
				val, pos := item, path
				if compound {
					val = roles[a.Role]
					pos += pointer(a.Role)
				}
				if val == nil {
					e := issue(key, "missing_attribute")
					e.Attribute = key + a.Suffix
					e.Path = pos
					problems = append(problems, e)
					continue
				}
				x, e := constraints.normalizeMember(key, a, val, pos)
				if e != nil {
					problems = append(problems, e)
					continue
				}
				tuple[a.Role] = x
			}
			if len(tuple) != len(t.Attributes) {
				continue
			}
			if e := constraints.contact(key, tuple, path); e != nil {
				problems = append(problems, e)
				continue
			}
			if seen != nil {
				if s, ok := tuple["value"].(string); ok {
					if seen[s] {
						if f.Type == "multi_enum" {
							continue
						}
						e := issue(key, "duplicate_attachment")
						e.Path = path
						problems = append(problems, e)
						continue
					}
					seen[s] = true
				}
			}
			v.items = append(v.items, tuple)
		}
		if len(problems) > 0 {
			return v, errors.Join(problems...)
		}
		if write {
			if e := constraints.countLimit(key, len(v.items)); e != nil {
				return v, e
			}
		}
		return v, nil
	}
	tuple := Item{}
	nulls := 0
	for _, a := range t.Attributes {
		attr := key + a.Suffix
		rawValue, present := raw[attr]
		if !present {
			e := issue(key, "missing_attribute")
			e.Attribute = attr
			problems = append(problems, e)
			continue
		}
		if required && emptyAtom(rawValue) {
			e := issue(key, "required")
			if attr != key {
				e.Attribute = attr
			}
			problems = append(problems, e)
			continue
		}
		if write && f.Type == "long_text" && rawValue == "" && string(f.Settings["preserveEmpty"]) == "false" {
			rawValue = nil
		}
		if rawValue == nil {
			if write && f.Type == "boolean" && string(f.Settings["nullable"]) == "false" {
				return v, issue(key, "not_nullable")
			}
			nulls++
			continue
		}
		x, e := constraints.normalizeMember(key, a, rawValue, "")
		if e != nil {
			problems = append(problems, e)
			continue
		}
		if f.Type == "rich_text" {
			doc, err := document.Parse(x)
			if err != nil {
				return v, issue(key, "invalid_document")
			}
			if required && strings.TrimSpace(doc.Text()) == "" {
				return v, issue(key, "required")
			}
		}
		tuple[a.Role] = x
	}
	if len(problems) > 0 {
		return v, errors.Join(problems...)
	}
	if nulls > 0 && len(tuple) > 0 {
		return v, issue(key, "incomplete_value")
	}
	if len(tuple) > 0 {
		if e := constraints.contact(key, tuple, ""); e != nil {
			return v, e
		}
		v.items = []Item{tuple}
	}
	return v, nil
}

// RequiredWarning examines an already authorized projection. Missing members
// may have been hidden, so they cannot justify a warning.
func RequiredWarning(c *metadata.Catalog, ref Ref, key string, values map[string]any) *FieldError {
	return RequiredWarningForState(c, ref, key, values, RuleState{})
}

// RequiredWarningForState uses only rules evaluated for the authorized projection.
func RequiredWarningForState(c *metadata.Catalog, ref Ref, key string, values map[string]any, state RuleState) *FieldError {
	f, t, ok := c.RecordField(ref.Object, key)
	required := UnconditionallyRequired(f)
	if state.Required != nil {
		required = *state.Required
	}
	if !ok || !required || !hasValueCodec(t) {
		return nil
	}
	empty := false
	if multiple(t) {
		x, ok := values[key]
		if !ok {
			return nil
		}
		list, ok := x.([]any)
		empty = x == nil || ok && len(list) == 0
	} else {
		for _, a := range t.Attributes {
			x, ok := values[key+a.Suffix]
			if !ok {
				return nil
			}
			if a.Storage != "derived" && emptyFieldAtom(f.Type, x) {
				empty = true
			}
		}
	}
	if !empty {
		return nil
	}
	return &FieldError{Object: ref.Object, ID: ref.ID, Field: key, Code: "required"}
}

// ReadFieldValue reconstructs an authorized logical value without applying
// write policy or today's business limits to historical data. Omitted roles
// (including a hidden part of a tuple) leave the field unavailable. Derived
// display labels are independent of identity and are never required here.
func ReadFieldValue(c *metadata.Catalog, object, key string, projected map[string]any) (FieldValue, bool, error) {
	f, t, ok := c.RecordField(object, key)
	if !ok {
		return FieldValue{}, false, nil
	}
	return readFieldValue(c, object, key, f, t, projected)
}

func readFieldValue(c *metadata.Catalog, object, key string, f metadata.Field, t metadata.FieldType, projected map[string]any) (FieldValue, bool, error) {
	if !hasValueCodec(t) || !c.FieldUse(object, key).Visible || f.IsCredential() {
		return FieldValue{}, false, nil
	}
	for _, a := range t.Attributes {
		if a.Storage != "derived" && (a.Kind == "result" || !c.AttributeUse(object, key+a.Suffix).Visible) {
			return FieldValue{}, false, nil
		}
	}
	for _, attr := range inputKeys(key, t) {
		if _, ok := projected[attr]; !ok {
			return FieldValue{}, false, nil
		}
	}
	raw := projected
	if multiple(t) && len(t.Attributes) > 1 {
		list, ok := projected[key].([]any)
		if ok {
			entries := make([]any, len(list))
			for i, x := range list {
				m, ok := x.(map[string]any)
				if !ok {
					return FieldValue{}, false, issue(key, "invalid_item")
				}
				item := map[string]any{}
				for _, a := range t.Attributes {
					if a.Storage == "derived" {
						continue
					}
					member := a.Role
					if t.Relation == "parents" && member == "type" {
						member = "parentType"
					}
					value, ok := m[member]
					if !ok {
						return FieldValue{}, false, nil
					}
					item[member] = value
				}
				entries[i] = item
			}
			raw = map[string]any{key: entries}
		}
	}
	v, e := decodeField(key, f, t, c.RelationTargets(object, key), raw, valueConstraints{})
	if e != nil {
		return FieldValue{}, false, e
	}
	return v, true, nil
}
