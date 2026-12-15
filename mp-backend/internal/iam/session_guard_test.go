package iam

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

func unavailable(t *testing.T, f *sessionFixture, token string) {
	t.Helper()
	if f.Ready() {
		t.Fatal("session operations still ready")
	}
	if g, err := f.Issue(t.Context(), "user-2", "", ""); g != (Grant{}) || !errors.Is(err, ErrSessionUnavailable) {
		t.Fatalf("suspended issue returned %v", err)
	}
	for _, v := range []string{token, ""} {
		if s, err := f.AuthenticateSession(t.Context(), v); s.Principal.SubjectID != "" || !errors.Is(err, ErrSessionUnavailable) {
			t.Fatalf("suspended authentication returned %v", err)
		}
		if err := f.Logout(t.Context(), v); !errors.Is(err, ErrSessionUnavailable) {
			t.Fatalf("suspended logout returned %v", err)
		}
	}
}

func TestSessionRecoveryAtomicallyReplacesTrust(t *testing.T) {
	f := sessions(t)
	live, _ := f.issue(t)
	dead, d := f.issue(t)
	f.Suspend()
	delete(f.db.rows, d)
	unavailable(t, f, live.Token)
	f.cache.err = offline
	if err := f.Reconcile(t.Context()); err == nil {
		t.Fatal("incomplete cache reconciliation succeeded")
	}
	unavailable(t, f, live.Token)
	f.cache.err = nil
	if err := f.Reconcile(t.Context()); err != nil || !f.Ready() {
		t.Fatalf("reconcile: %v", err)
	}
	if _, err := f.AuthenticateSession(t.Context(), dead.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatalf("cached deleted session accepted: %v", err)
	}
	f.db.findErr = offline
	if s, err := f.AuthenticateSession(t.Context(), live.Token); err != nil || s.Principal.SubjectID != "user-1" {
		t.Fatalf("warm session needs SQL: %v", err)
	}
}

func TestRepositoryIntegrityErrorsSuspendAllSessions(t *testing.T) {
	fault := fmt.Errorf("query: %w", ErrSessionIntegrity)
	for _, op := range []string{"create", "find", "fixed touch", "revoke", "active"} {
		t.Run(op, func(t *testing.T) {
			f := sessions(t)
			g, d := f.issue(t)
			other, _ := f.issue(t)
			var err error
			switch op {
			case "create":
				f.db.createErr = fault
				_, err = f.Issue(t.Context(), "user-2", "", "")
			case "find":
				delete(f.cache.rows, d)
				f.db.findErr = fault
				_, err = f.AuthenticateSession(t.Context(), g.Token)
			case "fixed touch":
				f.at = f.at.Add(3 * time.Minute)
				f.db.touchErr = fault
				_, err = f.AuthenticateSession(t.Context(), g.Token)
			case "revoke":
				f.db.revokeErr = fault
				err = f.Logout(t.Context(), g.Token)
			case "active":
				f.db.activeErr = fault
				err = f.Reconcile(t.Context())
			}
			if !errors.Is(err, ErrSessionIntegrity) {
				t.Fatalf("lost integrity cause: %v", err)
			}
			unavailable(t, f, other.Token)
		})
	}
}

func TestSuspendPreventsInFlightReconcileFromReopening(t *testing.T) {
	f := sessions(t)
	g, _ := f.issue(t)
	started, release := make(chan struct{}), make(chan struct{})
	f.cache.beforePut = func() { close(started); <-release }
	finished := make(chan error, 1)
	go func() { finished <- f.Reconcile(t.Context()) }()
	<-started
	f.Suspend()
	unavailable(t, f, g.Token)
	close(release)
	if err := <-finished; !errors.Is(err, ErrSessionUnavailable) {
		t.Fatalf("obsolete reconciliation returned %v", err)
	}
	unavailable(t, f, g.Token)
}

