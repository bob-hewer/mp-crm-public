package postgres

import (
	"slices"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/records"
)

type liveRulePlan struct {
	rules    []expressions.FieldRules
	inputs   map[string]bool
	external bool
}

// Select hints before related display paths add transport-only fields.
// Include just the extra local inputs in the original SQL read. The rule
// evaluator handles links in batches using their complete memberships.
func (t *recordTx) enableLiveRules(object string, plan *selection) {
	var live liveRulePlan
	for field := range t.defs.Objects[object].Fields {
		if (plan.fields == nil || plan.fields[field]) && t.cat.UsesClock(object, field) {
			plan.usesClock = true
			break
		}
	}
	include := func(predicate *expressions.Predicate) {
		if predicate == nil {
			return
		}
		plan.usesClock = plan.usesClock || predicate.Tree.UsesClock()
		for _, path := range predicate.Inputs {
			plan.usesClock = plan.usesClock || t.cat.PathUsesClock(path)
			for p := &path; p != nil; p = p.Projection {
				a := p.Attribute
				if len(p.Steps) != 0 || p.Object != object || a.Storage == "reference" || a.Kind == "result" {
					live.external = true
				}
				if p.Object != object || a.Storage == "reference" || plan.fields[a.Field] {
					continue
				}
				if live.inputs == nil {
					live.inputs = make(map[string]bool)
				}
				live.inputs[a.Field] = true
			}
		}
	}
	for _, rule := range t.dynamic[object] {
		if !plan.fields[rule.Field] || !hasRuleState(rule) {
			continue
		}
		live.rules = append(live.rules, rule)
		include(rule.Visible)
		include(rule.Required)
		include(rule.Editable)
		include(rule.ToggleCreate)
		for _, option := range rule.Options {
			include(option.Predicate)
		}
	}
	if len(live.rules) > 0 {
		plan.liveRules = &live
	}
}

// A row may be another row's predicate input through a self-link. Keep its
// authorized values until all rules on the page have been evaluated.
func (p *liveRulePlan) removeInputs(t *recordTx, object string, rows []records.Row) {
	if len(p.inputs) == 0 {
		return
	}
	for i := range rows {
		row := &rows[i]
		for field := range p.inputs {
			delete(row.Values, field) // collections are keyed by logical field
			for _, a := range t.editorFields[object][field] {
				delete(row.Values, a.Key)
			}
		}
		row.Warnings = slices.DeleteFunc(row.Warnings, func(w records.FieldError) bool { return p.inputs[w.Field] })
	}
}
