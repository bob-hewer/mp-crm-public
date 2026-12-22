package postgres

import (
	"context"
	"errors"
	"maps"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (r *RecordRepository) ValidateEdits(ctx context.Context, p iam.Principal, root records.Node, related []records.Node, selected map[records.Ref]map[string]any) (records.ValidationResult, error) {
	var result records.ValidationResult
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(root.Object, "read"); err != nil {
			return err
		}
		graph, err := records.CommandGraph(t.cat, root, related)
		if err != nil {
			return err
		}
		plan := t.newGraph(graph.Root().Ref())
		if selected != nil {
			issues, err := plan.previewDraft(graph, selected, nil)
			if err != nil {
				return err
			}
			var problems []error
			for i := range issues {
				problems = append(problems, &issues[i])
			}
			if len(problems) > 0 {
				return errors.Join(problems...)
			}
			selected = maps.Clone(selected)
			for _, node := range graph.Records() {
				ref := node.Ref()
				selected[ref] = plan.previewSelection(ref, selected[ref])
			}
		} else if err = plan.checkProposedGraph(graph); err != nil {
			return err
		}
		// Use the exact normalized graph that passed validation. Rebuilding
		// from wire values would discard the preparation and its effects on rules.
		var projection records.DraftProjection
		if err := t.projectDraft(plan.preview, plan.generated, selected, nil, &projection); err != nil {
			return err
		}
		var failures []error
		for i, issue := range projection.Issues {
			if issue.Code == "calculation_overflow" && (selected == nil || len(issue.CausedBy) > 0) {
				failures = append(failures, &projection.Issues[i])
			}
		}
		if len(failures) > 0 {
			return errors.Join(failures...)
		}
		result = records.ValidationResult{SchemaRevision: t.cat.Digest(), Version: root.Version, DraftProjection: projection}
		return nil
	})
	if err != nil {
		return records.ValidationResult{}, err
	}
	return result, nil
}

// Share the command planner and authorized relation projection without
// running save hooks, allocating identities, or executing writes and rolling
// them back. A successful preview cannot reserve a unique value.
func (plan *recordGraph) checkProposedGraph(graph *records.Graph) error {
	t := plan.t
	if err := t.authorizePreviewRows(graph); err != nil {
		return err
	}
	graph, err := plan.planGraphNodes(graph)
	if err != nil {
		return err
	}
	chosen := map[records.Ref]map[string]bool{}
	for _, node := range graph.Records() {
		ref := node.Ref()
		data := plan.nodes[ref.ID].data
		// The graph supplies values to the rule evaluator after codec normalization.
		if err := node.Assign(data.Columns); err != nil {
			return err
		}
		chosen[ref] = map[string]bool{}
		for field := range data.Values {
			chosen[ref][field] = true
		}
	}
	edits := graph.MembershipEdits()
	if len(edits) > 0 {
		targets := map[records.Ref]bool{}
		for _, e := range edits {
			targets[e.Target] = true
		}
		if err := plan.checkTargets(targets); err != nil {
			return err
		}
		for _, e := range edits {
			chosen[e.Anchor][e.Field] = true
			if err := plan.prepareMembership(e); err != nil {
				return err
			}
		}
	}
	if err := plan.previewRelations(graph, nil, chosen, true); err != nil {
		return err
	}
	if err := plan.bindFiles(true); err != nil {
		return err
	}
	prior, err := plan.captureRules()
	if err != nil {
		return err
	}
	plan.preview = graph
	in := t.ruleInputs(graph)
	rulesErr := in.validateRules(prior, nil)
	if rulesErr != nil && len(records.ValidationIssues(rulesErr)) == 0 {
		return rulesErr
	}
	return combineRequirements(rulesErr, plan.previewColumns(in))
}

