package postgres

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

// The restore transaction already owns the publication lock and authenticated
// administrator. Do not start another transaction through the HTTP writers.
func (t *recordTx) restorePresentation(plan transfer.Presentation) error {
	if len(plan.BoardPositions) > 0 {
		_, err := t.CopyFrom(t.ctx, pgx.Identifier{recordNamespace, "board_positions"},
			[]string{"object_key", "field_key", "column_key", "record_id", "rank_value"},
			pgx.CopyFromSlice(len(plan.BoardPositions), func(i int) ([]any, error) {
				item := plan.BoardPositions[i]
				return []any{item.Object, item.Field, item.Column, item.Record, item.Rank}, nil
			}))
		if err != nil {
			return err
		}
	}
	for _, item := range plan.Layouts {
		if err := t.editLayout(item.Object); err != nil {
			return err
		}
		tag, err := t.Exec(t.ctx, `INSERT INTO `+layouts+` (object_key,layout_key,fields,content)
 SELECT $1,$2,$3,$4 WHERE (SELECT count(*) FROM `+layouts+` WHERE object_key=$1)<$5
 ON CONFLICT DO NOTHING`, item.Object, item.Kind, item.Layout.Fields, item.Layout.Content, records.MaxViewsPerScope)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return records.ErrConflict
		}
	}
	if len(plan.Layouts) > 0 {
		if err := t.advancePresentation("live.layout", ""); err != nil {
			return err
		}
	}
	for _, prefs := range plan.Preferences {
		if err := t.mergePresentation(prefs); err != nil {
			return err
		}
	}
	if err := t.restoreViews(plan); err != nil {
		return err
	}
	touched := map[string]bool{}
	for _, favorite := range plan.Favorites {
		tag, err := t.Exec(t.ctx, `INSERT INTO `+recordFavorites+` (recipient_id,record_id)
 SELECT $1,id FROM `+accountIdentities+` WHERE id=$2 AND object_key=$3`, favorite.User, favorite.Record, favorite.Object)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return transfer.SectionError("legacy_preference")
		}
		touched[favorite.User] = true
	}
	// Historical notices do not enqueue a push delivery.
	for _, n := range plan.Notifications {
		tag, err := t.Exec(t.ctx, `INSERT INTO `+recordInbox+` (id,recipient_id,record_id,category,created_at,read_at,dismissed_at)
 SELECT $1,$2,id,$3,$4,$5,$6 FROM `+accountIdentities+` WHERE id=$7 AND object_key=$8`,
			n.ID, n.User, n.Category, n.Created, n.Read, n.Dismissed, n.Record, n.Object)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return transfer.SectionError("legacy_notification")
		}
		touched[n.User] = true
	}
	for _, user := range slices.Sorted(maps.Keys(touched)) {
		if err := t.advancePersonal(user); err != nil {
			return err
		}
	}
	for _, entry := range plan.Seen {
		// A stale mark for a previous assignee cannot dismiss someone else's task.
		if _, err := t.Exec(t.ctx, "UPDATE "+taskState+" SET seen_at=statement_timestamp() WHERE id=$1 AND assignee=$2", entry.Task, entry.User); err != nil {
			return err
		}
	}
	if len(plan.TaskOrder) > 0 {
		ids := slices.Sorted(maps.Keys(plan.TaskOrder))
		slices.SortStableFunc(ids, func(a, b string) int {
			if plan.TaskOrder[a] < plan.TaskOrder[b] {
				return -1
			}
			if plan.TaskOrder[a] > plan.TaskOrder[b] {
				return 1
			}
			return 0
		})
		// Sparse v1 ranks can exceed a 32-bit position. Preserve relative order
		// with one contiguous sequence, including deterministic ties.
		tag, err := t.Exec(t.ctx, "UPDATE "+objectTable("Task")+" t SET "+attr("position")+`=q.ord
 FROM unnest($1::text[]::uuid[]) WITH ORDINALITY AS q(id,ord) WHERE t.id=q.id`, ids)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != int64(len(ids)) {
			return transfer.SectionError("legacy_preference")
		}
	}
	return nil
}