func TestSuspendedRefillCannotPublishOrAuthenticate(t *testing.T) {
	f := sessions(t)
	g, d := f.issue(t)
	delete(f.cache.rows, d)
	started, release := make(chan struct{}), make(chan struct{})
	f.cache.beforePut = func() { close(started); <-release }
	finished := make(chan error, 1)
	go func() { _, err := f.AuthenticateSession(t.Context(), g.Token); finished <- err }()
	<-started
	f.Suspend()
	if f.Ready() {
		t.Fatal("still ready while a refill is blocked")
	}
	close(release)
	if err := <-finished; !errors.Is(err, ErrSessionUnavailable) {
		t.Fatalf("in-flight authentication succeeded after suspension: %v", err)
	}
	if len(f.index) != 0 {
		t.Fatal("suspended operation restored a proof")
	}
}

func TestInvalidationDuringSnapshotExcludesChangedRows(t *testing.T) {
	for _, all := range []bool{false, true} {
		f := sessions(t)
		g, d := f.issue(t)
		started, release := make(chan struct{}), make(chan struct{})
		f.cache.beforePut = func() { close(started); <-release }
		finished := make(chan error, 1)
		go func() { finished <- f.Reconcile(t.Context()) }()
		<-started
		if all {
			f.Invalidate("*")
		} else {
			f.Invalidate(d)
		}
		close(release)
		if err := <-finished; err != nil {
			t.Fatal(err)
		}
		delete(f.db.rows, d)
		if _, err := f.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
			t.Fatalf("trusted invalidated snapshot row: %v", err)
		}
	}
}

func TestInvalidationForcesACommittedRead(t *testing.T) {
	for _, all := range []bool{false, true} {
		f := sessions(t)
		g, d := f.issue(t)
		other, _ := f.issue(t)
		delete(f.db.rows, d)
		if all {
			f.Invalidate("*")
		} else {
			f.Invalidate(d)
		}
		if !all {
			if _, err := f.AuthenticateSession(t.Context(), other.Token); err != nil || f.db.finds != 0 {
				t.Fatal("unrelated credential lost its proof", err)
			}
		}
		if _, err := f.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
			t.Fatalf("trusted invalidated session: %v", err)
		}
	}
}

func TestCancelledReconcileCannotMarkReady(t *testing.T) {
	f := sessions(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := f.Reconcile(ctx); err == nil || f.Ready() {
		t.Fatal("cancelled scan enabled session operations")
	}
}

func TestSessionIntegrityCallbackObservesSuspendedManager(t *testing.T) {
	f := sessions(t)
	g, _ := f.issue(t)
	f.db.revokeErr = fmt.Errorf("table disappeared: %w", ErrSessionDataLoss)
	var reported error
	f.SetIntegrityHandler(func(err error) {
		reported = err
		if f.Ready() {
			t.Fatal("integrity callback ran before suspension")
		}
		// In particular, callback code can query or suspend the manager itself.
		f.Suspend()
	})
	err := f.Logout(t.Context(), g.Token)
	if !errors.Is(reported, ErrSessionDataLoss) || !errors.Is(err, ErrSessionIntegrity) || !errors.Is(err, ErrSessionUnavailable) {
		t.Fatalf("reported %v, returned %v", reported, err)
	}
}

func TestIssueCannotReturnGrantAfterSuspension(t *testing.T) {
	f := sessions(t)
	started, release := make(chan struct{}), make(chan struct{})
	f.cache.beforePut = func() { close(started); <-release }
	type result struct {
		grant Grant
		err   error
	}
	finished := make(chan result, 1)
	go func() { g, err := f.Issue(t.Context(), "user-1", "", ""); finished <- result{g, err} }()
	<-started
	f.Suspend()
	close(release)
	got := <-finished
	if got.grant != (Grant{}) || !errors.Is(got.err, ErrSessionUnavailable) || len(f.index) != 0 {
		t.Fatal("in-flight issuance returned a credential or restored trust", got.err)
	}
}

func TestInvalidationCannotBeUndoneByInFlightRefillOrIssue(t *testing.T) {
	for _, op := range []string{"issue", "refill", "wildcard"} {
		t.Run(op, func(t *testing.T) {
			f := sessions(t)
			var g Grant
			var d string
			if op != "issue" {
				g, d = f.issue(t)
				delete(f.cache.rows, d)
			}
			started, release := make(chan struct{}), make(chan struct{})
			f.cache.beforePut = func() { close(started); <-release }
			finished := make(chan error, 1)
			go func() {
				var err error
				if op == "issue" {
					g, err = f.Issue(t.Context(), "user-1", "", "")
				} else {
					_, err = f.AuthenticateSession(t.Context(), g.Token)
				}
				finished <- err
			}()
			<-started
			if op == "issue" {
				for k := range f.db.rows {
					d = k
				}
			}
			target := d
			if op == "wildcard" {
				target = "*"
			}
			invalidating, invalidated := make(chan struct{}), make(chan struct{})
			go func() { close(invalidating); f.Invalidate(target); close(invalidated) }()
			<-invalidating
			close(release)
			if err := <-finished; err != nil {
				t.Fatal(err)
			}
			<-invalidated
			delete(f.db.rows, d)
			if _, err := f.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, ErrInvalidCredential) {
				t.Fatalf("in-flight %s recreated invalidated credential: %v", op, err)
			}
		})
	}
}

