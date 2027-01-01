package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/utils/jsonutil"
)

type liveSessionWatcher interface {
	WatchSession(context.Context, string) error
}

// One watcher per connection. Every outgoing projection still has its
// own passive authorization check, independent of invalidation delivery.
func (rt *Router) watchLiveSession(ctx context.Context, token string, stop func(bool)) {
	watcher, ok := rt.sessions.(liveSessionWatcher)
	if !ok {
		return
	}
	err := watcher.WatchSession(ctx, token)
	if ctx.Err() == nil {
		stop(errors.Is(err, iam.ErrInvalidCredential))
	}
}

// A failed upgrade must not prevent opening a card or navigating a table.
// Use the live reader for exactly the same projection, offsets and rules.
func (rt *Router) liveSnapshot(w http.ResponseWriter, r *http.Request, actor iam.Principal) {
	if rt.live == nil {
		reject(w, 503, "records_unavailable")
		return
	}
	var raw json.RawMessage
	if !decodeLimitedBody(w, r, &raw, "invalid_request", 128<<10) {
		return
	}
	body, err := jsonutil.ParseObject(raw)
	sub, valid := liveSelection(body)
	if err != nil || !valid || sub.Query == nil || r.URL.RawQuery != "" {
		reject(w, 400, "invalid_request")
		return
	}
	state, err := rt.live.repo.LiveState(r.Context(), actor, sub, "", nil)
	frame := liveFrame{Type: "unavailable", Presence: []records.Presence{}}
	switch {
	case errors.Is(err, records.ErrForbidden), errors.Is(err, records.ErrNotFound), errors.Is(err, iam.ErrInvalidCredential):
		frame.Type = "revoked"
	case errors.Is(err, records.ErrInvalid), errors.Is(err, records.ErrQueryTooLarge), err == nil && state.Resync:
		frame.Type = "resync"
	case err == nil && state.Page != nil:
		var page livePageState
		if delta, err := page.update(*state.Page); err == nil {
			frame.Type, frame.Cursor, frame.Page, frame.Selection = "ready", state.Cursor, delta, 1
			frame.Personal, frame.Comments = true, sub.ID != ""
		}
	}
	reply(w, http.StatusOK, frame)
}
