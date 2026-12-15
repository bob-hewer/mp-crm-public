package postgres

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/iam"
)

const sessionChannel = "mpcrm_session_changes"

// SessionMonitorTarget discards trust on a gap. Reconcile must honor concurrent
// Invalidate and Suspend calls when it publishes a newly read snapshot.
type SessionMonitorTarget interface {
	Ready() bool
	Suspend()
	Fault(error)
	Invalidate(string)
	Reconcile(context.Context) error
}

type SessionMonitor struct {
	repo           *SessionRepository
	target         SessionMonitorTarget
	first          chan struct{}
	firstOnce      sync.Once
	healthInterval time.Duration
}

func NewSessionMonitor(repo *SessionRepository, target SessionMonitorTarget) *SessionMonitor {
	return &SessionMonitor{repo: repo, target: target, first: make(chan struct{}), healthInterval: 2 * time.Second}
}

// InitialAttempt closes once the first reconciliation has finished or the
// monitor has confirmed unavailability. Run keeps retrying after a failure.
func (m *SessionMonitor) InitialAttempt() <-chan struct{} { return m.first }

func (m *SessionMonitor) attempted() { m.firstOnce.Do(func() { close(m.first) }) }

// Run owns the listener until cancellation. PostgreSQL NOTIFY is asynchronous:
// another process can briefly see cached state between commit and delivery.
// A heartbeat bounds detection of a silent connection failure independently
// of notification traffic and of requests served from cache.
func (m *SessionMonitor) Run(ctx context.Context) {
	m.target.Suspend()
	defer m.attempted()
	const minRetry = 250 * time.Millisecond
	retry := minRetry
	lastState := ""
	transition := func(state string) {
		if lastState != state {
			log.Print("Session monitor: ", state)
			lastState = state
		}
	}
	for ctx.Err() == nil {
		err := m.listen(ctx, func() {
			transition("listening")
			retry = minRetry
			m.attempted()
		})
		m.target.Suspend()
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, iam.ErrSessionIntegrity) {
			transition("session storage integrity check failed; sessions suspended")
		} else {
			transition("unavailable; sessions suspended")
		}
		m.attempted()
		timer := time.NewTimer(retry)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		retry = min(2*retry, 5*time.Second)
	}
}

func (m *SessionMonitor) listen(parent context.Context, ready func()) error {
	// An independent connection leaves the whole query pool available even
	// when MaxConns is one. LISTEN runs in autocommit before the snapshot.
	c, cancel := context.WithTimeout(parent, probeTimeout)
	conn, err := pgx.ConnectConfig(c, m.repo.pool.Config().ConnConfig.Copy())
	cancel()
	if err != nil {
		return err
	}
	defer func() {
		end, cancel := context.WithTimeout(context.Background(), probeTimeout)
		defer cancel()
		_ = conn.Close(end)
	}()
	c, cancel = context.WithTimeout(parent, probeTimeout)
	_, err = conn.Exec(c, "LISTEN "+sessionChannel)
	cancel()
	if err != nil {
		return err
	}

	ctx, stop := context.WithCancel(parent)
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		m.read(ctx, conn)
		stop()
		m.target.Suspend()
	}()
	defer func() {
		// In particular, do not remain usable while reconnecting or waiting
		// for driver cleanup after a failed schema check.
		m.target.Suspend()
		stop()
		<-readerDone
	}()
	if err := m.verify(ctx, true); err != nil {
		return err
	}

	warm, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = m.target.Reconcile(warm)
	cancel()
	if err != nil {
		m.reportIntegrity(err)
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	ready()

	tick := time.NewTicker(m.healthInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
			if err := m.verify(ctx, false); err != nil {
				return err
			}
			// A request may have suspended the index before a schema repair
			// happened elsewhere. Only a fresh snapshot can restore trust.
			if !m.target.Ready() {
				return iam.ErrSessionUnavailable
			}
		}
	}
}

func (m *SessionMonitor) verify(ctx context.Context, allowRepair bool) error {
	check := func(op func(context.Context) error) error {
		bounded, cancel := context.WithTimeout(ctx, probeTimeout)
		defer cancel()
		err := op(bounded)
		m.reportIntegrity(err)
		return err
	}
	err := check(m.repo.Check)
	if !allowRepair || !errors.Is(err, iam.ErrSessionIntegrity) {
		return err
	}
	if err = check(m.repo.Repair); err != nil {
		return err
	}
	return check(m.repo.Check)
}

func (m *SessionMonitor) reportIntegrity(err error) {
	if errors.Is(err, iam.ErrSessionIntegrity) {
		// Persist the original finding before a repair may change the evidence.
		m.target.Suspend()
		m.target.Fault(err)
	}
}

// The reader runs during schema checks and reconciliation as well as steady
// state. Only this goroutine accesses the listener after LISTEN commits.
func (m *SessionMonitor) read(ctx context.Context, conn *pgx.Conn) {
	nextPing := time.Now().Add(m.healthInterval)
	for ctx.Err() == nil {
		// Test the time even when WaitForNotification returns immediately
		// from pgx's pending queue under continuous write traffic.
		if !time.Now().Before(nextPing) {
			ping, cancel := context.WithTimeout(ctx, probeTimeout)
			err := conn.Ping(ping)
			cancel()
			if err != nil {
				return
			}
			nextPing = time.Now().Add(m.healthInterval)
		}
		wait, cancel := context.WithDeadline(ctx, nextPing)
		n, err := conn.WaitForNotification(wait)
		cancel()
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) && !conn.IsClosed() {
				continue
			}
			return
		}
		if n != nil && n.Channel == sessionChannel && validSessionHint(n.Payload) {
			m.target.Invalidate(n.Payload)
		}
	}
}

func validSessionHint(s string) bool {
	if s == "*" {
		return true
	}
	if len(s) != 64 {
		return false
	}
	for i := range len(s) {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
