package postgres

import (
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

type graphNeighbors map[string][]string

func (n graphNeighbors) connect(a, b string) {
	n[a] = append(n[a], b)
	n[b] = append(n[b], a)
}
func (n graphNeighbors) reachable(root string) map[string]bool {
	seen := map[string]bool{root: true}
	work := []string{root}
	for len(work) > 0 {
		id := work[0]
		work = work[1:]
		for _, next := range n[id] {
			if !seen[next] {
				seen[next] = true
				work = append(work, next)
			}
		}
	}
	return seen
}

// Existing nodes may explicitly leave a graph during a save. New nodes must
// have a path to the root through links that survive that same save.
func (g *recordGraph) checkConnectivity(final graphNeighbors) error {
	if len(final.reachable(g.root.ID)) == len(g.nodes) {
		return nil
	}
	existing := map[string][]string{}
	count := 0
	for _, n := range g.nodes {
		if !n.create {
			existing[n.ref.Object] = append(existing[n.ref.Object], n.ref.ID)
			count++
		}
	}
	disconnected := fmt.Errorf("%w: record outside root graph", records.ErrInvalid)
	if count < 2 {
		return disconnected
	}
	visible := map[string]map[string]metadata.RowScopes{}
	for object, ids := range existing {
		rows, err := g.t.readableTrackedRows(object, ids)
		if err != nil {
			return err
		}
		visible[object] = rows
	}
	removed := graphNeighbors{}
	for object, rows := range visible {
		for field, rel := range g.t.defs.Objects[object].Relations {
			var targets []string
			for _, obj := range rel.Targets {
				for id := range visible[obj] {
					targets = append(targets, id)
				}
			}
			if len(targets) == 0 || !records.ReadableField(g.t.cat, g.t.actor, object, field) {
				continue
			}
			var sources []string
			for id, mask := range rows {
				if g.t.relationIdentityVisible(object, field, mask) {
					sources = append(sources, id)
				}
			}
			if len(sources) == 0 {
				continue
			}
			b, _ := g.t.cat.RelationBinding(object, field)
			members, err := g.t.membersBetween(sources, b, targets)
			if err != nil {
				return err
			}
			for id, refs := range members {
				for _, r := range refs {
					if g.retained(b, records.Ref{Object: object, ID: id}, r) {
						final.connect(id, r.ID)
					} else {
						removed.connect(id, r.ID)
					}
				}
			}
		}
	}
	survives := final.reachable(g.root.ID)
	for id, n := range g.nodes {
		if n.create && !survives[id] {
			return disconnected
		}
	}
	for id, old := range removed {
		final[id] = append(final[id], old...)
	}
	if len(final.reachable(g.root.ID)) != len(g.nodes) {
		return disconnected
	}
	return nil
}

// A projected label alone cannot disclose a relation's ID or type.
func (t *recordTx) relationIdentityVisible(object, field string, mask metadata.RowScopes) bool {
	_, ft, _ := t.cat.RecordField(object, field)
	for _, a := range ft.Attributes {
		if a.Role != "id" && a.Role != "type" {
			continue
		}
		attribute := field + a.Suffix
		if !t.cat.AttributeUse(object, attribute).Visible || !t.decisions[object].PermitsValue("read", mask, field, attribute) {
			return false
		}
	}
	return records.ReadableField(t.cat, t.actor, object, field)
}

func (g *recordGraph) retained(b metadata.RelationBinding, anchor, target records.Ref) bool {
	if b.Reversed {
		anchor, target = target, anchor
	}
	owner := endpoint{anchor, b.OwnerField}
	if next, edited := g.single[owner]; edited {
		return next == target
	}
	if present, edited := g.edges[edge{owner, target}]; edited {
		return present
	}
	return true
}

// authorizeGraphNode already checked lifecycle and optimistic versions. Limit
// the stored-link search to endpoints visible in this transaction's row scopes.
func (t *recordTx) readableTrackedRows(obj string, ids []string) (map[string]metadata.RowScopes, error) {
	out := map[string]metadata.RowScopes{}
	if err := t.allow(obj, "read"); errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) {
		return out, nil
	} else if err != nil {
		return nil, err
	}
	d := t.decisions[obj]
	if d.Admin && !taskPrivateObject(obj) {
		for _, id := range ids {
			out[id] = metadata.ScopeAll
		}
		return out, nil
	}
	args := []any{ids}
	mask := t.scopeExpr(obj, d, d.RequiredScopes("read"), &args)
	rows, err := t.Query(t.ctx, "SELECT o.id::text,"+mask+" FROM "+objectTable(obj)+" o WHERE o.id IN (SELECT unnest($1::text[])::uuid)", args...)
	if err != nil {
		return nil, err
	}
	var id string
	var matched metadata.RowScopes
	_, err = pgx.ForEachRow(rows, []any{&id, &matched}, func() error {
		if d.Permits("read", matched, "") {
			out[id] = matched
		}
		return nil
	})
	return out, err
}
