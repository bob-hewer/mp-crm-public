package postgres

import (
	"errors"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Resolve permissions once per selected calculation. The origin row's mask is
// known only after scanning. A related result (including a historical copy)
// cannot be safely disclosed using the origin's owner/group membership. Until
// a query can prove visibility for every source, require an all-row grant there.
func (t *recordTx) computationAccess(object, key string) (func(metadata.RowScopes) bool, error) {
	type input struct {
		object, field, attribute string
		related                  bool
	}
	seen := map[input]bool{}
	var local []input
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
			if !t.decisions[v.object].PermitsValue("read", metadata.ScopeAll, v.field, v.attribute) {
				return records.ErrForbidden
			}
		} else {
			local = append(local, v)
		}
		f, _, _ := t.cat.RecordField(v.object, v.field)
		if f.Type != "expression" && f.Type != "rollup" && f.Type != "lookup" {
			return nil
		}
		calc, ok := t.cat.Computation(v.object, v.field)
		if !ok {
			return records.ErrForbidden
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
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	d := t.decisions[object]
	return func(mask metadata.RowScopes) bool {
		for _, v := range local {
			if !d.PermitsValue("read", mask, v.field, v.attribute) {
				return false
			}
		}
		return true
	}, nil
}
