package postgres

import (
	"context"
	"errors"
	"maps"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
)

// Keep objects without calculations on the short path, including virtual
// programs that the persisted materialization plan never visits.
func draftFields(c *metadata.Catalog) map[string][]string {
	out := map[string][]string{}
	for object := range c.RecordObjects() {
		keys, _ := c.RecordFields(object)
		for _, key := range keys {
			f, _, _ := c.RecordField(object, key)
			if f.Type == "uuid" || f.Type == "auto_number" || c.HasComputation(object, key) {
				out[object] = append(out[object], key)
			}
		}
	}
	return out
}

func (r *RecordRepository) DraftRuleStates(ctx context.Context, p iam.Principal, root records.Node, related []records.Node) (map[string]records.RuleState, error) {
	out, err := r.ProjectDraft(ctx, p, root, related, nil)
	return out.RuleStates, err
}

// ProjectDraft evaluates rules and values against the same authorized
// snapshot. Reuse the dependency cache across all requested graph nodes.
// For an edit, only this revision's wire attributes can cause a rejection.
// Reads pass nil and show the inputs of the full draft without rejecting it.
func (r *RecordRepository) ProjectDraft(ctx context.Context, p iam.Principal, root records.Node, related []records.Node, selected map[records.Ref]map[string]any, relatedFields ...string) (records.DraftProjection, error) {
	var out records.DraftProjection
	c := r.snapshot()
	if c == nil {
		return out, records.ErrUnavailable
	}
	if model := r.modelFor(c); model != nil && model.defaultError == nil && len(model.dynamic[root.Object]) == 0 {
		hasResults := func(n records.Node) bool {
			return len(model.dynamic[n.Object]) > 0 || len(model.previewFields[n.Object]) > 0 || n.Version == 0 && len(model.defaults[n.Object]) > 0
		}
		if len(relatedFields) == 0 && !hasResults(root) && !slices.ContainsFunc(related, hasResults) {
			return out, nil
		}
	}
	err := r.run(ctx, p, func(t *recordTx) error {
		var plan *recordGraph
		if root.Version == 0 {
			plan = t.newGraph(records.Ref{Object: root.Object, ID: root.ID})
		}
		g, generated, err := t.normalizedDraftGraph(root, related, plan)
		if err != nil {
			return err
		}
		if plan != nil && selected != nil {
			selected = plan.preparedSelection(g, selected)
		}
		return t.projectDraft(g, generated, selected, relatedFields, &out)
	})
	if err != nil {
		return records.DraftProjection{}, err
	}
	return out, nil
}

func (t *recordTx) projectDraft(g *records.Graph, generated map[records.Ref][]string, selected map[records.Ref]map[string]any, relatedFields []string, out *records.DraftProjection) error {
	var err error
	in := t.ruleInputs(g)
	var refs []records.Ref
	for _, node := range g.Records() {
		ref := node.Ref()
		if len(generated[ref]) != 0 || len(t.previewFields[ref.Object]) != 0 || len(t.dynamic[ref.Object]) != 0 {
			refs = append(refs, ref)
		}
	}
	if err := in.load(refs); err != nil {
		return err
	}
	out.RuleStates, err = in.states(g.Root().Ref())
	if err != nil {
		return err
	}
	for _, ref := range refs {
		if ref != g.Root().Ref() && len(t.dynamic[ref.Object]) > 0 {
			states, err := in.states(ref)
			if err != nil {
				return err
			}
			if len(states) > 0 {
				out.RelatedRuleStates = append(out.RelatedRuleStates, records.NodeRuleStates{Object: ref.Object, ID: ref.ID, RuleStates: states})
			}
		}
		if node, ok := g.Lookup(ref); ok && node.IsDraft() {
			if err := in.projectLinkIssues(ref, out); err != nil {
				return err
			}
		}
		result := records.DraftResult{Object: ref.Object, ID: ref.ID, Values: map[string]any{}}
		for _, attr := range generated[ref] {
			result.Values[attr] = in.values[ref][attr]
		}
		for _, key := range t.previewFields[ref.Object] {
			if !t.cat.HasComputation(ref.Object, key) {
				if v, ok := in.values[ref][key]; ok && in.available(ref, key, key) {
					result.Values[key] = v
				}
				continue
			}
			value, err := in.draftComputed(ref, key)
			switch {
			case errors.Is(err, records.ErrForbidden), errors.Is(err, records.ErrNotFound):
				continue
			case errors.Is(err, records.ErrInvalid):
				problem := records.FieldError{Object: ref.Object, ID: ref.ID, Field: key, Code: "calculation_failed"}
				if errors.Is(err, expressions.ErrDivisionByZero) {
					problem.Code = "calculation_division_by_zero"
				}
				if errors.Is(err, expressions.ErrCalculationOverflow) {
					problem.Code = "calculation_overflow"
				}
				if problem.Code != "calculation_failed" {
					if rec, ok := g.Lookup(ref); ok {
						var submitted []string
						inputs := selected[ref]
						if selected == nil {
							inputs = rec.Assignments()
						}
						for attr := range inputs {
							if input, ok := t.cat.RecordInputField(ref.Object, attr); ok {
								submitted = append(submitted, input)
							}
						}
						problem.CausedBy = t.calculationCauses(ref, key, in.masks[ref], rec.IsDraft(), submitted)
					}
				}
				out.Issues = append(out.Issues, problem)
			case err != nil:
				return err
			default:
				maps.Copy(result.Values, value)
			}
		}
		if len(result.Values) != 0 {
			out.Preview = append(out.Preview, result)
		}
	}
	return in.projectRelatedDraft(out, relatedFields)
}

