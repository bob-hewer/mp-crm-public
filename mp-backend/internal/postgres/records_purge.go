package postgres

import (
	"slices"

	"github.com/jackc/pgx/v5"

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
	_, err = t.purgeLocked(object, ids, false)
	return err
}

// The caller holds each tombstone lock. Interactive commands require
// authorization and a matching version. Scheduled retention accepts only
// rows selected by its fixed, server-owned age predicate.
func (t *recordTx) purgeLocked(object string, ids []string, retention bool) (int64, error) {
	if object == "User" {
		return 0, records.ErrForbidden
	}
	// Even an empty policy block references the stable role key. A record
	// transaction cannot atomically remove its definition from metadata files.
	if object == "Role" {
		return 0, records.ErrInUse
	}
	for len(ids) > 0 {
		required, err := t.requiredPurgeMembers(object, ids)
		if err != nil {
			return 0, err
		}
		if len(required) == 0 {
			if err := t.removeTombstones(object, ids); err != nil {
				return 0, err
			}
			return int64(len(ids)), nil
		}
		if !retention {
			return 0, records.ErrInUse
		}
		// Retained members become surviving owners in self-referencing objects.
		// Each iteration drops at least one ID from this bounded page.
		ids = slices.DeleteFunc(ids, func(id string) bool { return required[id] })
	}
	return 0, nil
}

func (t *recordTx) removeTombstones(object string, ids []string) error {
	if err := t.purgeHistory(object, ids); err != nil {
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

// Keep one member for each surviving owner that would lose all members
// of a required relation. The owner can itself be in the trash. Choosing a
// stable UUID avoids one query per record when retention encounters blockers.
func (t *recordTx) requiredPurgeMembers(object string, ids []string) (map[string]bool, error) {
	required := map[string]bool{}
	for owner, def := range t.defs.Objects {
		for field, rel := range def.Relations {
			if !slices.Contains(rel.Targets, object) || !records.UnconditionallyRequired(def.Fields[field]) {
				continue
			}
			b, _ := t.cat.RelationBinding(owner, field)
			table, anchor, member := relationStorage(b)
			stmt := "SELECT DISTINCT min(e." + member + "::text) FROM " + table + " e WHERE e." + member + "=ANY($1::text[]::uuid[])" +
				" AND e." + anchor + "<>ALL($1::text[]::uuid[]) AND NOT EXISTS(SELECT FROM " + table + " keep WHERE keep." + anchor + "=e." + anchor +
				" AND keep." + member + "<>ALL($1::text[]::uuid[])) GROUP BY e." + anchor
			rows, err := t.Query(t.ctx, stmt, ids)
			if err != nil {
				return nil, err
			}
			var id string
			if _, err := pgx.ForEachRow(rows, []any{&id}, func() error { required[id] = true; return nil }); err != nil {
				return nil, err
			}
		}
	}
	return required, nil
}
