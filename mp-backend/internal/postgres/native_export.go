package postgres

import (
	"context"
	"maps"
	"slices"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

// Read every selected object in the same record snapshot, including the
// live administrator check even for an export without data.
func (r *RecordRepository) ExportSelection(ctx context.Context, p access.Principal, base string, ids map[string][]string) (map[string][]records.Row, error) {
	result := map[string][]records.Row{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		for _, object := range slices.Sorted(maps.Keys(ids)) {
			if !t.cat.InstanceObject(object) || len(ids[object]) > records.MaxRequestRecords {
				return records.ErrInvalid
			}
			rows, err := t.projectSelection(object, ids[object], records.ListOptions{}, true, false)
			if err != nil {
				return err
			}
			if len(rows) != len(ids[object]) {
				return records.ErrNotFound
			}
			result[object] = rows
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (r *RecordRepository) TransferRoles(ctx context.Context, p access.Principal, base string) (map[string]transfer.RoleIdentity, error) {
	out := map[string]transfer.RoleIdentity{}
	err := r.run(ctx, p, func(t *recordTx) error {
		if err := t.authorizeImport(base); err != nil {
			return err
		}
		rows, err := t.Query(ctx, "SELECT r.id::text,r."+attr("key")+",r."+attr("name")+" FROM "+objectTable("Role")+" r JOIN "+lifecycle+" l ON l.id=r.id WHERE l.deleted_at IS NULL")
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			var role transfer.RoleIdentity
			if err := rows.Scan(&id, &role.Key, &role.Name); err != nil {
				return err
			}
			out[id] = role
		}
		return rows.Err()
	})
	return out, err
}
