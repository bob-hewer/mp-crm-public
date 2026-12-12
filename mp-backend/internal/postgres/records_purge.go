package postgres

import (
	"slices"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Purge operates on physical references, including those between tombstones.
// The visible membership, version and calculations of active neighbours already
// changed on archive. Removing a hidden edge must not apply that change twice.
func (t *recordTx) purgeTrash(object string, versions map[string]int64) error {
	ids, err := t.lockLifecycle(object, "purge", versions)
	if err != nil {
		return err
	}
	// Even an empty policy block references the stable role key. A record
	// transaction cannot atomically remove its definition from metadata files.
	if object == "Role" {
		return records.ErrInUse
	}
	if err := t.checkPurgeDependencies(object, ids); err != nil {
		return err
	}
	for _, owner := range sortedKeys(t.defs.Objects) {
		relations := t.defs.Objects[owner].Relations
		for _, field := range sortedKeys(relations) {
			inbound := slices.Contains(relations[field].Targets, object)
			if owner != object && !inbound {
				continue
			}
			b, _ := t.cat.RelationBinding(owner, field)
			if b.Reversed {
				continue
			}
			table, anchor, member := relationStorage(b)
			const selected = "=ANY($1::text[]::uuid[])"
			var stmt string
			switch b.OwnerCardinality {
			case "many", "parents":
				var where string
				switch {
				case owner == object && inbound:
					where = anchor + selected + " OR " + member + selected
				case owner == object:
					where = anchor + selected
				default:
					where = member + selected
				}
				stmt = "DELETE FROM " + table + " WHERE " + where
			default:
				if !inbound {
					continue
				}
				stmt = "UPDATE " + table + " SET " + member + "=NULL WHERE " + member + selected
			}
			if _, err := t.Exec(t.ctx, stmt, ids); err != nil {
				return err
			}
		}
	}
	// The typed row owns a foreign key to the identity. Deleting the latter
	// cascades to lifecycle only after every other reference has been released.
	for _, table := range []string{objectTable(object), accountIdentities} {
		tag, err := t.Exec(t.ctx, "DELETE FROM "+table+" WHERE id=ANY($1::text[]::uuid[])", ids)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != int64(len(ids)) {
			return records.ErrUnavailable
		}
	}
	return bumpRecordACLRevision(t.ctx, t.Tx)
}

// Preserve the last required member even if its owner is currently trashed.
// Members selected together may depend on one another in either direction.
func (t *recordTx) checkPurgeDependencies(object string, ids []string) error {
	for owner, def := range t.defs.Objects {
		for field, rel := range def.Relations {
			if !slices.Contains(rel.Targets, object) || !records.UnconditionallyRequired(def.Fields[field]) {
				continue
			}
			binding, _ := t.cat.RelationBinding(owner, field)
			if err := t.checkPurgeBinding(binding, ids); err != nil {
				return err
			}
		}
	}
	return nil
}

func (t *recordTx) checkPurgeBinding(b metadata.RelationBinding, ids []string) error {
	table, anchor, member := relationStorage(b)
	stmt := "SELECT EXISTS(SELECT FROM " + table + " e WHERE e." + member + "=ANY($1::text[]::uuid[])" +
		" AND e." + anchor + "<>ALL($1::text[]::uuid[]) AND NOT EXISTS(SELECT FROM " + table + " keep WHERE keep." + anchor + "=e." + anchor +
		" AND keep." + member + "<>ALL($1::text[]::uuid[])))"
	var blocked bool
	if err := t.QueryRow(t.ctx, stmt, ids).Scan(&blocked); err != nil {
		return err
	}
	if blocked {
		return records.ErrInUse
	}
	return nil
}
