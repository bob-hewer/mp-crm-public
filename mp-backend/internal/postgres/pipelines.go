package postgres

import (
	"context"
	"errors"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/expressions"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
)

var _ pipelines.Repository = (*RecordRepository)(nil)

// Action descriptions are upper bounds. The row version, conditions and
// capacity can only be checked for a particular proposed transition.
func (t *recordTx) pipelineActions(object string) ([]pipelines.Action, error) {
	if t.pipelines[object] == nil {
		return nil, nil
	}
	writable, err := t.readWithWriteScope(object)
	if err != nil || !writable {
		return nil, err
	}
	var actions []pipelines.Action
	root := t.pipelines[object]
	if root.Selector != "" && !records.ReadableField(t.cat, t.actor, object, root.Selector) {
		return nil, nil
	}
	for _, m := range root.Variants() {
		actions = append(actions, t.stageActions(object, m, "", metadata.AnyScope)...)
	}
	return actions, nil
}

func (t *recordTx) stageActions(object string, m *pipelines.Model, from string, mask metadata.RowScopes) []pipelines.Action {
	d := t.decisions[object]
	actions := []pipelines.Action{}
	if !d.Permits("update", mask, "") || !t.cat.FieldSetting(object, m.Field, "/settings/options").Visible {
		return actions
	}
	for _, e := range m.Transitions {
		if (from == "" || e.From == from) && t.canTransition(object, e, mask) {
			a := e.Action
			a.Required = slices.Clone(a.Required)
			actions = append(actions, a)
		}
	}
	return actions
}

func (t *recordTx) canTransition(object string, e pipelines.Transition, mask metadata.RowScopes) bool {
	d := t.decisions[object]
	if !e.Allows(t.membership) {
		return false
	}
	writable := append(e.EffectFields(), t.pipelines[object].Field)
	if t.checkFields(object, d, "update", mask, writable) != nil {
		return false
	}
	for _, field := range writable {
		if !records.WritableField(t.cat, t.actor, object, field, false) {
			return false
		}
		if _, relation := t.cat.RelationBinding(object, field); relation && t.checkFields(object, d, relationAction(d, field), mask, []string{field}) != nil {
			return false
		}
	}
	for _, field := range append(writable, e.Required...) {
		if !records.ReadableField(t.cat, t.actor, object, field) || !d.Permits("read", mask, field) {
			return false
		}
		_, ft, _ := t.cat.RecordField(object, field)
		for _, attr := range ft.Attributes {
			if attr.Storage != "derived" && !d.PermitsValue("read", mask, field, field+attr.Suffix) {
				return false
			}
		}
	}
	return true
}

func (t *recordTx) currentStage(ref records.Ref) (pipelines.State, metadata.RowScopes, error) {
	var state pipelines.State
	if err := t.allow(ref.Object, "read"); err != nil {
		return state, 0, err
	}
	m := t.pipelines[ref.Object]
	if m == nil {
		return state, 0, records.ErrNotFound
	}
	if !records.ReadableField(t.cat, t.actor, ref.Object, m.Field) {
		return state, 0, records.ErrForbidden
	}
	d := t.decisions[ref.Object]
	plan := t.baseSelection(ref.Object)
	needed := d.RequiredScopes("read") | d.RequiredScopes("update") | d.RequiredScopes("assign") | d.RequiredScopes("relate")
	scope := t.scopeExpr(ref.Object, d, needed, &plan.args)
	selector := addArg(&plan.args, m.Key) + "::text"
	if m.Selector != "" {
		if !records.ReadableField(t.cat, t.actor, ref.Object, m.Selector) {
			return state, 0, records.ErrForbidden
		}
		selector = "coalesce(o." + attr(m.Selector) + "," + selector + ")"
	}
	stmt := "SELECT l.version,o." + attr(m.Field) + "," + selector + "," + scope + plan.tables + plan.from + " AND o.id=" + addArg(&plan.args, ref.ID)
	var mask metadata.RowScopes
	if err := t.QueryRow(t.ctx, stmt, plan.args...).Scan(&state.Version, &state.Stage, &state.Pipeline, &mask); err != nil {
		return state, 0, err
	}
	if !d.Permits("read", mask, m.Field) || !d.PermitsValue("read", mask, m.Field, m.Field) {
		return pipelines.State{}, 0, records.ErrForbidden
	}
	if m.Selector != "" && (!d.Permits("read", mask, m.Selector) || !d.PermitsValue("read", mask, m.Selector, m.Selector)) {
		return pipelines.State{}, 0, records.ErrForbidden
	}
	m = m.Select(state.Pipeline)
	if m == nil {
		return pipelines.State{}, 0, records.ErrUnavailable
	}
	stage, ok := m.Stages[state.Stage]
	if !ok {
		return pipelines.State{}, 0, records.ErrUnavailable
	}
	state.ModelRevision = t.cat.Digest()
	state.Field = m.Field
	state.Kind = stage.Kind
	state.Transitions = []pipelines.Action{}
	state.History = []pipelines.Visit{}
	return state, mask, nil
}

