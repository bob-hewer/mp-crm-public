package postgres

import (
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Group references by owning record. The graph updates active owners with
// the survivor. Tombstones retain their lifecycle and move their stored links.
func (t *recordTx) mergeLinks(object, sourceID, targetID string, plan *mergePlan) (nodes []records.Node, err error) {
	plan.inactive = map[metadata.RelationBinding][]string{}
	// Neither an inaccessible owner nor an inaccessible member may be named.
	defer func() {
		if errors.Is(err, records.ErrForbidden) || errors.Is(err, records.ErrNotFound) || errors.Is(err, records.ErrInvalid) {
			nodes, err = nil, records.ErrConflict
		}
	}()
	if sourceID == targetID {
		return nil, records.ErrConflict
	}
	source := records.Ref{Object: object, ID: sourceID}
	target := records.Ref{Object: object, ID: targetID}
	graph, err := records.NewGraph(t.cat, object, records.Row{ID: targetID})
	if err != nil {
		return nil, err
	}
	// Match recordGraph.prepare's reference budget. The full graph also counts
	// any outgoing assignments on the survivor.
	remaining := maxGraphReferences
	targets := map[records.Ref]bool{}
	for _, owner := range sortedKeys(t.defs.Objects) {
		relations := t.defs.Objects[owner].Relations
		for _, field := range sortedKeys(relations) {
			if !slices.Contains(relations[field].Targets, object) {
				continue
			}
			binding, ok := t.cat.RelationBinding(owner, field)
			if !ok {
				return nil, records.ErrConflict
			}
			// Inverse fields are projections of outgoing links, not another FK.
			if binding.Reversed {
				continue
			}
			versions, inactive, err := t.mergeLinkOwners(binding, sourceID)
			if err != nil {
				return nil, err
			}
			// A link between the two merging tasks disappears with the
			// duplicate. Redirecting it would link the survivor to itself.
			if owner == object && (endpoint{target, field}).symmetricTaskLink() {
				delete(versions, targetID)
			}
			if len(versions)+len(inactive) > records.MaxRelated || slices.Contains(inactive, sourceID) || slices.Contains(inactive, targetID) {
				return nil, records.ErrConflict
			}
			if len(versions)+len(inactive) == 0 {
				continue
			}
			if key := binding.InverseFor(object); key != "" {
				for _, ref := range []records.Ref{source, target} {
					visible, err := t.canAddressRelation(endpoint{ref, key})
					if err != nil {
						return nil, err
					}
					if !visible {
						return nil, records.ErrConflict
					}
				}
			}
			if len(inactive) > 0 {
				if err := t.checkInactiveOwners(binding, inactive); err != nil {
					return nil, err
				}
				plan.inactive[binding] = inactive
				remaining -= len(inactive)
				if remaining < 0 {
					return nil, records.ErrConflict
				}
			}
			if len(versions) == 0 {
				continue
			}
			if versions[sourceID] != 0 || versions[targetID] != 0 {
				return nil, records.ErrConflict
			}
			ids := sortedKeys(versions)
			if err := t.trackMergeOwners(graph, binding, target, ids, versions); err != nil {
				return nil, err
			}
			var members map[string][]records.Ref
			if binding.OwnerCardinality == "many" || binding.OwnerCardinality == "parents" {
				members, err = t.membersByAnchor(ids, binding)
				if err != nil {
					return nil, err
				}
			}
			for _, id := range ids {
				wanted := []records.Ref{target}
				if members != nil {
					wanted = members[id]
					if slices.Contains(wanted, target) {
						wanted = slices.DeleteFunc(wanted, func(ref records.Ref) bool { return ref == source })
					} else if at := slices.Index(wanted, source); at >= 0 {
						wanted[at] = target
					}
				}
				remaining -= len(wanted)
				if remaining < 0 {
					return nil, records.ErrConflict
				}
				if !plan.sourceDeleted {
					targets[source] = true
				}
				for _, member := range wanted {
					targets[member] = true
				}
				if err := graph.SetLinks(records.Ref{Object: owner, ID: id}, field, wanted...); err != nil {
					return nil, err
				}
			}
		}
	}
	if err := t.newGraph(target).checkTargets(targets); err != nil {
		return nil, err
	}
	for _, rec := range graph.Records()[1:] {
		nodes = append(nodes, records.Node{Object: rec.Ref().Object, ID: rec.Ref().ID, Version: rec.Version(), Values: rec.Assignments()})
	}
	return nodes, nil
}

// Bound the reverse lookup even for a duplicate with millions of dependants.
func (t *recordTx) mergeLinkOwners(binding metadata.RelationBinding, sourceID string) (map[string]int64, []string, error) {
	table, owner, member := relationStorage(binding)
	stmt := "SELECT e." + owner + "::text,coalesce(l.version,0),l.deleted_at IS NOT NULL FROM " + table + " e LEFT JOIN " + lifecycle + " l ON l.id=e." + owner +
		" WHERE e." + member + "=$1 LIMIT $2"
	rows, err := t.Query(t.ctx, stmt, sourceID, records.MaxRelated+1)
	if err != nil {
		return nil, nil, err
	}
	versions := map[string]int64{}
	var inactive []string
	var id string
	var version int64
	var deleted bool
	_, err = pgx.ForEachRow(rows, []any{&id, &version, &deleted}, func() error {
		if deleted {
			inactive = append(inactive, id)
		} else {
			versions[id] = version
		}
		return nil
	})
	return versions, inactive, err
}

func (t *recordTx) trackMergeOwners(graph *records.Graph, binding metadata.RelationBinding, target records.Ref, ids []string, versions map[string]int64) error {
	owner, field := binding.OwnerObject, binding.OwnerField
	if _, unique := t.uniqueFields[owner][field]; unique {
		reverse := binding
		reverse.Reversed = true
		occupied, err := t.boundMembers(target, reverse)
		if err != nil {
			return err
		}
		if len(occupied) > 0 {
			return records.ErrConflict
		}
	}
	visible, err := t.readableTrackedRows(owner, ids)
	if err != nil {
		return err
	}
	if len(visible) != len(ids) || !records.WritableField(t.cat, t.actor, owner, field, false) {
		return records.ErrConflict
	}
	for _, id := range ids {
		if !t.relationIdentityVisible(owner, field, visible[id]) {
			return records.ErrConflict
		}
		ref := records.Ref{Object: owner, ID: id}
		if err := t.checkAccess(ref, "update", []string{field}); err != nil {
			return err
		}
		if err := t.checkRelationMutation(endpoint{ref, field}); err != nil {
			return err
		}
		if _, tracked := graph.Lookup(ref); !tracked {
			if versions[id] < 1 {
				return records.ErrConflict
			}
			if _, err := graph.Track(owner, records.Row{ID: id, Version: versions[id]}); err != nil {
				return err
			}
		}
	}
	return nil
}

// Tombstones are never attached as active graph nodes. Require read and
// restore access in addition to the ordinary mutation grants for their FK.
func (t *recordTx) checkInactiveOwners(b metadata.RelationBinding, ids []string) error {
	object, key := b.OwnerObject, b.OwnerField
	visible, err := t.readableTrackedRows(object, ids)
	if err != nil {
		return err
	}
	if len(visible) != len(ids) || !records.WritableField(t.cat, t.actor, object, key, false) {
		return records.ErrConflict
	}
	for _, id := range ids {
		if !t.relationIdentityVisible(object, key, visible[id]) {
			return records.ErrConflict
		}
		ref := records.Ref{Object: object, ID: id}
		if err := t.checkAccess(ref, "restore", nil); err != nil {
			return err
		}
		if err := t.checkAccess(ref, "update", []string{key}); err != nil {
			return err
		}
		if err := t.checkRelationMutation(endpoint{ref, key}); err != nil {
			return err
		}
	}
	return nil
}

// Move dormant references without restoring their owners or changing their
// expiry. If both endpoints were already members, keep only the original.
func (g *recordGraph) redirectInactive() error {
	t := g.t
	affected := map[string]map[string]bool{}
	for b, ids := range g.merge.inactive {
		if err := t.captureRelation(b.OwnerObject, b.OwnerField, ids); err != nil {
			return err
		}
		if err := g.moveStoredLinks(b, ids); err != nil {
			return err
		}
		// Inactive peers bypass planEdge. Redirect their mirrors too, so a
		// later restore exposes the link on both tasks.
		if ep := (endpoint{g.root, b.OwnerField}); b.OwnerObject == g.root.Object && ep.symmetricTaskLink() {
			for _, ref := range []records.Ref{g.root, g.merge.source} {
				if err := t.checkOtherEndpoint(ep, ref, false); err != nil {
					return err
				}
			}
			reverse := b
			reverse.Reversed = true
			if err := g.moveStoredLinks(reverse, ids); err != nil {
				return err
			}
		}
		if err := t.checkInactiveOwners(b, ids); err != nil {
			return err
		}
		for _, id := range ids {
			if affected[b.OwnerObject] == nil {
				affected[b.OwnerObject] = map[string]bool{}
			}
			affected[b.OwnerObject][id] = true
		}
	}
	for _, object := range sortedKeys(affected) {
		if err := t.bumpRecords(object, sortedKeys(affected[object])); err != nil {
			return err
		}
	}
	return nil
}

func (g *recordGraph) moveStoredLinks(b metadata.RelationBinding, ids []string) error {
	table, owner, member := relationStorage(b)
	args := []any{g.merge.source.ID, g.root.ID, ids}
	where := " WHERE e." + member + "=$1 AND e." + owner + "=ANY($3::text[]::uuid[])"
	if b.OwnerCardinality == "many" || b.OwnerCardinality == "parents" {
		stmt := "DELETE FROM " + table + " e" + where + " AND EXISTS (SELECT FROM " + table + " keep WHERE keep." + owner + "=e." + owner + " AND keep." + member + "=$2)"
		if _, err := g.t.Exec(g.t.ctx, stmt, args...); err != nil {
			return err
		}
	}
	_, err := g.t.Exec(g.t.ctx, "UPDATE "+table+" e SET "+member+"=$2"+where, args...)
	return err
}
