package postgres

import (
	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/records"
)

// An explicit replacement on either side of a paired 1:1 supersedes even
// dormant links. Do not feed tombstones into the active graph, its rules or
// its response. Authorize the physical edits and advance their own versions.
func (g *recordGraph) releaseTrashedOwners(plan relationPlan) error {
	// Merge redirects inactive owners explicitly.
	if g.merge != nil {
		return nil
	}
	t := g.t
	type key struct{ object, field string }
	targets := map[key][]string{}
	for ep := range plan.touched {
		b, ok := t.cat.RelationBinding(ep.anchor.Object, ep.field)
		if !ok || !b.Reversed || g.isNew(ep.anchor) {
			continue
		}
		_, ft, _ := t.cat.RecordField(ep.anchor.Object, ep.field)
		if ft.Relation != "one" {
			continue
		}
		k := key{b.OwnerObject, b.OwnerField}
		targets[k] = append(targets[k], ep.anchor.ID)
	}
	for k, ids := range targets {
		table, column := objectTable(k.object), attr(k.field+"Id")
		rows, err := t.Query(t.ctx, "SELECT o.id::text FROM "+table+" o JOIN "+lifecycle+" l USING(id) WHERE o."+column+"=ANY($1::text[]::uuid[]) AND l.deleted_at IS NOT NULL ORDER BY o.id FOR UPDATE OF l", ids)
		if err != nil {
			return err
		}
		owners, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		if len(owners) == 0 {
			continue
		}
		if !records.WritableField(t.cat, t.actor, k.object, k.field, false) {
			return records.ErrForbidden
		}
		for _, id := range owners {
			r := records.Ref{Object: k.object, ID: id}
			if err = t.checkAccess(r, "read", []string{k.field}); err != nil {
				return err
			}
			if err = t.checkAccess(r, "update", []string{k.field}); err != nil {
				return err
			}
			if err = t.checkRelationMutation(endpoint{r, k.field}); err != nil {
				return err
			}
		}
		if err = t.captureRelation(k.object, k.field, owners); err != nil {
			return err
		}
		if _, err = t.Exec(t.ctx, "UPDATE "+table+" SET "+column+"=NULL WHERE id=ANY($1::text[]::uuid[])", owners); err != nil {
			return err
		}
		if err = t.bumpRecords(k.object, owners); err != nil {
			return err
		}
	}
	return nil
}
