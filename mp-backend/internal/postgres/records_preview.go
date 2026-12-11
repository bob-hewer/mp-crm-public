package postgres

import (
	"context"
	"errors"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func (r *RecordRepository) CanOpenDraft(ctx context.Context, p iam.Principal, object string) error {
	return r.run(ctx, p, func(t *recordTx) error { return t.allow(object, "create") })
}

// PreviewDraft reads the current publication and live constraints without
// inserting identities, executing save rules or reserving unique values.
// The selected map is keyed by submitted wire attributes. The rest of the
// graph supplies context for compound values and same-graph uniqueness.
func (r *RecordRepository) PreviewDraft(ctx context.Context, p iam.Principal, root records.Node, related []records.Node, selected map[records.Ref]map[string]any) ([]records.FieldError, error) {
	var issues []records.FieldError
	err := r.run(ctx, p, func(t *recordTx) error {
		g, err := records.CommandGraph(t.cat, root, related)
		if err != nil {
			return err
		}
		decoded := map[records.Ref]records.Input{}
		chosen := map[records.Ref]map[string]bool{}
		proposed := map[records.Ref]metadata.RowScopes{}
		for _, rec := range g.Records() {
			if err := t.authorizeGraphNode(rec); err != nil {
				return err
			}
			if err := t.allow(rec.Ref().Object, "read"); err != nil {
				return err
			}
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
			in, fields, invalid, err := t.previewDraftNode(rec, selected[rec.Ref()], mask)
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
			links, err := t.previewGraphLinks(g, decoded, ref, chosen[ref])
			if err != nil {
				return err
			}
			issues = append(issues, links...)
			found, err := t.previewUnique(g, decoded, ref, chosen[ref])
			if err != nil {
				return err
			}
			issues = append(issues, found...)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return issues, nil
}

func (t *recordTx) previewDraftNode(rec *records.Record, selected map[string]any, proposed metadata.RowScopes) (records.Input, map[string]bool, []records.FieldError, error) {
	ref := rec.Ref()
	var issues []records.FieldError
	mask := proposed
	if !rec.IsDraft() {
		visible, err := t.readableTrackedRows(ref.Object, []string{ref.ID})
		if err != nil {
			return records.Input{}, nil, nil, err
		}
		var seen bool
		if mask, seen = visible[ref.ID]; !seen {
			return records.Input{}, nil, nil, records.ErrNotFound
		}
	}
	raw := rec.Assignments()
	action := "create"
	if !rec.IsDraft() {
		action = "update"
	}
	fields, chosenFields := map[string]bool{}, map[string]bool{}
	attrs := t.cat.Attributes(ref.Object)
	for _, a := range attrs {
		field := t.defs.Objects[ref.Object].Fields[a.Field]
		ft := t.defs.FieldTypes[field.Type]
		key := a.Key
		if ft.Collection || ft.Relation == "many" || ft.Relation == "parents" {
			key = a.Field
		}
		if _, present := raw[key]; !present {
			continue
		}
		fields[a.Field] = true
		if _, touched := selected[key]; touched {
			chosenFields[a.Field] = true
		}
		canRead := func(m metadata.RowScopes) bool {
			return t.decisions[ref.Object].PermitsValue("read", m, a.Field, a.Key)
		}
		if !records.ReadableField(t.cat, t.actor, ref.Object, a.Field) || !t.cat.AttributeUse(ref.Object, a.Key).Visible || !canRead(mask) || !canRead(proposed) {
			// A stored member is echoed back by the editor. Derived names do not occur in draft input.
			if a.Storage != "derived" {
				return records.Input{}, nil, nil, records.ErrForbidden
			}
		}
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
	in, err := records.DecodeDraftValues(t.cat, t.actor, ref, raw, rec.IsDraft())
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
		if *total > 2048 {
			return records.ErrInvalid
		}
		ep := endpoint{ref, key}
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
		if binding.Reversed || ref.Object == "Group" && binding.InverseField != "" && binding.OwnerCardinality == "many" {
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
		for _, dst := range targets {
			if linked, ok := g.Lookup(dst); ok && linked.IsDraft() {
				continue
			}
			if err := t.readableTarget(dst); err != nil {
				return err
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
