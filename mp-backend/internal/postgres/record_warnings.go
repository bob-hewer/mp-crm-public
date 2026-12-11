package postgres

import (
	"errors"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Only the detail representation includes nonblocking warnings. A filtered
// relation can look empty even though a hidden target exists. In that case
// silence is the only result that is independent of the hidden membership.
func (t *recordTx) requiredWarnings(ref records.Ref, row records.Row, matched metadata.RowScopes) ([]records.FieldError, error) {
	var warnings []records.FieldError
	fields, _ := t.cat.RecordFields(ref.Object)
	for _, key := range fields {
		w := records.RequiredWarning(t.cat, ref, key, row.Values)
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
				if err := t.allow(object, "read"); err != nil {
					if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
						visible = false
						break
					}
					return nil, err
				}
				if t.decisions[object].Scopes("read")&metadata.ScopeAll == 0 {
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
