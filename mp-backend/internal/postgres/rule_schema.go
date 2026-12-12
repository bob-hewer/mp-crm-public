package postgres

import (
	"encoding/json"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// An object schema survives navigation between records. Row-specific grants
// cannot authorize a reusable condition, even if the current record is owned.
// Check every input, including branches skipped by short-circuit evaluation.
func (t *recordTx) describeLocalRules(view records.RecordSchema) error {
	object := view.Object
	public := func(key string) bool {
		field, ok := view.Fields[key]
		if !ok {
			return false
		}
		_, ft, _ := t.cat.RecordField(object, key)
		if len(ft.Attributes) != len(field.Attributes) {
			return false
		}
		for _, a := range field.Attributes {
			if !t.decisions[object].PermitsValue("read", metadata.ScopeAll, key, a.Key) {
				return false
			}
		}
		if _, computed := t.cat.Computation(object, key); computed {
			return false
		}
		return true
	}
	local := func(p *expressions.Predicate) bool {
		if p == nil {
			return true
		}
		for _, path := range p.Inputs {
			attr := path.Attribute
			if len(path.Steps) != 0 || path.Target != "" || path.Projection != nil || path.Object != object || attr.Storage != "column" || !public(attr.Field) {
				return false
			}
		}
		return true
	}
	for _, rule := range t.dynamic[object] {
		key := rule.Field
		if !public(key) {
			continue
		}
		out := view.Fields[key]
		f, _, _ := t.cat.RecordField(object, key)
		if raw := f.Settings["rules"]; raw != nil && t.cat.FieldSetting(object, key, "/settings/rules").Visible {
			var props map[string]json.RawMessage
			if err := json.Unmarshal(raw, &props); err != nil {
				return err
			}
			out.Rules = map[string][]json.RawMessage{}
			for _, spec := range []struct {
				key, base string
				test      *expressions.Predicate
			}{
				{"visible", "", rule.Visible},
				{"required", "required", rule.Required},
				{"editable", "editability", rule.Editable},
			} {
				if spec.test == nil || !local(spec.test) {
					continue
				}
				if spec.base != "" && f.Settings[spec.base] != nil && out.Settings[spec.base] == nil {
					continue
				}
				var conditions []json.RawMessage
				if err := json.Unmarshal(props[spec.key], &conditions); err != nil {
					return err
				}
				out.Rules[spec.key] = conditions
			}
		}
		// First match wins. Sending a subset would change precedence and might
		// offer values that a private rule forbids.
		options := len(rule.Options) > 0 && out.Settings["options"] != nil && t.cat.FieldSetting(object, key, "/settings/optionRules").Visible
		for _, o := range rule.Options {
			options = options && local(o.Predicate)
		}
		if options {
			if err := json.Unmarshal(f.Settings["optionRules"], &out.OptionRules); err != nil {
				return err
			}
		}
		view.Fields[key] = out
	}
	return nil
}
