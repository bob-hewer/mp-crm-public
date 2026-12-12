package postgres

import (
	"errors"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Only the detail representation includes nonblocking warnings. A filtered
// relation can look empty even though a hidden target exists. In that case
// silence is the only result that is independent of the hidden membership.
func (t *recordTx) requiredWarnings(ref records.Ref, row records.Row, matched metadata.RowScopes, targetReadable map[string]bool) ([]records.FieldError, error) {
	var warnings []records.FieldError
	fields, _ := t.cat.RecordFields(ref.Object)
	for _, key := range fields {
		w := records.RequiredWarningForState(t.cat, ref, key, row.Values, row.RuleStates[key])
		if w == nil {
			continue
		}
		_, ft, _ := t.cat.RecordField(ref.Object, key)
		complete := true
		for _, a := range ft.Attributes {
			if a.Storage != "derived" && (!t.cat.AttributeUse(ref.Object, key+a.Suffix).Visible || !t.decisions[ref.Object].PermitsValue("read", matched, key, key+a.Suffix)) {
				complete = false
				break
			}
		}
		if !complete {
			continue
		}
		if _, related := t.cat.RelationBinding(ref.Object, key); related {
			visible := true
			for _, object := range t.cat.RelationTargets(ref.Object, key) {
				all, known := targetReadable[object]
				if !known {
					err := t.allow(object, "read")
					if err != nil && !errors.Is(err, records.ErrForbidden) && !errors.Is(err, records.ErrNotFound) {
						return nil, err
					}
					all = err == nil && t.decisions[object].Scopes("read")&metadata.ScopeAll != 0
					targetReadable[object] = all
				}
				if !all {
					visible = false
					break
				}
			}
			if !visible {
				continue
			}
		}
		warnings = append(warnings, *w)
	}
	return warnings, nil
}

// Restrict causes to local, readable inputs explicitly submitted by this edit.
// Do not disclose private validation predicates or guess the last edit in a batch.
func (t *recordTx) attributeRuleIssues(row *records.Row, ref records.Ref, submitted map[string]any) {
	for i := range row.Warnings {
		problem := &row.Warnings[i]
		if problem.Code != "required" {
			continue
		}
		for _, rule := range t.dynamic[ref.Object] {
			if rule.Field != problem.Field || rule.Required == nil {
				continue
			}
			problem.CausedBy = ruleCauses(ref, "update", func(field, attr string) bool {
				_, sent := submitted[attr]
				_, readable := row.Values[attr]
				return sent && readable
			}, rule.Required)
		}
	}
}

func ruleCauses(ref records.Ref, action string, canIdentify func(field, attr string) bool, predicates ...*expressions.Predicate) []records.IssueCause {
	var causes []records.IssueCause
	seen := map[string]bool{}
	for _, pred := range predicates {
		if pred == nil {
			continue
		}
		for _, key := range sortedKeys(pred.Inputs) {
			path := pred.Inputs[key]
			field, attr := path.Attribute.Field, path.Attribute.Key
			if len(path.Steps) > 0 {
				field, attr = path.Steps[0].Link.Field, path.Steps[0].Link.Key
			}
			if !seen[field] && canIdentify(field, attr) {
				seen[field] = true
				causes = append(causes, records.IssueCause{Object: ref.Object, ID: ref.ID, Field: field, Action: action})
			}
		}
	}
	return causes
}
