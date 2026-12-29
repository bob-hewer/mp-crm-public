package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"mpcrm/internal/core/messages"
	"sync/atomic"
	"testing"
	"time"
)

func TestNextCronStrictlyAfterAndTimeZone(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	next, err := Next("0 9 * * 1-5", "Europe/Moscow", start)
	if err != nil || !next.Equal(start.Add(6*time.Hour)) {
		t.Fatalf("next=%v error=%v", next, err)
	}
	for _, s := range []string{"", "@every 1s", "0 0 0 * * *", "* * * * * TZ=UTC", "0 0 31 2 *", "CRON_TZ=UTC * * * * *"} {
		if _, err := Next(s, "UTC", start); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted %q: %v", s, err)
		}
	}
	if _, err = Next("* * * * *", "not-a-zone", start); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

type runtimeFixture struct {
	claimed   atomic.Int32
	busy      atomic.Int32
	peak      atomic.Int32
	done      chan Job
	cancelled atomic.Int32
}

func (s *runtimeFixture) Claim(_ context.Context, _ []string, _ time.Duration) (Job, error) {
	if i := s.claimed.Add(1); i <= 4 {
		return Job{ID: string(rune('a' + i)), Kind: "demo", Group: "bulk", Token: "secret"}, nil
	}
	return Job{}, ErrEmpty
}
func (*runtimeFixture) Tick(context.Context) error                      { return nil }
func (*runtimeFixture) Renew(context.Context, Job, time.Duration) error { return nil }
func (s *runtimeFixture) Finish(ctx context.Context, j Job, _ Step) error {
	select {
	case s.done <- j:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (*runtimeFixture) Fail(context.Context, Job, time.Duration, bool, Failure) error {
	return errors.New("unexpected failure")
}
func TestDaemonCapsParallelismAndDrains(t *testing.T) {
	f := &runtimeFixture{done: make(chan Job, 4)}
	barrier := make(chan struct{})
	ready := make(chan struct{}, 4)
	reg := NewRegistry()
	reg.Register("bulk", "demo", func(ctx context.Context, j Job) (Step, error) {
		n := f.busy.Add(1)
		defer f.busy.Add(-1)
		for old := f.peak.Load(); n > old; old = f.peak.Load() {
			if f.peak.CompareAndSwap(old, n) {
				break
			}
		}
		ready <- struct{}{}
		select {
		case <-barrier:
			return Step{Done: true}, nil
		case <-ctx.Done():
			return Step{}, ctx.Err()
		}
	}, nil)
	host := NewRunner(f, reg, 2)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	stopped := make(chan struct{})
	go func() { defer close(stopped); host.Run(ctx) }()
	for range 2 {
		select {
		case <-ready:
		case <-ctx.Done():
			t.Fatal("slots did not run")
		}
	}
	close(barrier)
	for range 4 {
		select {
		case <-f.done:
		case <-ctx.Done():
			t.Fatal("did not finish")
		}
	}
	cancel()
	<-stopped
	if f.peak.Load() != 2 {
		t.Fatal(f.peak.Load())
	}
	if err := reg.ValidateSchedule(t.Context(), "owner", "bulk", "demo", json.RawMessage("{}")); !errors.Is(err, ErrInvalid) {
		t.Fatal("system job schedulable", err)
	}
}

type idleQueue struct {
	runtimeFixture
	checked chan struct{}
}

func (s *idleQueue) Claim(context.Context, []string, time.Duration) (Job, error) {
	switch s.claimed.Add(1) {
	case 1:
		close(s.checked)
	case 2:
		return Job{ID: "added", Kind: "demo", Group: "bulk"}, nil
	}
	return Job{}, ErrEmpty
}

func TestCommittedJobWakesIdleRunner(t *testing.T) {
	f := &idleQueue{runtimeFixture: runtimeFixture{done: make(chan Job, 1)}, checked: make(chan struct{})}
	reg := NewRegistry()
	reg.Register("bulk", "demo", func(context.Context, Job) (Step, error) { return Step{Done: true}, nil }, nil)
	host := NewRunner(f, reg, 1)
	host.poll = time.Hour
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	exited := make(chan struct{})
	go func() { defer close(exited); host.Run(ctx) }()
	defer func() { cancel(); <-exited }()
	select {
	case <-f.checked:
		host.Wake()
	case <-ctx.Done():
		t.Fatal("dispatcher did not check the empty queue")
	}
	select {
	case <-f.done:
	case <-ctx.Done():
		t.Fatal("committed work waited for the poll timer")
	}
}

func TestFreeSlotContinuesBeforePollingDeadline(t *testing.T) {
	f := &runtimeFixture{done: make(chan Job, 4)}
	r := NewRegistry()
	r.Register("bulk", "demo", func(context.Context, Job) (Step, error) { return Step{Done: true}, nil }, nil)
	host := NewRunner(f, r, 1)
	host.poll = time.Hour
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	exited := make(chan struct{})
	go func() { defer close(exited); host.Run(ctx) }()
	defer func() { cancel(); <-exited }()
	for range 4 {
		select {
		case <-f.done:
		case <-ctx.Done():
			t.Fatal("an idle queue waited until the next polling deadline")
		}
	}
}

type leaseFailureFixture struct {
	runtimeFixture
	started    chan struct{}
	stopped    chan struct{}
	renewCalls atomic.Int32
	failCalls  atomic.Int32
}

func (f *leaseFailureFixture) Renew(context.Context, Job, time.Duration) error {
	f.renewCalls.Add(1)
	return ErrLeaseLost
}
func (f *leaseFailureFixture) Fail(context.Context, Job, time.Duration, bool, Failure) error {
	f.failCalls.Add(1)
	return nil
}
func TestLeaseLossCancelsWithoutFinishing(t *testing.T) {
	f := &leaseFailureFixture{runtimeFixture: runtimeFixture{done: make(chan Job, 1)}, started: make(chan struct{}), stopped: make(chan struct{})}
	r := NewRegistry()
	r.Register("bulk", "demo", func(ctx context.Context, _ Job) (Step, error) {
		close(f.started)
		<-ctx.Done()
		close(f.stopped)
		return Step{}, ctx.Err()
	}, nil)
	host := NewRunner(f, r, 1)
	host.lease = 15 * time.Millisecond
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	host.execute(ctx, Job{Group: "bulk", Kind: "demo", Token: "old"})
	if len(f.done) != 0 || f.failCalls.Load() != 0 || f.renewCalls.Load() == 0 || ctx.Err() != nil {
		t.Fatal("acknowledged or continued after losing ownership")
	}
}

type failedStep struct {
	runtimeFixture
	delay    time.Duration
	terminal bool
	code     string
}

func (f *failedStep) Fail(_ context.Context, _ Job, delay time.Duration, terminal bool, failure Failure) error {
	f.delay, f.terminal, f.code = delay, terminal, failure.Code
	return nil
}
func TestFailuresExposeOnlySafeCodesAndKeepRetryingMissingCopies(t *testing.T) {
	for _, tt := range []struct {
		err      error
		attempt  int
		code     string
		terminal bool
		delay    time.Duration
	}{
		{errors.New("sensitive source data"), 1, "handler_failed", false, 5 * time.Second},
		{errors.New("sensitive source data"), 3, "handler_failed", false, 20 * time.Second},
		{ErrPermanent, 1, "permanent_failure", true, 5 * time.Second},
		{errors.New("sensitive source data"), 8, "retry_exhausted", true, 5 * time.Minute},
		{ErrKeepRetrying, 40, "repair_pending", false, 5 * time.Minute},
	} {
		f := &failedStep{}
		reg := NewRegistry()
		h := func(context.Context, Job) (Step, error) { return Step{}, tt.err }
		if tt.err == ErrKeepRetrying {
			reg.RegisterRecovery("bulk", "example", h)
		} else {
			reg.Register("bulk", "example", h, nil)
		}
		NewRunner(f, reg, 1).execute(t.Context(), Job{Group: "bulk", Kind: "example", Attempts: tt.attempt})
		if f.code != tt.code || f.terminal != tt.terminal || f.delay != tt.delay {
			t.Errorf("%+v => %v %v %v", tt, f.code, f.terminal, f.delay)
		}
	}
}

type failedTick struct{ runtimeFixture }

func (*failedTick) Tick(context.Context) error { return errors.New("schedule store unavailable") }
func TestScheduleFailureDoesNotBlockAlreadyReadyWork(t *testing.T) {
	f := &failedTick{runtimeFixture{done: make(chan Job, 4)}}
	reg := NewRegistry()
	reg.Register("bulk", "demo", func(context.Context, Job) (Step, error) { return Step{Done: true}, nil }, nil)
	host := NewRunner(f, reg, 1)
	host.poll = time.Hour
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	exited := make(chan struct{})
	go func() { defer close(exited); host.Run(ctx) }()
	select {
	case <-f.done:
		cancel()
	case <-ctx.Done():
		t.Error("could not dispatch existing work")
	}
	<-exited
}

func TestStepCommittedWithDomainWritesNeedsNoSecondAcknowledgement(t *testing.T) {
	f := &runtimeFixture{done: make(chan Job, 1)}
	reg := NewRegistry()
	reg.Register("bulk", "example", func(context.Context, Job) (Step, error) { return Step{Committed: true}, nil }, nil)
	NewRunner(f, reg, 1).execute(t.Context(), Job{Group: "bulk", Kind: "example", Attempts: 1})
	if len(f.done) != 0 {
		t.Fatal("step already committed in database was acknowledged twice")
	}
}

func TestAtomicStepQuiescesHeartbeatBeforeRecordSnapshot(t *testing.T) {
	f := &atomicHeartbeatFixture{}
	reg := NewRegistry()
	reg.Register("bulk", "example", func(ctx context.Context, _ Job) (Step, error) {
		if err := BeginAtomicStep(ctx); err != nil {
			return Step{}, err
		}
		n := f.count.Load()
		if n < 1 {
			t.Error("final renewal missing")
		}
		time.Sleep(3 * 10 * time.Millisecond)
		if f.count.Load() != n {
			t.Error("heartbeat overlapped the database transaction")
		}
		return Step{Committed: true}, nil
	}, nil)
	host := NewRunner(f, reg, 1)
	host.lease = 15 * time.Millisecond
	host.execute(t.Context(), Job{Group: "bulk", Kind: "example"})
}

type atomicHeartbeatFixture struct {
	runtimeFixture
	count atomic.Int32
}

func (f *atomicHeartbeatFixture) Renew(context.Context, Job, time.Duration) error {
	f.count.Add(1)
	return nil
}

func TestRepeatedExpiredStepsRespectOrdinaryAttemptBudget(t *testing.T) {
	for _, recovery := range []bool{false, true} {
		f := &failedStep{}
		reg := NewRegistry()
		called := false
		h := func(context.Context, Job) (Step, error) { called = true; return Step{}, ErrKeepRetrying }
		if recovery {
			reg.RegisterRecovery("storage", "example", h)
		} else {
			reg.Register("bulk", "example", h, nil)
		}
		NewRunner(f, reg, 1).execute(t.Context(), Job{Group: reg.kinds["example"].group, Kind: "example", Attempts: 9, LastError: FailureLeaseExpired})
		if recovery {
			if !called || f.terminal {
				t.Fatal("lost mandatory recovery")
			}
		} else if called || !f.terminal || f.code != FailureExhausted {
			t.Fatal("expired job repeated without limit")
		}
	}
}

func TestRecoveryRemainsPendingAfterHandlerPanic(t *testing.T) {
	f := &failedStep{}
	reg := NewRegistry()
	reg.RegisterRecovery("storage", "repair", func(context.Context, Job) (Step, error) { panic("temporary provider fault") })
	NewRunner(f, reg, 1).execute(t.Context(), Job{Group: "storage", Kind: "repair", Attempts: 8})
	if f.terminal || f.code != FailureHandler || f.delay != 5*time.Minute {
		t.Fatalf("recovery disappeared after handler failure: terminal=%v code=%q delay=%s", f.terminal, f.code, f.delay)
	}
}

func TestSourceRowMessage(t *testing.T) {
	cause := errors.New("invalid {row} @:required")
	err := AtRow(3, cause)
	if !errors.Is(err, cause) || err.Error() != "source row 3: invalid {row} @:required" {
		t.Fatal(err)
	}
	if got := RowMessage(3, cause.Error(), messages.Context{Locale: "ru"}); got != "Строка 3. invalid {row} @:required" {
		t.Fatal(got)
	}
}