func (r *RecordRepository) Pipeline(ctx context.Context, p access.Principal, ref records.Ref, before int64) (pipelines.State, error) {
	if !records.ValidID(ref.ID) || before < 0 || before > records.MaxSafeInteger {
		return pipelines.State{}, records.ErrInvalid
	}
	var state pipelines.State
	err := r.run(ctx, p, func(t *recordTx) error {
		current, mask, err := t.currentStage(ref)
		if err != nil {
			return err
		}
		state = current
		writable, err := t.readWithWriteScope(ref.Object)
		if err != nil {
			return err
		}
		if writable {
			state.Transitions = t.stageActions(ref.Object, t.pipelines[ref.Object].Select(state.Pipeline), state.Stage, mask)
		}
		return t.stageHistory(ref, before, &state)
	})
	if err != nil {
		return pipelines.State{}, err
	}
	return state, nil
}

var errPreviewTransition = errors.New("discard transition preview")

func (r *RecordRepository) Transition(ctx context.Context, p access.Principal, ref records.Ref, cmd pipelines.Command, preview bool) (records.Row, error) {
	if !records.ValidID(ref.ID) || cmd.ModelRevision == "" || cmd.Version < 1 || cmd.Version > records.MaxSafeInteger || cmd.To == "" || preview && r.transaction != nil {
		return records.Row{}, records.ErrInvalid
	}
	var row records.Row
	err := r.runMutation(ctx, p, ref.Object, func(t *recordTx) error {
		state, mask, err := t.currentStage(ref)
		if err != nil {
			return err
		}
		if err := t.checkAccess(ref, "update", []string{state.Field}); err != nil {
			return err
		}
		if state.ModelRevision != cmd.ModelRevision {
			return pipelines.ErrModelRevision
		}
		if state.Version != cmd.Version {
			return records.ErrVersionConflict
		}
		m := t.pipelines[ref.Object].Select(state.Pipeline)
		for _, e := range m.Transitions {
			if e.From != state.Stage || e.To != cmd.To || !t.canTransition(ref.Object, e, mask) {
				continue
			}
			inputValues, err := t.acceptTagNames(ref.Object, cmd.Values)
			if err != nil {
				return err
			}
			values, err := m.Assignments(e, inputValues, t.actor.SubjectID, t.evaluationTime)
			if err != nil {
				return err
			}
			input, err := records.CommandGraph(t.cat, records.Node{Object: ref.Object, ID: ref.ID, Version: cmd.Version, Values: values}, nil)
			if err != nil {
				return err
			}
			g := t.newGraph(ref)
			g.transition = &e
			g.transitionGraph = m
			if _, err = g.persistGraph(input); err != nil {
				return err
			}
			if preview {
				if err := t.previewTaskChanges(); err != nil {
					return err
				}
			}
			row, err = t.readRecord(ref, true)
			if err != nil {
				return err
			}
			if err := t.exposeTagNames(ref.Object, row); err != nil {
				return err
			}
			if preview {
				return errPreviewTransition
			}
			return nil
		}
		// An edge with a private role restriction and a nonexistent edge
		// produce the same result.
		return records.ErrForbidden
	})
	if err != nil && !errors.Is(err, errPreviewTransition) {
		return records.Row{}, err
	}
	return row, nil
}

// Only the transition command may supply a stage on an existing row.
// This check runs for every node, after defaults, graph hooks and field ACLs.
func (g *recordGraph) checkStageAssignment(node *plannedRecord) error {
	m := g.t.pipelines[node.ref.Object]
	if m == nil {
		return nil
	}
	if m.Selector != "" {
		value, assigned := node.data.Columns[m.Selector]
		if assigned && !node.create {
			return records.ErrForbidden
		}
		if node.create {
			selected, _ := value.(string)
			if !assigned || m.Select(selected) == nil {
				return fieldIssue(endpoint{node.ref, m.Selector}, "invalid")
			}
			m = m.Select(selected)
		}
	}
	stage, assigned := node.data.Columns[m.Field]
	if node.create {
		if !assigned {
			return records.ErrForbidden
		}
		if stage != m.Start {
			return fieldIssue(endpoint{node.ref, m.Field}, "pipeline_start_required")
		}
	} else if g.transition != nil && g.root == node.ref {
		if stage != g.transition.To {
			return records.ErrInvalid
		}
	} else if assigned {
		return records.ErrForbidden
	}
	return nil
}

