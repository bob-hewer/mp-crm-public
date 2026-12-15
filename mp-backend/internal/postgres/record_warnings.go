package postgres

import (
	"errors"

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
		w.Severity = "warning"
		warnings = append(warnings, *w)
	}
	return warnings, nil
}

// Existing violations are cues for an editor. The field, predicate inputs
// and (for related rules) the entire membership must be readable before we
// can disclose an administrator's correction message.
func (in *ruleInputs) validationWarnings(ref records.Ref) ([]records.FieldError, error) {
	var warnings []records.FieldError
	for _, rule := range in.t.dynamic[ref.Object] {
		if rule.Invalid == nil || !in.fieldReadable(ref, rule.Field) {
			continue
		}
		invalid, private, err := in.invalidWhen(ref, rule)
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, errRuleLinkLimit) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if invalid && !private {
			problem := validationIssue(ref, rule)
			problem.Severity = "warning"
			warnings = append(warnings, *problem)
		}
	}
	return warnings, nil
}
