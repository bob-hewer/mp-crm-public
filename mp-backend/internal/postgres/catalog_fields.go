package postgres

import (
	"context"
	"fmt"

	"mpcrm/internal/core/metadata"
)

// FieldHasValues inspects the accepted binding, including retained rows and
// edges in the trash. Never use a browser-provided key to compose this query.
func (s *Service) FieldHasValues(ctx context.Context, c *metadata.Catalog, object, field string) (bool, error) {
	return fieldHasValues(ctx, s.sessionPool, c, object, field)
}

func fieldHasValues(ctx context.Context, db pgConnection, c *metadata.Catalog, object, field string) (bool, error) {
	binding, ok := c.RelationBinding(object, field)
	if !ok {
		return false, metadata.ErrInvalidChange
	}
	table, _, value := relationStorage(binding)
	var filled bool
	err := db.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+table+" WHERE "+value+" IS NOT NULL)").Scan(&filled)
	return filled, err
}

// A record can acquire an assignment after preview. Recheck empty fields
// under the publication lock before accepting an archive. A retry then
// prepares a hidden field without disturbing the concurrent edit.
func verifyOwnershipArchives(ctx context.Context, db pgConnection, active, next *metadata.Catalog) error {
	for object := range active.RecordObjects() {
		policy, _ := active.RecordACL(object, nil)
		for _, key := range []string{policy.AssigneeField(), policy.GroupField} {
			if key == "" {
				continue
			}
			if field, _, ok := next.RecordField(object, key); !ok || !field.Inactive() {
				continue
			}
			filled, err := fieldHasValues(ctx, db, active, object, key)
			if err != nil {
				return err
			}
			if filled {
				return fmt.Errorf("%w: %s.%s now contains assignments", metadata.ErrInvalidChange, object, key)
			}
		}
	}
	return nil
}
