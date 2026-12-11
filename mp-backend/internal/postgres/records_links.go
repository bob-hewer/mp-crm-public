package postgres

import (
	"context"
	"slices"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// ChangeLink updates one membership under the anchor's version fence. It shares
// physical relation writes and inverse, audit and requiredness checks with graph saves.
func (r *RecordRepository) ChangeLink(ctx context.Context, p iam.Principal, object, id, field string, target records.Ref, add bool, version int64) (records.Row, error) {
	if !records.ValidID(id) || !records.ValidID(target.ID) || version < 1 {
		return records.Row{}, records.ErrInvalid
	}
	var row records.Row
	err := r.run(ctx, p, func(t *recordTx) error {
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
		if err := t.checkVersion(anchor, version); err != nil {
			return err
		}
		current, err := t.members(anchor, field)
		if err != nil {
			return err
		}
		if slices.Contains(current, target) != add {

			g := t.newGraph(anchor)
			ep := endpoint{anchor, field}
			if add && !b.Reversed && (b.OwnerCardinality == "one" || b.OwnerCardinality == "parent") {
				for _, old := range current {
					if err := g.edit(ep, old, false); err != nil {
						return err
					}
				}
			}
			if err := g.edit(ep, target, add); err != nil {
				return err
			}
			g.changed[anchor] = true
			if err := g.write(); err != nil {
				return err
			}
			if err := t.checkAccess(anchor, "update", []string{field}); err != nil {
				return err
			}
			if err := t.checkRelationMutation(ep); err != nil {
				return err
			}
		}
		row, err = t.read(anchor)
		return err
	})
	if err != nil {
		return records.Row{}, err
	}
	return row, nil
}
