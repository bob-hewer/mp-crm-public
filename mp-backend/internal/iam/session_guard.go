package iam

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
)

var (
	ErrSessionIntegrity   = errors.New("session storage integrity check failed")
	ErrSessionDataLoss    = fmt.Errorf("session storage data loss: %w", ErrSessionIntegrity)
	ErrSessionUnavailable = errors.New("session storage unavailable")
)

// A distinct snapshot identifies each recovery attempt. Notifications received
// during the scan exclude the affected SQL rows from the new local cache index.
type sessionSnapshot struct {
	excluded   map[string]struct{}
	discardAll bool
}

func (m *SessionManager) Ready() bool {
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	return !m.suspended
}

func (m *SessionManager) SetIntegrityHandler(report func(error)) {
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	m.reportIntegrity = report
}

func (m *SessionManager) Suspend() {
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	m.suspendLocked()
}

func (m *SessionManager) suspendLocked() {
	m.signalWatchersLocked("", true)
	m.suspended = true
	m.snapshot = nil
	clear(m.index)
}

func (m *SessionManager) integrityFault() func(error) {
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	m.suspendLocked()
	report := m.reportIntegrity
	if report == nil {
		return nil
	}
	// A recovery attempt must not outrun persistence of this incident. Run
	// the application callback outside all manager locks to avoid lock cycles.
	m.pendingReports++
	return func(err error) {
		defer func() { m.indexMu.Lock(); m.pendingReports--; m.indexMu.Unlock() }()
		report(err)
	}
}

// Reconcile blocks admissions, drains operations that already entered and
// publishes one complete SQL snapshot. A newer suspension always wins.
func (m *SessionManager) Reconcile(ctx context.Context) error {
	return m.ReconcileAfter(ctx, nil)
}

// ReconcileAfter verifies external recovery evidence before reading any SQL
// records. Both steps run within the same recovery attempt.
func (m *SessionManager) ReconcileAfter(ctx context.Context, beforeScan func(context.Context) error) error {
	snapshot := &sessionSnapshot{excluded: make(map[string]struct{})}
	m.indexMu.Lock()
	if m.pendingReports != 0 {
		m.indexMu.Unlock()
		return ErrSessionUnavailable
	}
	m.signalWatchersLocked("", true)
	m.suspended, m.snapshot = true, snapshot
	clear(m.index)
	m.indexMu.Unlock()

	var fault error
	var report func(error)
	defer func() {
		if report != nil {
			report(fault)
		}
	}()
	m.admission.Lock()
	defer m.admission.Unlock()

	m.indexMu.Lock()
	current := m.snapshot == snapshot
	m.indexMu.Unlock()
	if !current {
		return ErrSessionUnavailable
	}

	index := make(map[string]verification)
	err := ctx.Err()
	if err == nil && beforeScan != nil {
		err = beforeScan(ctx)
	}
	if err == nil {
		m.indexMu.Lock()
		current = m.snapshot == snapshot
		m.indexMu.Unlock()
		if !current {
			return ErrSessionUnavailable
		}
		err = ctx.Err()
	}
	if err == nil {
		err = m.scan(ctx, index)
	}
	if err == nil {
		err = ctx.Err()
	}
	if errors.Is(err, ErrSessionIntegrity) {
		fault, report = err, m.integrityFault()
		return errors.Join(ErrSessionUnavailable, err)
	}
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	if m.snapshot != snapshot {
		return ErrSessionUnavailable
	}
	m.snapshot = nil
	if err != nil {
		return errors.Join(ErrSessionUnavailable, err)
	}
	if snapshot.discardAll {
		clear(index)
	} else {
		for d := range snapshot.excluded {
			delete(index, d)
		}
	}
	m.index, m.suspended = index, false
	return nil
}

// Invalidate withdraws trust without depending on Redis being reachable. The
// next request must read PostgreSQL before it can trust any cached version.
func (m *SessionManager) Invalidate(d string) {
	first, err := hex.DecodeString(d)
	all := err != nil || len(first) != 32 || d != hex.EncodeToString(first)
	if m.invalidateWhileSuspended(d, all) {
		return
	}
	if all {
		// In the healthy state, wait for earlier in-flight fills and issuance.
		// Taking stripes in index order cannot deadlock with a targeted operation.
		for i := range m.locks {
			m.locks[i].Lock()
		}
		defer func() {
			for i := range m.locks {
				m.locks[i].Unlock()
			}
		}()
	} else {
		lock := &m.locks[int(first[0])%len(m.locks)]
		lock.Lock()
		defer lock.Unlock()
	}
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	m.excludeLocked(d, all)
}

func (m *SessionManager) invalidateWhileSuspended(d string, all bool) bool {
	m.indexMu.Lock()
	defer m.indexMu.Unlock()
	if !m.suspended {
		return false
	}
	m.excludeLocked(d, all)
	return true
}
func (m *SessionManager) excludeLocked(d string, all bool) {
	m.signalWatchersLocked(d, all)
	if all {
		clear(m.index)
	} else {
		delete(m.index, d)
	}
	if s := m.snapshot; s != nil {
		if all {
			s.discardAll = true
			clear(s.excluded)
		} else if !s.discardAll {
			s.excluded[d] = struct{}{}
		}
	}
}

// A suspended manager rejects new calls immediately, even while a long SQL
// scan is in progress. Recheck after the operation to reject in-flight results.
func whileReady[T any](m *SessionManager, run func() (T, error)) (T, error) {
	var zero T
	if !m.Ready() {
		return zero, ErrSessionUnavailable
	}
	var fault error
	var report func(error)
	defer func() {
		if report != nil {
			report(fault)
		}
	}()
	m.admission.RLock()
	defer m.admission.RUnlock()
	if !m.Ready() {
		return zero, ErrSessionUnavailable
	}
	value, err := run()
	if errors.Is(err, ErrSessionIntegrity) {
		fault, report = err, m.integrityFault()
		return zero, errors.Join(ErrSessionUnavailable, err)
	}
	if !m.Ready() {
		return zero, ErrSessionUnavailable
	}
	return value, err
}

func (m *SessionManager) Issue(ctx context.Context, subjectID, ip, userAgent string) (Grant, error) {
	return whileReady(m, func() (Grant, error) { return m.issue(ctx, subjectID, ip, userAgent) })
}

func (m *SessionManager) AuthenticateSession(ctx context.Context, token string) (Session, error) {
	return whileReady(m, func() (Session, error) { return m.authenticateSession(ctx, token) })
}

func (m *SessionManager) Logout(ctx context.Context, token string) error {
	_, err := whileReady(m, func() (struct{}, error) { return struct{}{}, m.logout(ctx, token) })
	return err
}

// CheckSession verifies an open socket without counting a server wake-up
// as user activity. In particular a sliding session can still expire.
func (m *SessionManager) CheckSession(ctx context.Context, token string) (Session, error) {
	row, err := m.passiveRecord(ctx, token)
	if err != nil {
		return Session{}, err
	}
	return Session{Principal: Principal{SubjectID: row.SubjectID}, CSRFToken: row.CSRFToken}, nil
}

func (m *SessionManager) passiveRecord(ctx context.Context, token string) (SessionRecord, error) {
	return whileReady(m, func() (SessionRecord, error) {
		if !validToken(token) || m.repo == nil {
			return SessionRecord{}, ErrInvalidCredential
		}
		d, _ := digest(token)
		row, err := m.repo.Find(ctx, d)
		if err != nil {
			return SessionRecord{}, err
		}
		return row, validateRecord(row, d, m.now())
	})
}