// Graph consumers address individual attributes. A saved node outside the
// edit graph contributes its authorized projection rather than a new result.
func (in *ruleInputs) computedAttribute(ref records.Ref, field, attr string) (any, error) {
	values := in.values[ref]
	if _, tracked := in.draft.Lookup(ref); tracked {
		var err error
		values, err = in.draftComputed(ref, field)
		if err != nil {
			return nil, err
		}
	} else if err := in.calculationFailures[endpoint{ref, field}]; err != nil {
		return nil, err
	}
	value, ok := values[attr]
	if !ok {
		return nil, records.ErrForbidden
	}
	return value, nil
}

// A draft can reference the same stored calculation via multiple paths.
// Evaluate each dependency once in the private graph. The publisher has
// already rejected dependency cycles.
func (in *ruleInputs) draftComputed(ref records.Ref, field string) (map[string]any, error) {
	ep := endpoint{ref, field}
	if v, ok := in.computed[ep]; ok {
		return v, nil
	}
	if in.computed == nil {
		in.computed = map[endpoint]map[string]any{}
	}
	rec, tracked := in.draft.Lookup(ref)
	if !tracked {
		return nil, records.ErrInvalid
	}
	calc, ok := in.t.cat.Computation(ref.Object, field)
	if !ok {
		return nil, records.ErrInvalid
	}
	f, ft, _ := in.t.cat.RecordField(ref.Object, field)
	if !slices.ContainsFunc(ft.Attributes, func(a metadata.AttributeTemplate) bool {
		return in.available(ref, field, field+a.Suffix)
	}) {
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
			in.computed[ep] = map[string]any{field: v}
			return in.computed[ep], nil
		}
	}
	filter, err := expressions.RollupPredicate(in.t.cat, calc.Filter)
	if err != nil {
		return nil, err
	}
	inputs := map[string]expressions.Value{}
	resolve := func(dep string) (expressions.Value, error) {
		if v, ok := inputs[dep]; ok {
			return v, nil
		}
		if calc.Numerator.Tag != "" && (dep == formula.NumberInput || dep == formula.NumberTextInput) {
			v, err := in.numberInput(ep, rec.IsDraft(), dep, calc.Numerator.Digits)
			if err == nil {
				inputs[dep] = v
			}
			return v, err
		}
		path, err := in.t.cat.CalculationPath(ref.Object, dep)
		if err != nil {
			return expressions.Value{}, err
		}
		data, err := in.resolveFiltered(ref, path, filter)
		if err != nil {
			return expressions.Value{}, err
		}
		inputs[dep] = expressions.Value{Kind: path.Kind, Data: data}
		return inputs[dep], nil
	}
	// Every dependency must be readable, including inputs in an unselected
	// IF branch. The evaluator still skips arithmetic in that branch.
	for _, dep := range calc.Program.Dependencies {
		if _, err := resolve(dep); err != nil {
			return nil, err
		}
	}
	result, err := expressions.EvaluateProgramWithResolver(calc.Program, resolve)
	if err != nil {
		return nil, err
	}
	values := map[string]any{field: result.Data}
	if calc.SettingKind == metadata.FieldFormula {
		values, err = records.FormulaColumns(field, f, ft, result.Data)
		if err != nil {
			return nil, records.ErrInvalid
		}
		for key := range values {
			if !in.available(ref, field, key) {
				delete(values, key)
			}
		}
	}
	in.computed[ep] = values
	return values, nil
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
