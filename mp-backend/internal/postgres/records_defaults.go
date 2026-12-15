package postgres

import (
	"errors"

	"mpcrm/internal/core/records"
)

// applyDefaults fills a private graph before either preview or full
// validation. Return only the names introduced here so no submitted values
// are copied into the read-only preview. Even one explicit role (including a
// null) suppresses the entire default and lets the codec check completeness.
func (t *recordTx) applyDefaults(g *records.Graph) (map[records.Ref][]string, error) {
	if t.defaultError != nil {
		return nil, t.defaultError
	}
	if len(t.defaults) == 0 {
		return nil, nil
	}
	generated := map[records.Ref][]string{}
	for _, rec := range g.Records() {
		ref := rec.Ref()
		entries := t.defaults[ref.Object]
		if !rec.IsDraft() || len(entries) == 0 {
			continue
		}
		if err := t.allow(ref.Object, "create"); err != nil {
			return nil, err
		}
		if err := t.allow(ref.Object, "read"); err != nil {
			if errors.Is(err, records.ErrForbidden) {
				continue
			}
			return nil, err
		}
		d := t.decisions[ref.Object]
		mask, err := t.proposedScopes(g, ref, true, d, d.RequiredScopes("create")|d.RequiredScopes("read"))
		if err != nil {
			return nil, err
		}
	entries:
		for _, entry := range entries {
			key := entry.Field
			if !records.WritableField(t.cat, t.actor, ref.Object, key, true) || !records.ReadableField(t.cat, t.actor, ref.Object, key) {
				continue
			}
			_, ft, _ := t.cat.RecordField(ref.Object, key)
			for _, a := range ft.Attributes {
				if !d.PermitsValue("read", mask, key, key+a.Suffix) || !d.PermitsValue("create", mask, key, key+a.Suffix) {
					continue entries
				}
			}
			for attr := range entry.Columns {
				if rec.IsAssigned(attr) {
					continue entries
				}
			}
			columns := entry.Columns
			// A secondary graph can start at a different stage. Resolve the
			// explicit create-only selection without relying on default order.
			if m := t.pipelines[ref.Object]; m != nil && m.Selector != "" && key == m.Field && rec.IsAssigned(m.Selector) {
				selected, _ := rec.Assignments()[m.Selector].(string)
				if graph := m.Select(selected); graph != nil {
					columns = map[string]any{key: graph.Start}
				}
			}
			if err := rec.Assign(columns); err != nil {
				return nil, err
			}
			for attr := range entry.Columns {
				generated[ref] = append(generated[ref], attr)
			}
		}
	}
	return generated, nil
}
