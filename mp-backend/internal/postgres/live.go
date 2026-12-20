package postgres

import (
	"cmp"
	"context"
	"errors"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"slices"
)

// Record versions, membership, policy revision, comments and personal changes
// are observed in one snapshot. No socket retains a database transaction.
func (r *RecordRepository) LiveState(ctx context.Context, p access.Principal, s records.Subscription, editing string, peers []records.Presence) (records.LiveState, error) {
	var state records.LiveState
	if !s.Valid() || len(peers) > 256 || editing != "" && (s.ID == "" || !metadata.ValidResourceKey(editing)) {
		return state, records.ErrInvalid
	}
	ref := records.Ref{Object: s.Object, ID: s.ID}
	err := r.run(ctx, p, func(t *recordTx) error {
		state = records.LiveState{Revision: t.cat.Digest()}
		repo := RecordRepository{transaction: t}
		var err error
		state.Comment, state.Personal, err = repo.CollaborationCursors(ctx, p, ref)
		if err != nil {
			return err
		}
		state.ACL, err = recordACLRevision(ctx, t.Tx)
		if err != nil {
			return err
		}
		if ref.Object == "" {
			// User changes and ACL changes are global hints. Narrow ordinary
			// journal wakes to avoid a query per tab for unrelated records.
			state.Sources = []string{records.SettingsSource}
			return t.liveSettings(&state)
		}
		if err = t.allow(ref.Object, "read"); err != nil {
			return err
		}
		if s.Query == nil {
			// A history-only subscription still needs to recheck task
			// visibility when the list changes without a task edit.
			state.Sources = []string{}
			if ref.Object == "Task" {
				state.Sources = []string{"TaskList"}
			}
		}
		if s.Query != nil {
			if err = t.livePage(s, &state); err != nil {
				return err
			}
		} else if s.After != nil {
			page, e := repo.Changes(ctx, p, ref, *s.After, 100)
			if e != nil && !errors.Is(e, records.ErrConflict) {
				return e
			}
			if e == nil && !page.More {
				state.Changes, state.Cursor = page.Items, page.Cursor
			} else {
				state.Resync = true
			}
		}
		if s.Query == nil && (s.After == nil || state.Resync) {
			if err = t.QueryRow(ctx, changeHeadSQL).Scan(&state.Cursor); err != nil {
				return err
			}
		}
		if ref.ID == "" || editing == "" && len(peers) == 0 {
			return nil
		}
		scopes, err := t.readableTrackedRows(ref.Object, []string{ref.ID})
		if err != nil {
			return err
		}
		mask, ok := scopes[ref.ID]
		if !ok {
			return records.ErrNotFound
		}
		visible := func(field string) bool {
			if !records.ReadableField(t.cat, p, ref.Object, field) {
				return false
			}
			_, ft, _ := t.cat.RecordField(ref.Object, field)
			for _, a := range ft.Attributes {
				k := field + a.Suffix
				if !t.cat.AttributeUse(ref.Object, k).Visible || !t.decisions[ref.Object].PermitsValue("read", mask, field, k) {
					return false
				}
			}
			return true
		}
		if editing != "" {
			if !visible(editing) || !records.WritableField(t.cat, p, ref.Object, editing, false) {
				return records.ErrForbidden
			}
			if err = t.checkAccess(ref, "update", []string{editing}); err != nil {
				return err
			}
		}
		if len(peers) == 0 {
			return nil
		}
		users := map[string]bool{}
		for _, peer := range peers {
			if records.ValidID(peer.UserID) && peer.UserID != p.SubjectID {
				users[peer.UserID] = true
			}
		}
		if len(users) == 0 {
			return nil
		}
		readable, err := t.readableTrackedRows("User", sortedKeys(users))
		if err != nil {
			return err
		}
		for _, peer := range peers {
			if _, ok := readable[peer.UserID]; !ok {
				continue
			}
			if peer.Field != "" && !visible(peer.Field) {
				peer.Field = ""
			}
			state.Peers = append(state.Peers, peer)
		}
		slices.SortFunc(state.Peers, func(a, b records.Presence) int {
			if c := cmp.Compare(a.UserID, b.UserID); c != 0 {
				return c
			}
			return cmp.Compare(a.Field, b.Field)
		})
		state.Peers = slices.Compact(state.Peers)
		return nil
	})
	if err != nil {
		return records.LiveState{}, err
	}
	return state, nil
}

