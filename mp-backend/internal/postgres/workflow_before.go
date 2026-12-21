package postgres

import (
	"encoding/json"
	"maps"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Only the event record has a baseline. Following a link would compare
// against the target's current state, even if that target changed too.
func (t *recordTx) workflowBeforePredicate(object string, raw json.RawMessage) (*expressions.Predicate, error) {
	if err := t.allow(object, "read_feed"); err != nil {
		return nil, err
	}
	p, err := expressions.BindPredicate(t.cat, object, "", []json.RawMessage{raw})
	if err != nil {
		return nil, records.ErrInvalid
	}
	for _, path := range p.Inputs {
		a := path.Attribute
		if len(path.Steps) > 0 || path.Projection != nil || a.Storage == "derived" {
			return nil, records.ErrInvalid
		}
		permitted, err := t.queryPermits(object, a)
		if err != nil {
			return nil, err
		}
		if !permitted(metadata.AnyScope) || !t.decisions[object].PermitsValue("read_feed", metadata.AnyScope, a.Field, a.Key) {
			return nil, records.ErrForbidden
		}
	}
	return p, nil
}

func (t *recordTx) matchesWorkflowBefore(ref records.Ref, before historyValues, raw json.RawMessage) (bool, error) {
	p, err := t.workflowBeforePredicate(ref.Object, raw)
	if err != nil {
		return false, err
	}
	view, err := t.historyView(ref)
	if err != nil {
		return false, err
	}
	// Unchanged columns keep their authorized current values. Only restore
	// the original values of fields actually read by this predicate.
	in := t.ruleInputs(nil)
	if err := in.load([]records.Ref{ref}); err != nil {
		return false, err
	}
	columns := map[string]json.RawMessage{}
	for _, path := range p.Inputs {
		a := path.Attribute
		if !view.allowed(a.Field, a.Key) {
			return false, records.ErrForbidden
		}
		if a.Storage == "reference" {
			if !view.canIdentify(a.Field) {
				return false, records.ErrForbidden
			}
			if links, changed := before.Links[a.Field]; changed {
				if len(links) > maxRuleLinks {
					return false, errRuleLinkLimit
				}
				if err := in.load(links); err != nil {
					return false, err
				}
				in.members[endpoint{ref, a.Field}] = links
			}
			continue
		}
		key := a.Key
		if view.fieldType(a.Field).Collection {
			key = a.Field
		}
		if value, changed := before.Columns[key]; changed {
			if len(value) == 0 {
				value = json.RawMessage("null")
			}
			columns[key] = value
		}
	}
	values, err := view.project(historyValues{Columns: columns}, nil, 0)
	if err != nil {
		return false, err
	}
	for key := range columns {
		if _, available := values[key]; !available {
			return false, nil
		}
	}
	maps.Copy(in.values[ref], values)
	return in.match(ref, records.Ref{}, p)
}