// Evaluate against the same final relationships, values and calculations
// as field validation. Preview performs the identical work and rolls back.
func (g *recordGraph) finishPipelines() error {
	t := g.t
	if len(t.pipelines) == 0 {
		return nil
	}
	inputs := t.ruleInputs(nil)
	type admission struct{ object, origin string }
	entering := map[admission][]string{}
	capacity := map[string]bool{}
	for _, id := range sortedKeys(g.nodes) {
		node := g.nodes[id]
		ref := node.ref
		m := t.pipelines[ref.Object]
		if m == nil {
			continue
		}
		transition := g.transition != nil && ref == g.root
		if !node.create && !transition && !(g.merge != nil && g.merge.restore && ref == g.root) {
			continue
		}
		origin := "restore"
		if node.create || transition {
			if transition {
				m = g.transitionGraph
				origin = "transition"
				if g.transition.Kind == "reopen" {
					origin = "reopen"
				}
			} else {
				origin = "create"
				if m.Selector != "" {
					selected, _ := node.data.Columns[m.Selector].(string)
					m = m.Select(selected)
				}
			}
			if m == nil {
				return records.ErrInvalid
			}
			stage := m.Stages[m.Start]
			required := stage.Required
			var exit *expressions.Predicate
			if transition {
				stage = m.Stages[g.transition.To]
				required = g.transition.Required
				exit = m.Stages[g.transition.From].Exit
				if err := t.leaveStages([]string{ref.ID}); err != nil {
					return err
				}
			}
			if err := inputs.checkStage(ref, m.Field, required, exit, stage.Entry); err != nil {
				return err
			}
		}
		a := admission{ref.Object, origin}
		entering[a] = append(entering[a], id)
		capacity[ref.Object] = true
	}
	// A reassignment can be submitted from the inverse endpoint or from
	// an ordinary edit without an explicit stage or even a tracked card.
	for ep := range g.single {
		if m := t.pipelines[ep.anchor.Object]; m != nil {
			for _, graph := range m.Variants() {
				if ep.field == graph.Assignee {
					capacity[ep.anchor.Object] = true
				}
			}
		}
	}
	for _, object := range sortedKeys(capacity) {
		if err := checkPipelineCapacity(t.ctx, t.Tx, object, t.pipelines[object]); err != nil {
			return err
		}
		for _, origin := range []string{"create", "transition", "reopen", "restore"} {
			if ids := entering[admission{object, origin}]; len(ids) > 0 {
				if err := t.enterStages(object, ids, origin); err != nil {
					return err
				}
			}
		}
	}
	if e := g.transition; e != nil {
		for _, process := range e.Hooks {
			if err := t.requestPipelineWorkflow(process, g.root, e.From, e.To); err != nil {
				return err
			}
		}
	}
	return nil
}

func (in *ruleInputs) checkStage(ref records.Ref, field string, required []string, exit, entry *expressions.Predicate) error {
	if len(required) == 0 && exit == nil && entry == nil {
		return nil
	}
	if err := in.load([]records.Ref{ref}); err != nil {
		return err
	}
	var issues []error
	for _, key := range required {
		var present bool
		if _, relation := in.t.cat.RelationBinding(ref.Object, key); relation {
			links, err := in.links(ref, key)
			if err != nil {
				return err
			}
			present = len(links) != 0
		} else {
			value, readable, err := records.ReadFieldValue(in.t.cat, ref.Object, key, in.values[ref])
			if err != nil {
				return err
			}
			if !readable {
				return records.ErrForbidden
			}
			present = !value.Empty()
		}
		if !present {
			issues = append(issues, &records.FieldError{Object: ref.Object, ID: ref.ID, Field: key, Code: "required", CausedBy: []records.IssueCause{{Object: ref.Object, ID: ref.ID, Field: field, Action: "update"}}})
		}
	}
	for _, check := range []struct {
		predicate *expressions.Predicate
		code      string
	}{{exit, "pipeline_exit"}, {entry, "pipeline_entry"}} {
		ok, err := in.match(ref, records.Ref{}, check.predicate)
		if err != nil {
			return err
		}
		if !ok {
			issues = append(issues, fieldIssue(endpoint{ref, field}, check.code))
		}
	}
	return errors.Join(issues...)
}