// Compare only the shared revisions and this subscriber's own overrides.
// Keep this check bounded independently of the number and size of documents.
func (t *recordTx) liveSettings(state *records.LiveState) error {
	settings := &state.Settings
	var lists []string
	if err := t.allow("Task", "read"); err == nil {
		lists = []string{"TaskList", "TaskFolder", "TaskBoard", "TaskStage", "TaskType"}
		state.Sources = append(state.Sources, "Task")
		state.Sources = append(state.Sources, lists...)
	} else if !hiddenCollaborationTarget(err) {
		return err
	}
	// One indexed head per object covers inserts and departures even when
	// the changed row is no longer readable. Keep IDs and cursors server-side.
	return t.QueryRow(t.ctx, `SELECT
		w.revision, coalesce(wp.revision,0), theme.revision, coalesce(tp.revision,0),
		coalesce((SELECT revision FROM `+preferenceStore+` WHERE section='live.layout' AND user_id IS NULL),0),
		coalesce((SELECT revision FROM `+preferenceStore+` WHERE section='live.views' AND user_id IS NULL),0),
		coalesce((SELECT revision FROM `+preferenceStore+` WHERE section='live.views' AND user_id=$1),0),
		(SELECT version FROM `+tagStore+` WHERE singleton),
		coalesce((SELECT version FROM `+lifecycle+` WHERE id=$1),1),
		CASE WHEN $4::text[] IS NOT NULL THEN (SELECT coalesce(max(event_id),0) FROM `+recordChanges+` WHERE object_key='Task') ELSE 0 END,
		(SELECT coalesce(max((SELECT max(event_id) FROM `+recordChanges+` WHERE object_key=kind)),0) FROM unnest($4::text[]) kind),
		CASE WHEN $4::text[] IS NOT NULL THEN coalesce((SELECT revision FROM `+preferenceStore+` WHERE section='live.tasks' AND user_id IS NULL),0) ELSE 0 END,
		coalesce((SELECT revision FROM `+preferenceStore+` WHERE section='live.tasks' AND user_id=$1),0)
	FROM `+preferenceStore+` w
	JOIN `+preferenceStore+` theme ON theme.section=$2 AND theme.user_id IS NULL
	LEFT JOIN `+preferenceStore+` wp ON wp.section=w.section AND wp.user_id=$1
	LEFT JOIN `+preferenceStore+` tp ON tp.section=theme.section AND tp.user_id=$1
	WHERE w.section=$3 AND w.user_id IS NULL`, t.actor.SubjectID, preferences.Theme, preferences.Workspace, lists).
		Scan(&settings.Workspace[0], &settings.Workspace[1], &settings.Theme[0], &settings.Theme[1],
			&settings.Layout, &settings.Views[0], &settings.Views[1], &settings.Tags, &settings.Profile,
			&settings.Tasks[0], &settings.TaskLists, &settings.Tasks[1], &settings.Tasks[2])
}

// A deletion can leave no document and a concurrent insert can commit out of
// sequence. Track each collection in a version-only, server-private preference
// section in the same transaction. A personal change advances only its owner.
func (t *recordTx) advancePresentation(section, owner string) error {
	_, err := t.Exec(t.ctx, `INSERT INTO `+preferenceStore+` AS p(section,user_id,format_version,revision,settings,digest)
	VALUES($1,nullif($2,'')::uuid,1,1,'{}',sha256('{}'::bytea))
	ON CONFLICT(section,user_id) DO UPDATE SET revision=p.revision+1`, section, owner)
	if err != nil {
		return err
	}
	return signalSettings(t.ctx, t.Tx)
}
