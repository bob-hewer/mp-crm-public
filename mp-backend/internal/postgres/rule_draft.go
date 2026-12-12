package postgres

import (
	"context"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
)

func (r *RecordRepository) DraftRuleStates(ctx context.Context, p iam.Principal, root records.Node, related []records.Node) (map[string]records.RuleState, error) {
	var states map[string]records.RuleState
	c := r.snapshot()
	if c == nil {
		return nil, records.ErrUnavailable
	}
	if model := r.modelFor(c); model != nil && len(model.dynamic[root.Object]) == 0 {
		return nil, nil
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		g, err := records.CommandGraph(t.cat, root, related)
		if err != nil {
			return err
		}
		in := t.ruleInputs(g)
		ref := g.Root().Ref()
		if err := in.load([]records.Ref{ref}); err != nil {
			return err
		}
		states, err = in.states(ref)
		return err
	})
	return states, err
}

// A draft can reference the same stored calculation via multiple paths.
// Evaluate each dependency once in the private graph. The publisher has
// already rejected dependency cycles.
func (in *ruleInputs) draftComputed(ref records.Ref, field string) (any, error) {
	ep := endpoint{ref, field}
	if v, ok := in.computed[ep]; ok {
		return v, nil
	}
	if in.computed == nil {
		in.computed = map[endpoint]any{}
	}
	rec, tracked := in.draft.Lookup(ref)
	if !tracked {
		v, ok := in.values[ref][field]
		if !ok {
			return nil, records.ErrForbidden
		}
		return v, nil
	}
	calc, ok := in.t.cat.Computation(ref.Object, field)
	if !ok {
		return nil, records.ErrInvalid
	}
	permitted, err := in.t.computationAccess(ref.Object, field)
	if err != nil {
		return nil, err
	}
	if permitted == nil || !permitted(in.masks[ref]) {
		return nil, records.ErrForbidden
	}
	if !rec.IsDraft() && calc.Mode != "sync" {
		keep, err := in.keepCapture(ref, field, calc)
		if err != nil {
			return nil, err
		}
		if keep {
			v, ok := in.values[ref][field]
			if !ok {
				return nil, records.ErrForbidden
			}
			in.computed[ep] = v
			return v, nil
		}
	}
	inputs := map[string]expressions.Value{}
	for _, dep := range calc.Program.Dependencies {
		path, err := in.t.cat.CalculationPath(ref.Object, dep)
		if err != nil {
			return nil, err
		}
		data, err := in.resolve(ref, path)
		if err != nil {
			return nil, err
		}
		inputs[dep] = expressions.Value{Kind: path.Kind, Data: data}
	}
	result, err := expressions.EvaluateProgram(calc.Program, inputs)
	if err != nil {
		return nil, err
	}
	in.computed[ep] = result.Data
	return result.Data, nil
}

// A captured null has a fingerprint too. Reuse it until the path's identities
// change, regardless of edits to the source value itself.
func (in *ruleInputs) keepCapture(ref records.Ref, field string, calc metadata.Computation) (bool, error) {
	column := pgx.Identifier{schema.SnapshotColumn(field)}.Sanitize()
	var before []string
	if err := in.t.QueryRow(in.t.ctx, "SELECT "+column+" FROM "+objectTable(ref.Object)+" WHERE id=$1", ref.ID).Scan(&before); err != nil {
		return false, err
	}
	if before == nil {
		return false, nil
	}
	if calc.Mode == "copy_once" {
		return true, nil
	}
	path, err := in.t.cat.CalculationPath(ref.Object, calc.Program.Root.Path)
	if err != nil {
		return false, err
	}
	var now []string
	for _, step := range path.Steps {
		links, err := in.links(ref, step.Link.Field)
		if err != nil {
			return false, err
		}
		if len(links) != 1 {
			return false, nil
		}
		ref = links[0]
		now = append(now, ref.ID)
	}
	return slices.Equal(before, now), nil
}
