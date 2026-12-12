package iam

import (
	"context"
	"errors"
	"sync"
	"testing"
)

type memoryBootstrap struct {
	sync.Mutex
	state  RegistrationState
	admins int
	fail   bool
}

func (m *memoryBootstrap) CheckInvitation(_ context.Context, login, key string) error {
	if key != "valid-invite" || login != "invited" {
		return ErrInvalidInvitation
	}
	return nil
}

func (m *memoryBootstrap) State(context.Context) (RegistrationState, error) {
	m.Lock()
	defer m.Unlock()
	return m.state, nil
}

type testTx struct {
	state  RegistrationState
	admins int
	fail   bool
}

func (tx *testTx) State(context.Context) (RegistrationState, error) { return tx.state, nil }
func (tx *testTx) CreateAdministrator(context.Context, string, string) error {
	tx.admins++
	tx.state.NoUsers = false
	return nil
}
func (tx *testTx) SealRegistration(context.Context) error {
	if tx.fail {
		return errors.New("write failed")
	}
	tx.state.NeverCompleted = false
	return nil
}
func (m *memoryBootstrap) WithRegistrationLock(ctx context.Context, fn func(RegistrationTx) error) error {
	m.Lock()
	defer m.Unlock()
	tx := testTx{m.state, m.admins, m.fail}
	if err := fn(&tx); err != nil {
		return err
	}
	m.state, m.admins = tx.state, tx.admins
	return nil
}
func TestRegistrationEligibility(t *testing.T) {
	for _, s := range []RegistrationState{{}, {NeverCompleted: true, NoUsers: false, NoBusinessData: true}, {NeverCompleted: true, NoUsers: true, NoBusinessData: false}, {NeverCompleted: false, NoUsers: true, NoBusinessData: true}} {
		store := &memoryBootstrap{state: s}
		reg := NewRegistration(store)
		if open, err := reg.Available(t.Context()); open || err != nil {
			t.Fatal(s, open, err)
		}
		if err := reg.Register(t.Context(), "first", "secret", nil); !errors.Is(err, ErrInvitationRequired) || store.admins != 0 {
			t.Fatal(s, err)
		}
	}
}
func TestRegistrationCommitAndPermanentClosure(t *testing.T) {
	initial := RegistrationState{NeverCompleted: true, NoUsers: true, NoBusinessData: true}
	store := &memoryBootstrap{state: initial, fail: true}
	reg := NewRegistration(store)
	const password = "sufficient test password"
	if err := reg.Register(t.Context(), "first", password, nil); err == nil || store.admins != 0 || store.state != initial {
		t.Fatal("failed transaction leaked state")
	}
	store.fail = false
	results := make(chan error, 8)
	for range cap(results) {
		go func() { results <- reg.Register(t.Context(), "first", password, nil) }()
	}
	ok := 0
	for range cap(results) {
		err := <-results
		if err == nil {
			ok++
		} else if !errors.Is(err, ErrInvitationRequired) {
			t.Fatal(err)
		}
	}
	if ok != 1 || store.admins != 1 {
		t.Fatal(ok, store.admins)
	}
	store.state.NoUsers = true
	if err := reg.Register(t.Context(), "another", "secret", nil); !errors.Is(err, ErrInvitationRequired) {
		t.Fatal("deleting last user reopened registration", err)
	}
}

func (tx *testTx) CreateInvitedAccount(_ context.Context, login, password, key string) error {
	if key != "valid-invite" || login != "invited" {
		return ErrInvalidInvitation
	}
	tx.state.NoUsers = false
	return nil
}
func TestInvitedRegistrationNeverFallsBackToAdministrator(t *testing.T) {
	for _, fresh := range []bool{true, false} {
		store := &memoryBootstrap{state: RegistrationState{fresh, true, true}}
		r := NewRegistration(store)
		open, err := r.Available(t.Context())
		if err != nil || open != fresh {
			t.Fatal(open, err)
		}
		for _, key := range []string{"", "wrong"} {
			if err := r.Register(t.Context(), "invited", "invited user password", &key); !errors.Is(err, ErrInvalidInvitation) || store.admins != 0 || store.state.NeverCompleted != fresh {
				t.Fatal("invalid invitation accepted", err)
			}
		}
		key := "valid-invite"
		if err := r.Register(t.Context(), "invited", "invited user password", &key); err != nil || store.admins != 0 || store.state.NeverCompleted {
			t.Fatal(err)
		}
	}
}
