package postgres

import (
	"context"
	"errors"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (r *RecordRepository) CanOpenDraft(ctx context.Context, p iam.Principal, object string, relatedFields ...string) error {
	return r.run(ctx, p, func(t *recordTx) error {
		if err := t.allow(object, "create"); err != nil || len(relatedFields) == 0 {
			return err
		}
		// Reject invalid paths before allocating an owner draft or reserving a number.
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		_, err := t.displayPlan(object, relatedFields)
		return err
	})
}

// Rule states and query substitutions evaluate a detached copy. As in a
// single-field preview, unrelated invalid edits must not block evaluation.
// Field diagnostics belong to preview and save, after authorization.
func (t *recordTx) normalizedDraftGraph(root records.Node, related []records.Node, projection *recordGraph) (*records.Graph, map[records.Ref][]string, error) {
	g, err := records.CommandGraph(t.cat, root, related)
	if err != nil {
		return nil, nil, err
	}
	if projection != nil {
		g, err = t.taskPlacements(g)
		if err != nil {
			return nil, nil, err
		}
	}
	generated, err := t.applyDefaults(g)
	if err != nil {
		return nil, nil, err
	}
	// A draft read (including the post-reservation PATCH projection) uses
	// the pure preparation on a private graph. It never schedules hooks or
	// replaces the editable values used as query source bindings.
	if projection != nil {
		g, err = projection.prepareColumns(g)
		if err != nil {
			return nil, nil, err
		}
	}
	for _, rec := range g.Records() {
		_, err := t.decoder.NormalizeDraftRecord(t.actor, rec)
		if err != nil && (!errors.Is(err, records.ErrInvalid) || len(records.ValidationIssues(err)) == 0) {
			return nil, nil, err
		}
	}
	return g, generated, nil
}

// Read access can be narrower than update access. Authorize all persisted
// participants before comparing any versions or calculating field errors.
// The normal version checks also verify lifecycle for unrestricted readers.
func (t *recordTx) authorizePreviewRows(g *records.Graph) error {
	byObject := map[string][]string{}
	for _, node := range g.Records() {
		ref := node.Ref()
		if err := t.allow(ref.Object, "read"); err != nil {
			return err
		}
		d := t.decisions[ref.Object]
		if node.IsDraft() || d.Scopes("read")&metadata.ScopeAll != 0 && !taskPrivateObject(ref.Object) && !reservationObject(ref.Object) {
			continue
		}
		byObject[ref.Object] = append(byObject[ref.Object], ref.ID)
	}
	for _, object := range sortedKeys(byObject) {
		if err := t.checkReadableTargets(object, byObject[object]); err != nil {
			return err
		}
	}
	return nil
}

// PreviewDraft reads the current publication and live constraints without
// inserting identities, executing save rules or reserving unique values.
// The selected map is keyed by submitted wire attributes. The rest of the
// graph supplies context for compound values and same-graph uniqueness.
func (r *RecordRepository) PreviewDraft(ctx context.Context, p iam.Principal, root records.Node, related []records.Node, selected map[records.Ref]map[string]any, relatedFields ...string) ([]records.FieldError, error) {
	var issues []records.FieldError
	err := r.run(ctx, p, func(t *recordTx) error {
		g, err := records.CommandGraph(t.cat, root, related)
		if err != nil {
			return err
		}
		issues, err = t.newGraph(g.Root().Ref()).previewDraft(g, selected, relatedFields)
		return err
	})
	return issues, err
}

func (plan *recordGraph) previewDraft(g *records.Graph, selected map[records.Ref]map[string]any, relatedFields []string) ([]records.FieldError, error) {
	t := plan.t
	var issues []records.FieldError
	err := func() error {
		if err := t.authorizePreviewRows(g); err != nil {
			return err
		}
		g, err := t.taskPlacements(g)
		if err != nil {
			return err
		}
		if plan.generated, err = t.applyDefaults(g); err != nil {
			return err
		}
		if _, err := t.displayPlan(plan.root.Object, relatedFields); err != nil {
			return err
		}
		for _, rec := range g.Records() {
			if err := t.authorizeGraphAccess(rec); err != nil {
				return err
			}
			ref := rec.Ref()
			if !rec.IsDraft() {
				version, err := t.recordVersion(ref, false)
				if err != nil {
					return err
				}
				if version != rec.Version() {
					return records.ErrVersionConflict
				}
			}
		}
		g, err = plan.prepareColumns(g)
		if err != nil {
			return err
		}
		plan.preview = g
		decoded := map[records.Ref]records.Input{}
		chosen := map[records.Ref]map[string]bool{}
		proposed := map[records.Ref]metadata.RowScopes{}
		var tags tagEdits
		for _, rec := range g.Records() {
			ref := rec.Ref()
			fieldsToCheck := plan.previewSelection(ref, selected[ref])
			action := "update"
			if rec.IsDraft() {
				action = "create"
			}
			d := t.decisions[rec.Ref().Object]
			mask, err := t.proposedScopes(g, rec.Ref(), rec.IsDraft(), d, d.RequiredScopes(action)|d.RequiredScopes("read")|d.RequiredScopes("assign")|d.RequiredScopes("relate"))
			if err != nil {
				return err
			}
			proposed[rec.Ref()] = mask
			if field := t.cat.TagField(ref.Object); field != "" {
				if _, ok := fieldsToCheck[field]; ok {
					tags.add(rec, field)
				}
			}
			in, fields, invalid, err := t.previewDraftNode(rec, fieldsToCheck, mask)
			if err != nil {
				return err
			}
			decoded[rec.Ref()] = in
			chosen[rec.Ref()] = fields
			issues = append(issues, invalid...)
		}
		total := 0
		for _, rec := range g.Records() {
			ref := rec.Ref()
			if err := t.checkDraftRelations(g, rec, decoded[ref], proposed[ref], &total); err != nil {
				return err
			}
			plan.nodes[ref.ID] = &plannedRecord{ref: ref, create: rec.IsDraft(), data: decoded[ref]}
		}
		err = plan.previewRelations(g, proposed, chosen, false)
		if err == nil {
			err = plan.bindFiles(true)
		}
		if err == nil && len(issues) == 0 {
			err = t.validateTags(tags)
		}
		details := records.ValidationIssues(err)
		if err != nil && len(details) == 0 {
			return err
		}
		issues = append(issues, details...)
		inputs := t.ruleInputs(g)
		var rulesErr error
		if len(issues) == 0 && len(t.dynamic) > 0 {
			prior, err := plan.captureRules()
			if err != nil {
				return err
			}
			rulesErr = inputs.validateRules(prior, chosen)
			if rulesErr != nil && len(records.ValidationIssues(rulesErr)) == 0 {
				return rulesErr
			}
		}
		if len(issues) == 0 {
			err = combineRequirements(rulesErr, inputs.checkColumns(plan.columns, chosen))
			details := records.ValidationIssues(err)
			if err != nil && len(details) == 0 {
				return err
			}
			issues = append(issues, details...)
		}
		return nil
	}()
	if err != nil {
		return nil, err
	}
	return issues, nil
}

func (t *recordTx) previewDraftNode(rec *records.Record, selected map[string]any, proposed metadata.RowScopes) (records.Input, map[string]bool, []records.FieldError, error) {
	ref := rec.Ref()
	var issues []records.FieldError
	mask := proposed
	action := "create"
	if !rec.IsDraft() {
		action = "update"
		var err error
		mask, err = t.draftStoredReadScope(ref)
		if err != nil {
			return records.Input{}, nil, nil, err
		}
	}
	raw := rec.Assignments()
	fields, chosenFields, err := t.draftReadableFields(ref, raw, selected, mask, proposed)
	if err != nil {
		return records.Input{}, nil, nil, err
	}

	written := sortedKeys(fields)
	if !rec.IsDraft() {
		if err := t.checkAccess(ref, action, written); err != nil {
			return records.Input{}, nil, nil, err
		}
	}
	if err := t.checkFields(ref.Object, t.decisions[ref.Object], action, proposed, written); err != nil {
		return records.Input{}, nil, nil, err
	}
	in, err := t.decoder.NormalizeDraftRecord(t.actor, rec)
	if err != nil {
		detail := records.ValidationIssues(err)
		if !errors.Is(err, records.ErrInvalid) || len(detail) == 0 {
			return records.Input{}, nil, nil, err
		}
		for _, e := range detail {
			if e.Code == "unknown_attribute" {
				return records.Input{}, nil, nil, &e
			}
			if chosenFields[e.Field] {
				issues = append(issues, e)
			}
		}
	}
	return in, chosenFields, issues, nil
}
func (t *recordTx) checkDraftRelations(g *records.Graph, rec *records.Record, in records.Input, proposed metadata.RowScopes, total *int) error {
	ref := rec.Ref()
	for _, key := range sortedKeys(in.Relations) {
		targets := in.Relations[key]
		*total += len(targets)
		ep := endpoint{ref, key}
		if *total > maxGraphReferences {
			return fieldIssue(ep, "relation_limit")
		}
		if !rec.IsDraft() {
			if err := t.checkRelationMutation(ep); err != nil {
				return err
			}
		}
		d := t.decisions[ref.Object]
		act := relationAction(d, key)
		if err := t.allow(ref.Object, act); err != nil {
			return err
		}
		if err := t.checkFields(ref.Object, d, act, proposed, []string{key}); err != nil {
			return err
		}
		// Check changes from either direction. A replacement can discard
		// previous members as well as add or retain explicitly named ones.
		binding, _ := t.cat.RelationBinding(ref.Object, key)
		if ep.symmetricTaskLink() || binding.Reversed || ref.Object == "Group" && binding.InverseField != "" && binding.OwnerCardinality == "many" {
			affected := map[records.Ref]bool{}
			if !rec.IsDraft() {
				stored, err := t.members(ref, key)
				if err != nil {
					return err
				}
				for _, other := range stored {
					affected[other] = true
				}
			}
			for _, other := range targets {
				affected[other] = true
			}
			for other := range affected {
				if err := t.checkDraftOtherEndpoint(g, ep, other); err != nil {
					return err
				}
			}
		}

	}
	return nil
}

func (t *recordTx) checkDraftOtherEndpoint(g *records.Graph, anchor endpoint, target records.Ref) error {
	field, err := t.oppositeWriteField(anchor, target)
	if err != nil || field == "" {
		return err
	}
	r, tracked := g.Lookup(target)
	fresh := tracked && r.IsDraft()
	if !records.WritableField(t.cat, t.actor, target.Object, field, fresh) {
		return records.ErrForbidden
	}
	operation := "create"
	if !fresh {
		operation = "update"
		if err := t.checkOtherEndpoint(anchor, target, false); err != nil {
			return err
		}
	}
	d, err := t.decision(target.Object)
	if err != nil {
		return err
	}
	change := relationAction(d, field)
	if err := t.allow(target.Object, operation); err != nil {
		return err
	}
	if err := t.allow(target.Object, change); err != nil {
		return err
	}
	mask, err := t.proposedScopes(g, target, fresh, d, d.RequiredScopes(operation)|d.RequiredScopes(change))
	if err != nil {
		return err
	}
	if err := t.checkFields(target.Object, d, operation, mask, []string{field}); err != nil {
		return err
	}
	return t.checkFields(target.Object, d, change, mask, []string{field})
}
