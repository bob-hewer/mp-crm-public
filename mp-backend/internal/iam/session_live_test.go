package iam

import (
	"errors"
	"testing"
	"testing/synctest"
	"time"
)

func TestPassiveSessionCheck(t *testing.T) {
	f := sessions(t)
	f.sliding = true
	grant, d := f.issue(t)
	before := f.db.rows[d]
	f.at = f.at.Add(30 * time.Minute)
	s, err := f.CheckSession(t.Context(), grant.Token)
	if err != nil || s.Principal.SubjectID != "user-1" || before != f.db.rows[d] || f.db.touches != 0 {
		t.Fatal(s.Principal, err)
	}
	f.at = before.ExpiresAt
	if _, err = f.CheckSession(t.Context(), grant.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal(err)
	}
}

func TestWatchSessionWakesOnlyOnInvalidationOrExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := sessions(t)
		f.now = time.Now
		grant, d := f.issue(t)
		_, other := f.issue(t)
		done := make(chan error, 1)
		go func() { done <- f.WatchSession(t.Context(), grant.Token) }()
		synctest.Wait()
		f.Invalidate(other)
		time.Sleep(30 * time.Minute)
		synctest.Wait()

		row := f.db.rows[d]
		row.ExpiresAt = time.Now().Add(time.Hour)
		f.db.rows[d] = row
		f.Invalidate(d)
		synctest.Wait()
		time.Sleep(31 * time.Minute)
		synctest.Wait()
		if len(done) != 0 {
			t.Fatal("did not adopt new deadline")
		}
		time.Sleep(29 * time.Minute)
		if err := <-done; !errors.Is(err, ErrInvalidCredential) || len(f.watchers) != 0 {
			t.Fatal(err)
		}
		// Only admission, the extension notification, and expiry need a read.
		if f.db.finds != 3 || f.db.touches != 0 {
			t.Fatal("idle socket polled or extended session", f.db.finds)
		}
	})
}

func TestWatchSessionStopsOnRevocationAndMonitorGap(t *testing.T) {
	for _, logout := range []bool{true, false} {
		synctest.Test(t, func(t *testing.T) {
			f := sessions(t)
			grant, _ := f.issue(t)
			done := make(chan error, 1)
			go func() { done <- f.WatchSession(t.Context(), grant.Token) }()
			synctest.Wait()
			want := ErrSessionUnavailable
			if logout {
				if err := f.Logout(t.Context(), grant.Token); err != nil {
					t.Fatal(err)
				}
				want = ErrInvalidCredential
			} else {
				f.Suspend()
			}
			if err := <-done; !errors.Is(err, want) {
				t.Fatal(err)
			}
			if len(f.watchers) != 0 {
				t.Fatal("session watchers leaked")
			}
		})
	}
}
