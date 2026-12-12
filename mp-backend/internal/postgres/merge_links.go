package postgres

import (
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// mergeLinks builds assignments only. The caller persists these nodes with the
// survivor, before trashing the duplicate, so required links never go missing.
// The graph rechecks versions, grants, dynamic rules and final uniqueness.
func (t *recordTx) mergeLinks(object, sourceID, targetID string) (nodes []records.Node, err error) {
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
	remaining := 2048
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
			versions, err := t.mergeLinkOwners(binding, sourceID)
			if err != nil {
				return nil, err
			}
			if len(versions) == 0 {
				continue
			}
			if versions[sourceID] != 0 || versions[targetID] != 0 || len(versions) > records.MaxRelated {
				return nil, records.ErrConflict
			}
			ids := sortedKeys(versions)
			if err := t.trackMergeOwners(graph, binding, source, target, ids, versions); err != nil {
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
					wanted = slices.DeleteFunc(members[id], func(ref records.Ref) bool { return ref == source })
					if !slices.Contains(wanted, target) {
						wanted = append(wanted, target)
					}
				}
				remaining -= len(wanted)
				if remaining < 0 {
					return nil, records.ErrConflict
				}
				targets[source] = true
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
// Deleted owners keep their original links until a separate restore or purge.
func (t *recordTx) mergeLinkOwners(binding metadata.RelationBinding, sourceID string) (map[string]int64, error) {
	table, owner, member := relationStorage(binding)
	stmt := "SELECT e." + owner + "::text,coalesce(l.version,0) FROM " + table + " e LEFT JOIN " + lifecycle + " l ON l.id=e." + owner +
		" WHERE e." + member + "=$1 AND " + activeClause(binding.OwnerObject) + " LIMIT $2"
	rows, err := t.Query(t.ctx, stmt, sourceID, records.MaxRelated+1)
	if err != nil {
		return nil, err
	}
	versions := map[string]int64{}
	var id string
	var version int64
	_, err = pgx.ForEachRow(rows, []any{&id, &version}, func() error { versions[id] = version; return nil })
	return versions, err
}

func (t *recordTx) trackMergeOwners(graph *records.Graph, binding metadata.RelationBinding, source, target records.Ref, ids []string, versions map[string]int64) error {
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
	if binding.InverseField != "" {
		for _, ref := range []records.Ref{source, target} {
			visible, err := t.canAddressRelation(endpoint{ref, binding.InverseField})
			if err != nil {
				return err
			}
			if !visible {
				return records.ErrConflict
			}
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
