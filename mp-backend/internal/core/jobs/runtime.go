package jobs

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"
)

type Runner struct {
	store       Store
	registry    *Registry
	slots       int
	poll, lease time.Duration
	wake        chan struct{}
}

func NewRunner(store Store, r *Registry, slots int) *Runner {
	if slots <= 0 || store == nil || r == nil {
		panic("invalid job runner")
	}
	return &Runner{store: store, registry: r, slots: slots, poll: time.Second, lease: time.Minute, wake: make(chan struct{}, 1)}
}

// Wake asks the dispatcher to check for eligible jobs after a commit or
// a released slot. A single pending signal suffices even for a burst of jobs.
func (r *Runner) Wake() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// Run uses bounded in-process goroutines. The timer also releases cron batches
// when all execution slots are occupied. PostgreSQL decides which lane is free.
func (r *Runner) Run(ctx context.Context) {
	ticker := time.NewTicker(r.poll)
	defer ticker.Stop()
	ready := make(chan struct{}, r.slots)
	var running sync.WaitGroup
	defer running.Wait()
	tick := true
	failed := false
	var scheduleFailed bool
	for ctx.Err() == nil {
		var err error
		if tick {
			tickErr := r.store.Tick(ctx)
			if tickErr != nil && !scheduleFailed && ctx.Err() == nil {
				log.Print("jobs: scheduler temporarily unavailable")
			}
			scheduleFailed = tickErr != nil
			tick = false
		}
		for burst := 0; burst < r.slots && err == nil && len(ready) < r.slots && ctx.Err() == nil; burst++ {
			var j Job
			j, err = r.store.Claim(ctx, r.registry.names, r.lease)
			if errors.Is(err, ErrEmpty) {
				err = nil
				break
			}
			if err != nil {
				break
			}
			ready <- struct{}{}
			running.Go(func() {
				defer func() {
					<-ready
					r.Wake()
				}()
				r.execute(ctx, j)
			})
		}
		if err != nil && !failed && ctx.Err() == nil {
			log.Print("jobs: dispatcher temporarily unavailable")
		}
		failed = err != nil
		select {
		case <-ctx.Done():
			return
		case <-r.wake:
		case <-ticker.C:
			tick = true
		}
	}
}
func (r *Runner) execute(parent context.Context, j Job) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	d, ok := r.registry.kinds[j.Kind]
	if !ok || d.group != j.Group {
		_ = r.store.Fail(ctx, j, 0, true, Failure{Code: FailurePermanent})
		return
	}
	recovery := d.recovery != nil && d.recovery(j.Checkpoint)
	// The old holder might have rolled back after expiry and could no longer
	// record its failure. Enforce the budget while this fresh claim is valid.
	if !recovery && j.Attempts > 8 && j.LastError == FailureLeaseExpired {
		if err := r.store.Fail(ctx, j, 0, true, Failure{Code: FailureExhausted}); err != nil && !errors.Is(err, ErrLeaseLost) && ctx.Err() == nil {
			log.Printf("jobs: could not acknowledge job %s", j.ID)
		}
		return
	}
	// Every lease renewal is fenced by the current token. Stop domain work as
	// soon as ownership can no longer be proved, including after a DB outage.
	stop := make(chan struct{})
	renewed := make(chan struct{})
	go func() {
		defer close(renewed)
		t := time.NewTicker(r.lease / 3)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ctx.Done():
				return
			case <-t.C:
				renew, done := context.WithTimeout(ctx, r.lease/3)
				err := r.store.Renew(renew, j, r.lease)
				done()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	stopRenewals := sync.OnceFunc(func() { close(stop); <-renewed })
	begin := sync.OnceValue(func() error {
		stopRenewals()
		if err := ctx.Err(); err != nil {
			return err
		}
		renewal, done := context.WithTimeout(ctx, r.lease/3)
		defer done()
		if err := r.store.Renew(renewal, j, r.lease); err != nil {
			cancel()
			return err
		}
		return nil
	})
	step, err := call(context.WithValue(ctx, atomicStepKey{}, begin), d.run, j)
	stopRenewals()
	if ctx.Err() != nil || (err == nil && step.Committed) {
		return
	}
	commit, done := context.WithTimeout(ctx, r.lease/3)
	defer done()
	if err == nil {
		err = r.store.Finish(commit, j, step)
	} else {
		code, terminal := FailureHandler, false
		switch {
		case errors.Is(err, ErrPermanent):
			code, terminal = FailurePermanent, true
		case recovery && errors.Is(err, ErrKeepRetrying):
			code = FailureRepairPending
		// Mandatory recovery retains its durable job even when a provider
		// panics or returns an unclassified error. A later healthy run can repair it.
		case !recovery && j.Attempts >= 8:
			code, terminal = FailureExhausted, true
		}
		failure := Failure{Code: code}
		if terminal {
			failure.Row = failedRow(err)
		}
		err = r.store.Fail(commit, j, retryDelay(j.Attempts), terminal, failure)
		if err == nil {
			log.Printf("job failure: event=%s code=%s attempt=%d", j.ID, code, j.Attempts)
		}
	}
	if err != nil && !errors.Is(err, ErrLeaseLost) && ctx.Err() == nil {
		log.Printf("jobs: could not acknowledge job %s", j.ID)
	}
}
func call(ctx context.Context, h Handler, j Job) (step Step, err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("job handler panicked")
		}
	}()
	return h(ctx, j)
}

func retryDelay(attempts int) time.Duration {
	return min(5*time.Minute, (5*time.Second)<<min(6, max(0, attempts-1)))
}

type atomicStepKey struct{}

// BeginAtomicStep hands ownership from a renewable execution lease to a fenced
// database transaction. An in-flight heartbeat must finish before a serializable
// handler takes its snapshot. The handler then validates and locks the live
// lease as its first mutation, retaining the lock until the effects commit.
// Call only after slow external I/O. Direct callers still require the DB fence.
func BeginAtomicStep(ctx context.Context) error {
	if begin, ok := ctx.Value(atomicStepKey{}).(func() error); ok {
		return begin()
	}
	return ctx.Err()
}
