package postgres

import (
	"context"
	"slices"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// ChangeLink updates one membership under the anchor's version fence. It shares
// physical relation writes and inverse, audit and requiredness checks with graph saves.
func (r *RecordRepository) ChangeLink(ctx context.Context, p iam.Principal, object, id, field string, requested records.Ref, add bool, version int64) (records.Row, error) {
	if !records.ValidID(id) || !records.ValidID(requested.ID) || version < 1 {
		return records.Row{}, records.ErrInvalid
	}
	var row records.Row
	err := r.runMutation(ctx, p, object, func(t *recordTx) error {
		if err := t.allow(object, "update"); err != nil {
			return err
		}
		if err := t.allow(object, "read"); err != nil {
			return err
		}
		b, ok := t.cat.RelationBinding(object, field)
		if !ok {
			return records.ErrNotFound
		}
		if !records.WritableField(t.cat, p, object, field, false) || !records.ReadableField(t.cat, p, object, field) {
			return records.ErrForbidden
		}
		target := requested
		if target.Object == "" {
			target.Object = b.TargetObject
		}
		if !slices.Contains(t.defs.Objects[object].Relations[field].Targets, target.Object) {
			return records.ErrInvalid
		}
		if err := t.allow(target.Object, "read"); err != nil {
			return err
		}
		anchor := records.Ref{Object: object, ID: id}
		if err := t.checkAccess(anchor, "update", []string{field}); err != nil {
			return err
		}
		if err := t.checkRelationMutation(endpoint{anchor, field}); err != nil {
			return err
		}
		if err := t.checkAccess(anchor, "read", []string{field}); err != nil {
			return err
		}
		if err := t.readableTarget(target); err != nil {
			return err
		}
		current, err := t.members(anchor, field)
		if err != nil {
			return err
		}
		if slices.Contains(current, target) == add {
			// A no-op bypasses graph persistence, which normally locks and
			// validates the version before any rules or writes.
			if err := t.checkVersion(anchor, version); err != nil {
				return err
			}
			if err := t.requireRelation(endpoint{anchor, field}); err != nil {
				return err
			}
			if err := t.checkRetainedInverse(endpoint{anchor, field}, target); err != nil {
				return err
			}
		} else {
			graph, err := records.NewGraph(t.cat, object, records.Row{ID: id, Version: version})
			if err != nil {
				return err
			}
			if err = graph.EditMembership(anchor, field, target, add); err != nil {
				return err
			}
			// Reuse only facts checked in this transaction. Rules may add
			// other endpoints, and final authorization reads the new state.
			plan := t.newGraph(anchor)
			plan.readable[target] = true
			plan.baselines[endpoint{anchor, field}] = current
			if _, err := plan.persistGraph(graph); err != nil {
				return err
			}
		}
		row, err = t.readLinkResult(anchor)
		if err != nil {
			return err
		}
		return t.exposeTagNames(object, row)
	})
	if err != nil {
		return records.Row{}, err
	}
	return row, nil
}

// Incremental links share graph authorization and publication. Only the
// requested member is changed, including when part of an endpoint is hidden.
func (g *recordGraph) prepareMembership(e records.MembershipEdit) error {
	t := g.t
	ep := endpoint{e.Anchor, e.Field}
	_, localType, ok := t.cat.RecordField(e.Anchor.Object, e.Field)
	if !ok || localType.Relation == "" {
		return records.ErrNotFound
	}
	// Scope the inverse exception to the submitted root. Hook-created
	// nodes and other relations still go through their normal write policy.
	inverse := g.successorDelta && e.Anchor == g.root && e.Field == "successors" && !g.isNew(e.Target)
	if !inverse && !records.WritableField(t.cat, t.actor, e.Anchor.Object, e.Field, false) {
		return records.ErrForbidden
	}
	if err := t.checkAccess(e.Anchor, "update", []string{e.Field}); err != nil {
		return err
	}
	if err := t.checkRelationMutation(ep); err != nil {
		return err
	}
	current, err := g.baseline(ep)
	if err != nil {
		return err
	}
	if slices.Contains(current, e.Target) == e.Add {
		if g.isNew(e.Target) {
			field, err := t.oppositeWriteField(ep, e.Target)
			if err != nil || field == "" {
				return err
			}
			if !records.WritableField(t.cat, t.actor, e.Target.Object, field, true) {
				return records.ErrForbidden
			}
			return t.allow(e.Target.Object, "create")
		}
		return t.checkRetainedInverse(ep, e.Target)
	}
	if e.Add && (localType.Relation == "one" || localType.Relation == "parent") {
		for _, old := range current {
			if err := g.edit(ep, old, false); err != nil {
				return err
			}
		}
	}
	if err := g.edit(ep, e.Target, e.Add); err != nil {
		return err
	}
	g.changed[e.Anchor] = true
	return nil
}
