package postgres

import (
	"context"
	"slices"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// Normalize before computing replacements so order, authorization, history
// and rule evaluation all use the same collection, including membership edits.
func (g *recordGraph) pairContacts(node *plannedRecord, edits []records.MembershipEdit) error {
	ref := node.ref
	if !g.t.cat.PairedContacts(ref.Object) {
		return nil
	}
	single, multi := endpoint{ref, "contact"}, endpoint{ref, "contacts"}
	primary, changed := g.single[single]
	if values, set := node.data.Relations["contact"]; set {
		if len(values) == 0 {
			return nil
		}
		primary, changed = values[0], true
	}
	members, replaced := node.data.Relations["contacts"]
	var deltas []records.MembershipEdit
	for _, e := range edits {
		if e.Anchor == ref && e.Field == "contacts" {
			deltas = append(deltas, e)
		}
	}
	if !changed {
		if !replaced && len(deltas) == 0 {
			return nil
		}
		current, err := g.baseline(single)
		if err != nil || len(current) == 0 {
			return err
		}
		primary = current[0]
	}
	if primary.ID == "" {
		return nil
	}
	for _, e := range deltas {
		if !e.Add && e.Target == primary {
			return fieldIssue(multi, "conflicting_relation")
		}
	}
	if !replaced {
		if !changed {
			return nil
		}
		before, err := g.readBaseline(multi, maxGraphReferences+1)
		if err != nil {
			return err
		}
		if len(before) > 0 && before[0] == primary {
			return nil
		}
		if !records.WritableField(g.t.cat, g.t.actor, ref.Object, multi.field, node.create) {
			return records.ErrForbidden
		}
		if !node.create {
			if err := g.t.checkAccess(ref, "update", []string{multi.field}); err != nil {
				return err
			}
		}
		members = slices.Clone(before)
		for _, e := range deltas {
			i := slices.Index(members, e.Target)
			if e.Add && i < 0 {
				members = append(members, e.Target)
			} else if !e.Add && i >= 0 {
				members = slices.Delete(members, i, i+1)
			}
		}
	}
	ordered := []records.Ref{primary}
	for _, m := range members {
		if m != primary {
			ordered = append(ordered, m)
		}
	}
	if node.data.Relations == nil {
		node.data.Relations = map[string][]records.Ref{}
	}
	node.data.Relations[multi.field] = ordered
	return nil
}

// Enabling the pair can expose two independently populated fields. Reconcile
// them under the publication lock with the editor's ordinary write permissions.
func (s *Service) activateContactPairs(ctx context.Context, tx pgx.Tx, prior, next *metadata.Catalog, actor iam.Principal) error {
	var model *recordModel
	for object := range next.RecordObjects() {
		if !next.PairedContacts(object) || prior.PairedContacts(object) {
			continue
		}
		rows, err := tx.Query(ctx, `SELECT o.id::text,l.version,i.object_key,i.id::text FROM `+objectTable(object)+` o
 JOIN `+lifecycle+` l ON l.id=o.id
 JOIN `+accountIdentities+` i ON i.id=o.`+attr("contactId")+`
 JOIN `+lifecycle+` j ON j.id=i.id
 WHERE l.deleted_at IS NULL AND j.deleted_at IS NULL ORDER BY o.id`)
		if err != nil {
			return err
		}
		pairs, err := pgx.CollectRows(rows, pgx.RowToStructByPos[struct {
			ID             string
			Version        int64
			Object, Target string
		}])
		if err != nil {
			return err
		}
		for _, p := range pairs {
			if model == nil {
				model = s.buildRecordModel(next)
			}
			t := newRecordTx(ctx, tx, model, actor, records.GraphRules{})
			members, err := t.members(records.Ref{Object: object, ID: p.ID}, "contacts")
			if err != nil {
				return err
			}
			if len(members) > 0 && members[0].ID == p.Target && members[0].Object == p.Object {
				continue
			}
			repo := RecordRepository{transaction: t}
			if _, err = repo.Update(ctx, actor, object, p.ID, records.Change{Version: p.Version, Values: map[string]any{"contactId": p.Target, "contactParentType": p.Object}}); err != nil {
				return err
			}
			if err = t.flushHistory(); err != nil {
				return err
			}
		}
	}
	return nil
}
