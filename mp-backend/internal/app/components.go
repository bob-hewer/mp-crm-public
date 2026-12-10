package app

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
)

// Component owns its resources until it returns. Call ready after startup and
// finish cleaning up when the application cancels ctx.
type Component func(ctx context.Context, ready func()) error

type ComponentState struct {
	Name  string
	State string
}

type activation struct {
	stopped func(string) error // installed under mu for shutdown progress
	cancel  context.CancelFunc
	ready   chan struct{}
	done    chan struct{}
	err     error
}

type componentSlot struct {
	run    Component
	state  string
	active *activation
}

// ComponentManager takes ownership of activations, independently of the
// request that started them. Creating the manager starts no goroutines.
type ComponentManager struct {
	owner   context.Context
	mu      sync.Mutex
	slots   map[string]*componentSlot
	closing bool
}

func NewComponentManager(owner context.Context, components map[string]Component) *ComponentManager {
	m := &ComponentManager{owner: owner, slots: make(map[string]*componentSlot, len(components))}
	for name, run := range components {
		m.slots[name] = &componentSlot{run: run, state: "stopped"}
	}
	return m
}

func (m *ComponentManager) Snapshot() []ComponentState {
	m.mu.Lock()
	defer m.mu.Unlock()
	states := make([]ComponentState, 0, len(m.slots))
	for name, s := range m.slots {
		states = append(states, ComponentState{name, s.state})
	}
	sort.Slice(states, func(i, j int) bool { return states[i].Name < states[j].Name })
	return states
}

func (m *ComponentManager) Start(request context.Context, name string) error {
	if err := request.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	s, ok := m.slots[name]
	switch {
	case !ok:
		m.mu.Unlock()
		return fmt.Errorf("unknown component %q", name)
	case m.closing || s.state == "stopping":
		m.mu.Unlock()
		return fmt.Errorf("cannot start %q during shutdown", name)
	case s.state == "running":
		m.mu.Unlock()
		return nil
	}
	if s.active == nil {
		// Only the manager may cancel the lifetime of an independent component.
		life, cancel := context.WithCancel(m.owner)
		s.active = &activation{cancel: cancel, ready: make(chan struct{}), done: make(chan struct{})}
		s.state = "starting"
		go m.run(life, s, s.active)
	}
	active := s.active
	m.mu.Unlock()
	select {
	case <-request.Done():
		return request.Err()
	case <-active.ready:
		return nil
	case <-active.done:
		if active.err != nil {
			return active.err
		}
		return fmt.Errorf("component %q exited during startup", name)
	}
}

func (m *ComponentManager) run(ctx context.Context, s *componentSlot, a *activation) {
	ready := func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if s.active == a && s.state == "starting" {
			s.state = "running"
			close(a.ready)
		}
	}
	var err error
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("component panic: %v", r)
		}
		m.mu.Lock()
		if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
			err = nil
		}
		state := "stopped"
		if err != nil {
			state = "failed"
		}
		s.state = state
		s.active = nil
		report := a.stopped
		m.mu.Unlock()
		a.cancel()
		// Publish the transition before notifying waiters. The manager lock
		// must not be held across the reporter's output.
		if report != nil {
			err = errors.Join(err, report(state))
		}
		a.err = err
		close(a.done)
	}()
	err = s.run(ctx, ready)
}

func (m *ComponentManager) Stop(ctx context.Context, name string) error {
	m.mu.Lock()
	s, ok := m.slots[name]
	if !ok {
		m.mu.Unlock()
		return fmt.Errorf("unknown component %q", name)
	}
	a := stopSlot(s)
	m.mu.Unlock()
	if a == nil {
		return nil
	}
	return waitForStop(ctx, a)
}

func stopSlot(s *componentSlot) *activation {
	if s.active != nil {
		s.state = "stopping"
		s.active.cancel()
	}
	return s.active
}

func waitForStop(ctx context.Context, a *activation) error {
	select {
	case <-a.done:
		return a.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *ComponentManager) beginShutdown(report func(ComponentState) error) map[string]*activation {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closing = true
	pending := make(map[string]*activation)
	for name, s := range m.slots {
		if a := stopSlot(s); a != nil {
			a.stopped = func(state string) error { return report(ComponentState{name, state}) }
			pending[name] = a
		}
	}
	return pending
}
