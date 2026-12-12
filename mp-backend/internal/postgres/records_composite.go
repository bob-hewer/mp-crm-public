package postgres

import (
	"slices"

	"mpcrm/internal/core/schema"
)

// Keep this predicate identical to the partial unique index. IAM keys keep
// their full-table constraints independently of the visible record scope.
func activeKeyPredicate(object, alias string) string {
	if !schema.HasTrashMarker(object) {
		return ""
	}
	return alias + "." + schema.TrashColumn + " IS NULL AND "
}

func (t *recordTx) compositeMember(object, field, constraint string) bool {
	for _, key := range t.compositeKeys[object] {
		if (constraint == "" || key.Constraint == constraint) && slices.Contains(key.Fields, field) {
			return true
		}
	}
	return false
}
