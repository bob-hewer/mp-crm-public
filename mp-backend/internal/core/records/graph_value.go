package records

import "slices"

// Value returns the logical value as it stands in the graph. Relation
// identities include edits from the inverse endpoint. A display name is
// presentation data and cannot change the identity of a link.
func (g *Graph) Value(ref Ref, field string) (FieldValue, bool, error) {
	r, ok := g.Lookup(ref)
	if !ok {
		return FieldValue{}, false, ErrNotFound
	}
	f, ft, exists := g.catalog.RecordField(ref.Object, field)
	if !exists {
		return FieldValue{}, false, nil
	}
	before, ok, err := readFieldValue(g.catalog, ref.Object, field, f, ft, r.effectiveField(field, ft))
	if _, related := g.catalog.RelationBinding(ref.Object, field); !related {
		return before, ok, err
	}
	if err != nil {
		return FieldValue{}, false, err
	}
	if !ok {
		// A partial compound or a hidden identity cannot be reconstructed
		// from the subset of projected attributes visible to the caller.
		for _, k := range inputKeys(field, ft) {
			if _, exists := r.original[k]; exists {
				return FieldValue{}, false, nil
			}
		}
	}
	refs, err := g.Links(ref, field)
	if err != nil {
		return FieldValue{}, false, err
	}
	// Reuse the public relation attribute encoding for constructing the typed
	// value, without feeding display values back into a write operation.
	if len(refs) == 0 && !ok {
		return FieldValue{}, false, nil
	}
	if ok && slices.Equal(refs, before.References()) {
		return before, true, nil
	}
	wire, err := linkValues(field, ft, refs)
	if err != nil {
		return FieldValue{}, false, err
	}
	return ReadFieldValue(g.catalog, ref.Object, field, wire)
}
