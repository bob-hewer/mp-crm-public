package postgres

import (
	"errors"
	"slices"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
)

// Check explicitly proposed endpoints after their values and authorization.
// Missing assignments and disconnected drafts are allowed while editing.
func (t *recordTx) previewGraphLinks(g *records.Graph, decoded map[records.Ref]records.Input, target records.Ref, fields map[string]bool) ([]records.FieldError, error) {
	var issues []records.FieldError
	for _, field := range sortedKeys(fields) {
		proposed, ok := decoded[target].Relations[field]
		if !fields[field] || !ok {
			continue
		}
		binding, ok := t.cat.RelationBinding(target.Object, field)
		if !ok {
			return nil, records.ErrInvalid
		}
		code := ""
		if binding.Reversed && binding.OwnerCardinality == "one" {
			if _, unique := schema.UniqueFieldConstraint(t.cat, binding.OwnerObject, binding.OwnerField); unique && len(proposed) > 1 {
				code = "relation_occupied"
			} else if anotherInverseClaims(decoded, target, field, proposed) {
				code = "conflicting_relation"
			}
		}
		if code == "" {
			_, err := g.Links(target, field)
			switch {
			case err == records.ErrInvalid:
				code = "conflicting_relation" // Two explicitly assigned opposite endpoints disagree.
			case err != nil:
				var invalid *records.FieldError
				if !errors.As(err, &invalid) {
					return nil, err
				}
				// An individually malformed opposite endpoint has its own diagnostic.
				// Readdressing it to this valid field would be misleading.
			}
		}
		if code != "" {
			issues = append(issues, records.FieldError{Object: target.Object, ID: target.ID, Field: field, Code: code})
		}
	}
	return issues, nil
}

// Two inverse replacements must not claim the same child FK, including a
// persisted child referenced by ID only and hence absent from the draft graph.
func anotherInverseClaims(decoded map[records.Ref]records.Input, target records.Ref, field string, members []records.Ref) bool {
	if len(members) == 0 {
		return false
	}
	desired := make(map[records.Ref]bool, len(members))
	for _, r := range members {
		desired[r] = true
	}
	for ref, in := range decoded {
		if ref != target && ref.Object == target.Object && slices.ContainsFunc(in.Relations[field], func(r records.Ref) bool { return desired[r] }) {
			return true
		}
	}
	return false
}
