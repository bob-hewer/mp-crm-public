package postgres

import (
	"cmp"
	"context"
	"errors"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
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
		if err != nil || ref.Object == "" {
			return err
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
