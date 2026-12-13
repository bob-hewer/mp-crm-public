package postgres

import (
	"errors"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// A published result is an independent field. The administrator chooses who
// may consume it, even when the underlying values are private.
func (t *recordTx) computationAccess(object, key string) (func(metadata.RowScopes) bool, error) {
	if !records.ReadableField(t.cat, t.actor, object, key) || !t.cat.AttributeUse(object, key).Visible {
		return nil, nil
	}
	if !t.cat.HasComputation(object, key) {
		return nil, nil
	}
	if t.viewCalculations != nil {
		t.viewCalculations[calculationKey{object, key}] = true
	}
	d := t.decisions[object]
	return func(mask metadata.RowScopes) bool {
		return d.PermitsValue("read", mask, key, key)
	}, nil
}

// Local evaluation requires the program and every transitive input to be
// readable across the schema's entire scope. Test the bound attribute kind,
// including custom field types, instead of dispatching on a type name.
// For live subscriptions, collect only the sources of virtual values and
// stop at stored inputs, which emit their own changes. Discard these names
// if any part of the program is private.
func (t *recordTx) canShareProgram(object, key string, liveSources map[string]bool) (bool, error) {
	type input struct {
		object, field, attribute string
		related                  bool
	}
	seen := map[input]bool{}

	var check func(input) error
	check = func(v input) error {
		if seen[v] {
			return nil
		}
		seen[v] = true
		if !records.ReadableField(t.cat, t.actor, v.object, v.field) || !t.cat.AttributeUse(v.object, v.attribute).Visible {
			return records.ErrForbidden
		}
		if v.related {
			if err := t.allow(v.object, "read"); err != nil {
				return err
			}
			if liveSources != nil {
				liveSources[v.object] = true
			}
		}
		if !t.decisions[v.object].PermitsValue("read", metadata.ScopeAll, v.field, v.attribute) {
			return records.ErrForbidden
		}
		_, ft, _ := t.cat.RecordField(v.object, v.field)
		if len(ft.Attributes) != 1 || ft.Attributes[0].Kind != "result" {
			return nil
		}
		calc, ok := t.cat.Computation(v.object, v.field)
		if !ok {
			return records.ErrForbidden
		}
		if liveSources != nil {
			if calc.Stored {
				return nil
			}
			if t.cat.VisibleProgram(v.object, v.field) == nil {
				return records.ErrForbidden
			}
		}
		for _, dep := range calc.Program.Dependencies {
			path, err := t.cat.CalculationPath(v.object, dep)
			if err != nil {
				return err
			}
			remote := v.related
			for part := &path; part != nil; part = part.Projection {
				for _, step := range part.Steps {
					if err := check(input{step.Object, step.Link.Field, step.Link.Key, remote}); err != nil {
						return err
					}
					remote = true
				}
				if err := check(input{part.Object, part.Attribute.Field, part.Attribute.Key, remote}); err != nil {
					return err
				}
				if b, link := t.cat.RelationBinding(part.Object, part.Attribute.Field); link {
					if err := t.allow(b.TargetObject, "read"); err != nil {
						return err
					}
					if liveSources != nil {
						liveSources[b.TargetObject] = true
					}
					if !t.decisions[b.TargetObject].Permits("read", metadata.ScopeAll, "") {
						return records.ErrForbidden
					}
				}
				remote = true
			}
		}
		return nil
	}
	err := check(input{object, key, key, false})
	if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}
