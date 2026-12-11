package postgres

import (
	"context"
	"errors"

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
		for _, rec := range g.Records() {
			in, fields, invalid, err := t.previewDraftNode(rec, selected[rec.Ref()])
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
			if err := t.checkDraftRelations(g, rec, decoded[ref], &total); err != nil {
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

func (t *recordTx) previewDraftNode(rec *records.Record, selected map[string]any) (records.Input, map[string]bool, []records.FieldError, error) {
	ref := rec.Ref()
	var issues []records.FieldError
	var err error
	if err := t.authorizeGraphNode(rec); err != nil {
		return records.Input{}, nil, nil, err
	}
	if err := t.allow(ref.Object, "read"); err != nil {
		return records.Input{}, nil, nil, err
	}
	mask := anyScope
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
		if !records.ReadableField(t.cat, t.actor, ref.Object, a.Field) || !t.cat.AttributeUse(ref.Object, a.Key).Visible || !t.decisions[ref.Object].permitsValue("read", mask, a.Field, a.Key) {
			// A stored member is echoed back by the editor. Derived names do not occur in draft input.
			if a.Storage != "derived" {
				return records.Input{}, nil, nil, records.ErrForbidden
			}
		}
	}

	if rec.IsDraft() {
		err = t.checkFields(ref.Object, t.decisions[ref.Object], action, anyScope, sortedKeys(fields))
	} else {
		err = t.checkAccess(ref, action, sortedKeys(fields))
	}
	if err != nil {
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
func (t *recordTx) checkDraftRelations(g *records.Graph, rec *records.Record, in records.Input, total *int) error {
	ref := rec.Ref()
	for _, key := range sortedKeys(in.Relations) {
		targets := in.Relations[key]
		*total += len(targets)
		if *total > 2048 {
			return records.ErrInvalid
		}
		ep := endpoint{ref, key}
		if rec.IsDraft() {
			d := t.decisions[ref.Object]
			act := "relate"
			if key == d.OwnerField || key == d.GroupField {
				act = "assign"
			}
			if err := t.allow(ref.Object, act); err != nil {
				return err
			}
			if err := t.checkFields(ref.Object, d, act, anyScope, []string{key}); err != nil {
				return err
			}
		} else if err := t.checkRelationMutation(ep); err != nil {
			return err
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