func TestCacheRollbackAfterInvalidationCannotRestoreOlderRecord(t *testing.T) {
	f := sessions(t)
	g, d := f.issue(t)
	older := f.cache.rows[d]
	changed := older
	changed.UserAgent = "different browser"
	f.db.rows[d] = changed
	f.Invalidate(d)
	if _, err := f.AuthenticateSession(t.Context(), g.Token); err != nil {
		t.Fatal(err)
	}
	f.cache.rows[d] = older
	f.db.findErr = offline
	if _, err := f.AuthenticateSession(t.Context(), g.Token); !errors.Is(err, offline) {
		t.Fatalf("older cached record bypassed SQL: %v", err)
	}
}

func TestBeforeScanCannotOverrideConcurrentSuspension(t *testing.T) {
	f := sessions(t)
	f.issue(t)
	started, release := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- f.ReconcileAfter(t.Context(), func(context.Context) error { close(started); <-release; return nil })
	}()
	<-started
	f.Suspend()
	close(release)
	if err := <-done; !errors.Is(err, ErrSessionUnavailable) || f.Ready() {
		t.Fatal("suspend between recovery and scan was lost", err)
	}
	fault := fmt.Errorf("schema verification: %w", ErrSessionDataLoss)
	if err := f.ReconcileAfter(t.Context(), func(context.Context) error { return fault }); !errors.Is(err, ErrSessionDataLoss) || f.Ready() {
		t.Fatal("pre-scan fault enabled sessions", err)
	}
	if err := f.ReconcileAfter(t.Context(), func(ctx context.Context) error {
		if f.Ready() {
			t.Fatal("pre-scan hook ran before suspending admissions")
		}
		return ctx.Err()
	}); err != nil || !f.Ready() {
		t.Fatal("valid recovery did not enable sessions", err)
	}
}

func TestRecoveryWaitsForOutstandingIntegrityReport(t *testing.T) {
	f := sessions(t)
	g, _ := f.issue(t)
	f.db.revokeErr = ErrSessionDataLoss
	writing, persisted := make(chan struct{}), make(chan struct{})
	f.SetIntegrityHandler(func(error) { close(writing); <-persisted })
	finished := make(chan error, 1)
	go func() { finished <- f.Logout(t.Context(), g.Token) }()
	<-writing
	err := f.ReconcileAfter(t.Context(), func(context.Context) error { return nil })
	close(persisted)
	<-finished
	if !errors.Is(err, ErrSessionUnavailable) || f.Ready() {
		t.Fatal("recovery reopened before the integrity report became durable", err)
	}
}