// Only an explicit membership delta on a saved task may edit this inverse.
// Replacement, draft and integration writes retain the field's read-only policy.
func (t *recordTx) taskSuccessorDelta(object, field string) bool {
	if t.actor.KeyID != "" || object != "Task" || field != "successors" {
		return false
	}
	b, ok := t.cat.RelationBinding(object, field)
	return ok && b.Reversed && b.OwnerObject == "Task" && b.OwnerField == "predecessors" && b.OwnerCardinality == "many" &&
		records.WritableField(t.cat, t.actor, b.OwnerObject, b.OwnerField, false)
}

func (plan *recordGraph) membershipGraph(version int64, edits []records.MembershipEdit) (*records.Graph, error) {
	t, ref := plan.t, plan.root
	if version < 1 || len(edits) == 0 || len(edits) > maxGraphReferences {
		return nil, records.ErrInvalid
	}
	if ref.Object == "User" {
		return plan.userMembershipGraph(version, edits)
	}
	field := edits[0].Field
	if err := t.checkAccess(ref, "update", []string{field}); err != nil {
		return nil, err
	}
	if err := t.checkAccess(ref, "read", []string{field}); err != nil {
		return nil, err
	}
	if err := t.checkRelationMutation(endpoint{ref, field}); err != nil {
		return nil, err
	}
	_, ft, exists := t.cat.RecordField(ref.Object, field)
	if !exists || ft.Relation != "many" && ft.Relation != "parents" {
		return nil, records.ErrInvalid
	}
	plan.successorDelta = t.taskSuccessorDelta(ref.Object, field)
	if !records.ReadableField(t.cat, t.actor, ref.Object, field) || !plan.successorDelta && !records.WritableField(t.cat, t.actor, ref.Object, field, false) {
		return nil, records.ErrForbidden
	}
	if plan.successorDelta {
		visible, err := t.canAddressRelation(endpoint{ref, field})
		if err != nil {
			return nil, err
		}
		if !visible {
			return nil, records.ErrForbidden
		}
	}
	graph, err := records.NewGraph(t.cat, ref.Object, records.Row{ID: ref.ID, Version: version})
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	for _, e := range edits {
		if e.Anchor != ref || e.Field != field || seen[e.Target.ID] || plan.successorDelta && e.Target == ref {
			return nil, records.ErrInvalid
		}
		seen[e.Target.ID] = true
		if err = t.allow(e.Target.Object, "read"); err != nil {
			return nil, err
		}
		if err = graph.EditMembership(ref, field, e.Target, e.Add); err != nil {
			return nil, err
		}
	}
	return graph, nil
}

func (r *RecordRepository) CheckMembership(ctx context.Context, p iam.Principal, ref records.Ref, version int64, edits []records.MembershipEdit) (records.ValidationResult, error) {
	var result records.ValidationResult
	err := r.run(ctx, p, func(t *recordTx) error {
		plan := t.newGraph(ref)
		graph, err := plan.membershipGraph(version, edits)
		if err != nil {
			return err
		}
		if err = plan.checkProposedGraph(graph); err != nil {
			return err
		}
		result.Version = version
		result.SchemaRevision = t.cat.Digest()
		in := t.ruleInputs(plan.preview)
		if err = in.load([]records.Ref{ref}); err != nil {
			return err
		}
		result.RuleStates, err = in.states(ref)
		return err
	})
	return result, err
}

func (r *RecordRepository) ApplyMembership(ctx context.Context, p iam.Principal, ref records.Ref, version int64, edits []records.MembershipEdit) (records.Row, error) {
	var row records.Row
	err := r.runMutation(ctx, p, ref.Object, func(t *recordTx) error {
		plan := t.newGraph(ref)
		graph, err := plan.membershipGraph(version, edits)
		if err != nil {
			return err
		}
		if _, err = plan.persistGraph(graph); err != nil {
			return err
		}
		row, err = t.readLinkResult(ref)
		return err
	})
	if err != nil {
		return records.Row{}, err
	}
	return row, nil
}
