package postgres

import (
	"context"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

// InspectDraft checks current read access to the snapshot before reporting
// version conflicts. A concurrent change can affect what a save would write,
// including rows absent from the draft. Those writes belong to validation.
func (r *RecordRepository) InspectDraft(ctx context.Context, p iam.Principal, root records.Node, related []records.Node) ([]records.DraftVersionConflict, error) {
	var conflicts []records.DraftVersionConflict
	err := r.run(ctx, p, func(t *recordTx) error {
		g, err := records.CommandGraph(t.cat, root, related)
		if err != nil {
			return err
		}
		read := t.newGraph(g.Root().Ref())
		targets := map[records.Ref]bool{}
		for _, rec := range g.Records() {
			ref := rec.Ref()
			read.nodes[ref.ID] = &plannedRecord{ref: ref, create: rec.IsDraft()}
			mask, version, err := t.draftReadScope(g, rec)
			if err != nil {
				return err
			}
			fields, _, err := t.draftReadableFields(ref, rec.Assignments(), nil, mask)
			if err != nil {
				return err
			}
			for field := range fields {
				if _, ok := t.cat.RelationBinding(ref.Object, field); !ok {
					continue
				}
				links, _, err := g.AssignedLinks(ref, field)
				if err != nil {
					return records.WithRecord(err, ref)
				}
				for _, target := range links {
					targets[target] = true
				}
			}
			if version != rec.Version() {
				conflicts = append(conflicts, records.DraftVersionConflict{
					Object: ref.Object, ID: ref.ID, ExpectedVersion: rec.Version(), CurrentVersion: version,
				})
			}
		}
		return read.checkTargets(targets)
	})
	if err != nil {
		return nil, err
	}
	return conflicts, nil
}

func (t *recordTx) draftReadScope(g *records.Graph, rec *records.Record) (metadata.RowScopes, int64, error) {
	ref := rec.Ref()
	if err := t.allow(ref.Object, "read"); err != nil {
		return 0, 0, err
	}
	if rec.IsDraft() {
		if err := t.allow(ref.Object, "create"); err != nil {
			return 0, 0, err
		}
		d := t.decisions[ref.Object]
		mask, err := t.proposedScopes(g, ref, true, d, d.RequiredScopes("read"))
		if err == nil && !d.Permits("read", mask, "") {
			err = records.ErrNotFound
		}
		return mask, 0, err
	}
	mask, err := t.draftStoredReadScope(ref)
	if err != nil {
		return 0, 0, err
	}
	version, err := t.recordVersion(ref, false)
	return mask, version, err
}

func (t *recordTx) draftStoredReadScope(ref records.Ref) (metadata.RowScopes, error) {
	visible, err := t.readableTrackedRows(ref.Object, []string{ref.ID})
	if err != nil {
		return 0, err
	}
	mask, seen := visible[ref.ID]
	if !seen {
		return 0, records.ErrNotFound
	}
	return mask, nil
}

func (t *recordTx) draftReadableFields(ref records.Ref, raw, selected map[string]any, scopes ...metadata.RowScopes) (map[string]bool, map[string]bool, error) {
	fields, chosen, seen := map[string]bool{}, map[string]bool{}, map[string]bool{}
	d := t.decisions[ref.Object]
	for _, a := range t.cat.Attributes(ref.Object) {
		if a.Storage == "derived" {
			continue
		}
		field := t.defs.Objects[ref.Object].Fields[a.Field]
		ft := t.defs.FieldTypes[field.Type]
		key := a.Key
		if ft.Collection || ft.Relation == "many" || ft.Relation == "parents" {
			key = a.Field
		}
		if _, present := raw[key]; !present {
			continue
		}
		if !records.ReadableField(t.cat, t.actor, ref.Object, a.Field) || !t.cat.AttributeUse(ref.Object, a.Key).Visible {
			return nil, nil, records.ErrForbidden
		}
		for _, mask := range scopes {
			if !d.PermitsValue("read", mask, a.Field, a.Key) {
				return nil, nil, records.ErrForbidden
			}
		}
		seen[key] = true
		fields[a.Field] = true
		if _, touched := selected[key]; touched {
			chosen[a.Field] = true
		}
	}
	if len(seen) != len(raw) {
		for _, key := range sortedKeys(raw) {
			if !seen[key] {
				return nil, nil, &records.FieldError{Object: ref.Object, ID: ref.ID, Field: key, Code: "unknown_attribute"}
			}
		}
	}
	return fields, chosen, nil
}
