package iam

import (
	"context"
	"time"
)

// WatchSession waits for expiry or revocation without renewing the session.
// Subscribe before the initial read so a concurrent commit cannot be missed.
// A Touch also invalidates the index and may extend a sliding deadline.
func (m *SessionManager) WatchSession(ctx context.Context, token string) error {
	if !validToken(token) {
		return ErrInvalidCredential
	}
	d, _ := digest(token)
	changed := make(chan struct{}, 1)
	m.indexMu.Lock()
	if m.watchers == nil {
		m.watchers = make(map[string]map[chan struct{}]struct{})
	}
	if m.watchers[d] == nil {
		m.watchers[d] = make(map[chan struct{}]struct{})
	}
	m.watchers[d][changed] = struct{}{}
	m.indexMu.Unlock()
	defer func() {
		m.indexMu.Lock()
		defer m.indexMu.Unlock()
		delete(m.watchers[d], changed)
		if len(m.watchers[d]) == 0 {
			delete(m.watchers, d)
		}
	}()
	for {
		check, cancel := context.WithTimeout(ctx, repoTimeout)
		row, err := m.passiveRecord(check, token)
		cancel()
		if err != nil {
			return err
		}
		timer := time.NewTimer(row.ExpiresAt.Sub(m.now()))
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-changed:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (m *SessionManager) signalWatchersLocked(d string, all bool) {
	if all {
		for key := range m.watchers {
			m.signalWatchersLocked(key, false)
		}
		return
	}
	for ch := range m.watchers[d] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}
