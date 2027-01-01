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
		_, ok := ruleDependencies(object, p, public)
		return ok
	}
	// Only mark an already disclosed, editable root input. Never expose
	// which remote field, target, literal or result depends on that edit.
	preview := map[string]bool{}
	markInputs := func(p *expressions.Predicate) {
		if t.actor.KeyID != "" || p == nil {
			return
		}
		for _, path := range p.Inputs {
			name := path.Attribute.Field
			if len(path.Steps) > 0 {
				name = path.Steps[0].Link.Field
			}
			if input, ok := view.Fields[name]; ok && (input.Create || input.Update) && public(name) {
				preview[name] = true
			}
		}
	}
	for fieldKey := range view.Fields {
		rule, exists := t.editorRules[object][fieldKey]
		if !exists {
			continue
		}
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
				{"visible", "visible", rule.Visible},
				{"required", "required", rule.Required},
				{"editable", "editability", rule.Editable},
			} {
				if spec.test == nil {
					continue
				}
				if !local(spec.test) || f.Settings[spec.base] != nil && out.Settings[spec.base] == nil {
					markInputs(spec.test)
					continue
				}
				var conditions []json.RawMessage
				if err := json.Unmarshal(props[spec.key], &conditions); err != nil {
					return err
				}
				out.Rules[spec.key] = conditions
			}
		}
		// The toggle affects browser creation only. Reuse the same
		// disclosure and static base checks as the other local rules.
		if out.ConditionalCreation && t.cat.FieldSetting(object, key, "/settings/toggleCreateWhen").Visible {
			if local(rule.ToggleCreate) && (f.Settings["allowCreateRelation"] == nil || out.Settings["allowCreateRelation"] != nil) {
				if out.Rules == nil {
					out.Rules = map[string][]json.RawMessage{}
				}
				var conditions []json.RawMessage
				if err := json.Unmarshal(f.Settings["toggleCreateWhen"], &conditions); err != nil {
					return err
				}
				out.Rules["allowCreateRelation"] = conditions
			} else if len(out.CreateTargets) > 0 {
				markInputs(rule.ToggleCreate)
			}
		}
		// First match wins. Sending a subset would change precedence and might
		// offer values that a private rule forbids.
		options := len(rule.Options) > 0 && out.Settings["options"] != nil && t.cat.FieldSetting(object, key, "/settings/optionRules").Visible
		disclosed := options
		for _, o := range rule.Options {
			options = options && local(o.Predicate)
		}
		if disclosed && !options {
			for _, o := range rule.Options {
				if !o.Persisted {
					markInputs(o.Predicate)
				}
			}
		}
		if options {
			if err := json.Unmarshal(f.Settings["optionRules"], &out.OptionRules); err != nil {
				return err
			}
		}
		view.Fields[key] = out
	}
	for name := range preview {
		input := view.Fields[name]
		input.PreviewRules = true
		view.Fields[name] = input
	}
	return nil
}

// Include the complete inputs of a condition or none of them. A hidden branch
// must not influence the set of fields advertised by a narrow editor request.
func (t *recordTx) localInputs(object string, rule expressions.FieldRules) []string {
	public := func(key string) bool {
		if t.cat.HasComputation(object, key) || !records.ReadableField(t.cat, t.actor, object, key) {
			return false
		}
		for _, a := range t.editorFields[object][key] {
			if !t.cat.AttributeUse(object, a.Key).Visible || !t.decisions[object].PermitsValue("read", metadata.ScopeAll, key, a.Key) {
				return false
			}
		}
		return true
	}
	if !public(rule.Field) {
		return nil
	}
	var fields []string
	if t.cat.FieldSetting(object, rule.Field, "/settings/rules").Visible {
		for _, p := range []*expressions.Predicate{rule.Required, rule.Visible, rule.Editable} {
			inputs, _ := ruleDependencies(object, p, public)
			fields = append(fields, inputs...)
		}
	}
	if t.actor.KeyID == "" && t.cat.FieldSetting(object, rule.Field, "/settings/toggleCreateWhen").Visible {
		inputs, _ := ruleDependencies(object, rule.ToggleCreate, public)
		fields = append(fields, inputs...)
	}
	if t.cat.FieldSetting(object, rule.Field, "/settings/optionRules").Visible && t.cat.FieldSetting(object, rule.Field, "/settings/options").Visible {
		var opts []string
		for _, o := range rule.Options {
			inputs, ok := ruleDependencies(object, o.Predicate, public)
			if !ok {
				return fields
			}
			opts = append(opts, inputs...)
		}
		fields = append(fields, opts...)
	}
	return fields
}

// Apply one disclosure policy to both projection expansion and rule output.
func ruleDependencies(object string, p *expressions.Predicate, public func(string) bool) ([]string, bool) {
	if p == nil {
		return nil, true
	}
	var keys []string
	for _, path := range p.Inputs {
		a := path.Attribute
		if len(path.Steps) != 0 || path.Target != "" || path.Projection != nil || path.Object != object || a.Storage != "column" || !public(a.Field) {
			return nil, false
		}
		keys = append(keys, a.Field)
	}
	return keys, true
}
