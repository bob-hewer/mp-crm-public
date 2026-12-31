package postgres

import (
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// Count only on explicit request. Breadth-first traversal visits each record at
// its shortest visible path. An original is bound to one record and one field,
// so summing distinct IDs within disjoint field batches cannot double count it.
func (t *recordTx) attachmentTotal(root records.Ref) (int64, error) {
	seen := map[string]bool{root.ID: true}
	level := map[string][]string{root.Object: {root.ID}}
	var total int64
	maxDepth := attachmentDepth(root)
	for depth := 0; len(level) > 0 && depth <= maxDepth; depth++ {
		next := make(map[string][]string)
		for object, ids := range level {
			groups, err := t.attachmentBatches(object, ids)
			if err != nil {
				return 0, err
			}
			for access, group := range groups {
				folders, err := t.attachmentFolders(object, access.mask, depth < maxDepth, access.feed)
				if err != nil {
					return 0, err
				}
				for _, folder := range folders {
					if folder.item.Kind == "relation" {
						if err := t.enqueueAttachments(object, folder, group, seen, next); err != nil {
							return 0, err
						}
						continue
					}
					from, _ := attachmentOriginals(object, folder.item.Field, folder.item.Kind)
					var n int64
					if err := t.QueryRow(t.ctx, "SELECT count(DISTINCT u.id)"+from, group, object, folder.item.Field).Scan(&n); err != nil {
						return 0, err
					}
					total += n
				}
			}
		}
		level = next
	}
	return total, nil
}

type attachmentAccess struct {
	mask metadata.RowScopes
	feed bool
}

// The read mask can omit scopes needed by read_feed. Evaluate that grant
// independently for each row before grouping rows with identical folder access.
func (t *recordTx) attachmentBatches(object string, ids []string) (map[attachmentAccess][]string, error) {
	plan := t.baseSelection(object)
	feed := "FALSE"
	if err := t.allow(object, "read_feed"); err == nil {
		feed = t.sourceFilter(object, t.decisions[object], "read_feed", &plan.args, &plan)
	} else if !hiddenCollaborationTarget(err) {
		return nil, err
	}
	stmt := "SELECT o.id::text," + plan.mask + "," + feed + plan.tables + plan.from + " AND o.id=ANY(" + addArg(&plan.args, ids) + "::text[]::uuid[])"
	rows, err := t.Query(t.ctx, stmt, plan.args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	groups := make(map[attachmentAccess][]string)
	for rows.Next() {
		var key attachmentAccess
		var id string
		if err := rows.Scan(&id, &key.mask, &key.feed); err != nil {
			return nil, err
		}
		groups[key] = append(groups[key], id)
	}
	return groups, rows.Err()
}

// Follow only visible relationship identities. The next level applies its
// own active-row and read predicates before counting or expanding anything.
func (t *recordTx) enqueueAttachments(object string, folder attachmentFolder, ids []string, seen map[string]bool, next map[string][]string) error {
	binding, _ := t.cat.RelationBinding(object, folder.item.Field)
	args := []any{ids, folder.targets}
	table, anchor, member := t.projectedRelationStorage(binding, &args)
	stmt := "SELECT DISTINCT i.object_key,i.id::text FROM " + table + " e JOIN " + accountIdentities + " i ON i.id=e." + member +
		" WHERE e." + anchor + "=ANY($1::text[]::uuid[]) AND i.object_key=ANY($2::text[])"
	rows, err := t.Query(t.ctx, stmt, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var target, id string
		if err := rows.Scan(&target, &id); err != nil {
			return err
		}
		if !seen[id] {
			seen[id] = true
			next[target] = append(next[target], id)
		}
	}
	return rows.Err()
}