func (t *recordTx) mergePresentation(prefs transfer.ImportedPreferences) error {
	var user *string
	if prefs.User != "" {
		user = &prefs.User
	}
	var installed preferences.Values
	var format, revision int64
	err := t.QueryRow(t.ctx, `SELECT settings,format_version,revision FROM `+preferenceStore+`
 WHERE section=$1 AND user_id IS NOT DISTINCT FROM $2::uuid FOR UPDATE`, prefs.Section, user).Scan(&installed, &format, &revision)
	if errors.Is(err, pgx.ErrNoRows) && user != nil {
		payload, err := json.Marshal(prefs.Values)
		if err != nil {
			return err
		}
		tag, err := t.Exec(t.ctx, `INSERT INTO `+preferenceStore+` (section,user_id,settings,format_version,revision,digest)
 SELECT $1,$2,$3::text::json,format_version,1,sha256(convert_to($3::text,'UTF8'))
 FROM `+preferenceStore+` WHERE section=$1 AND user_id IS NULL AND format_version=1`, prefs.Section, user, string(payload))
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return records.ErrConflict
		}
		return nil
	}
	if err != nil {
		return err
	}
	if installed == nil || format != 1 || revision >= preferences.MaxRevision {
		return records.ErrConflict
	}
	// Workspace and theme keys are atomic. Choices already made on the
	// destination (notably the bootstrap administrator's language) win.
	changed := false
	for key, value := range prefs.Values {
		if _, ok := installed[key]; !ok {
			installed[key] = value
			changed = true
		}
	}
	if !changed {
		return nil
	}
	if installed.Validate() != nil {
		return transfer.SectionError("legacy_preference")
	}
	payload, err := json.Marshal(installed)
	if err != nil {
		return err
	}
	_, err = t.Exec(t.ctx, `UPDATE `+preferenceStore+` SET revision=revision+1,settings=$3::text::json,digest=sha256(convert_to($3::text,'UTF8'))
 WHERE section=$1 AND user_id IS NOT DISTINCT FROM $2::uuid`, prefs.Section, user, string(payload))
	return err
}

func (t *recordTx) restoreViews(plan transfer.Presentation) error {
	byID := map[string]transfer.ImportedView{}
	owners := map[string]bool{}
	for _, item := range plan.Views {
		if err := t.editLayout(item.Object); err != nil {
			return err
		}
		valid, err := t.visibleViews(item.Object, []records.SavedView{{ID: item.ID, ViewSpec: item.Spec}})
		if err != nil {
			return err
		}
		raw, err := json.Marshal(item.Spec)
		if err != nil || len(raw) > 65536 || len(valid) != 1 {
			return transfer.SectionError("legacy_preference")
		}
		var owner *string
		if item.Owner != "" {
			owner = &item.Owner
		}
		tag, err := t.Exec(t.ctx, `INSERT INTO `+savedViews+`(id,object_key,owner_id,version,spec)
 SELECT $1,$2,$3,1,$4 WHERE (SELECT count(*) FROM `+savedViews+` WHERE object_key=$2 AND owner_id IS NOT DISTINCT FROM $3::uuid)<$5`,
			item.ID, item.Object, owner, raw, records.MaxViewsPerScope)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return records.ErrConflict
		}
		owners[item.Owner] = true
		byID[item.ID] = item
	}
	stars := map[[2]string][]string{}
	for _, link := range plan.ViewFavorites {
		view, found := byID[link.View]
		if !found || view.Owner != "" && view.Owner != link.User {
			return transfer.SectionError("legacy_preference")
		}
		key := [2]string{view.Object, link.User}
		owners[link.User] = true
		stars[key] = append(stars[key], link.View)
	}
	for key, ids := range stars {
		if (records.ViewPreferences{Favorites: ids}).Validate() != nil {
			return transfer.SectionError("legacy_preference")
		}
		if _, err := t.Exec(t.ctx, `INSERT INTO `+viewPreferences+`(object_key,user_id,version,favorites) VALUES ($1,$2,1,$3::text[]::uuid[])`, key[0], key[1], ids); err != nil {
			return err
		}
	}
	for _, owner := range slices.Sorted(maps.Keys(owners)) {
		if err := t.advancePresentation("live.views", owner); err != nil {
			return err
		}
	}
	return nil
}
