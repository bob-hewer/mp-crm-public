package iam

import (
	"context"
	"errors"
	"sync"
	"testing"
)

type memoryBootstrap struct {
	sync.Mutex
	state    RegistrationState
	admins   int
	fail     bool
	identity RegistrationIdentity
}

func (m *memoryBootstrap) InvitationTarget(_ context.Context, key string) (string, error) {
	switch key {
	case "valid-invite":
		return "invited1", nil
	case "by-email":
		return "invited@example.com", nil
	}
	return "", ErrInvalidInvitation
}

func (m *memoryBootstrap) State(context.Context) (RegistrationState, error) {
	m.Lock()
	defer m.Unlock()
	return m.state, nil
}

type testTx struct {
	state    RegistrationState
	admins   int
	fail     bool
	identity RegistrationIdentity
}

func (tx *testTx) State(context.Context) (RegistrationState, error) { return tx.state, nil }
func (tx *testTx) CreateAdministrator(_ context.Context, identity RegistrationIdentity, verifier string) error {
	tx.identity = identity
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
	tx := testTx{state: m.state, admins: m.admins, fail: m.fail}
	if err := fn(&tx); err != nil {
		return err
	}
	m.state, m.admins, m.identity = tx.state, tx.admins, tx.identity
	return nil
}
func TestRegistrationEligibility(t *testing.T) {
	for _, s := range []RegistrationState{{}, {NeverCompleted: true, NoUsers: false, NoBusinessData: true}, {NeverCompleted: true, NoUsers: true, NoBusinessData: false}, {NeverCompleted: false, NoUsers: true, NoBusinessData: true}} {
		store := &memoryBootstrap{state: s}
		reg := NewRegistration(store)
		if open, err := reg.Available(t.Context()); open || err != nil {
			t.Fatal(s, open, err)
		}
		if err := reg.Register(t.Context(), "firstuser", "secret", nil); !errors.Is(err, ErrInvitationRequired) || store.admins != 0 {
			t.Fatal(s, err)
		}
	}
}
func TestRegistrationCommitAndPermanentClosure(t *testing.T) {
	initial := RegistrationState{NeverCompleted: true, NoUsers: true, NoBusinessData: true}
	store := &memoryBootstrap{state: initial, fail: true}
	reg := NewRegistration(store)
	const password = "sufficient test password"
	if err := reg.Register(t.Context(), "firstuser", password, nil); err == nil || store.admins != 0 || store.state != initial {
		t.Fatal("failed transaction leaked state")
	}
	store.fail = false
	results := make(chan error, 8)
	for range cap(results) {
		go func() { results <- reg.Register(t.Context(), "firstuser", password, nil) }()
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
	if err := reg.Register(t.Context(), "anotheruser", password, nil); !errors.Is(err, ErrInvitationRequired) {
		t.Fatal("deleting last user reopened registration", err)
	}
}

func (tx *testTx) CreateInvitedAccount(ctx context.Context, identity RegistrationIdentity, verifier, key string) error {
	target, err := (&memoryBootstrap{}).InvitationTarget(ctx, key)
	if err != nil || (identity.Login != target && identity.Email != target) {
		return ErrInvalidInvitation
	}
	tx.identity = identity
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
			if err := r.Register(t.Context(), "invited1", "invited user password", &key); !errors.Is(err, ErrInvalidInvitation) || store.admins != 0 || store.state.NeverCompleted != fresh {
				t.Fatal("invalid invitation accepted", err)
			}
		}
		key := "valid-invite"
		if err := r.Register(t.Context(), "invited1", "invited user password", &key); err != nil || store.admins != 0 || store.state.NeverCompleted {
			t.Fatal(err)
		}
	}
}

func TestRegistrationProfile(t *testing.T) {
	ctx := t.Context()
	raw := RegistrationIdentity{Name: "  Иван Петров  ", Login: " Invoice.Owner ", Email: " INVOICE@Example.COM "}
	want := RegistrationIdentity{Name: "Иван Петров", Login: "invoice.owner", Email: "invoice@example.com"}
	const password = "valid registration password"
	store := &memoryBootstrap{state: RegistrationState{true, true, true}}
	service := NewRegistration(store)
	for _, field := range []string{"name", "login", "email", "password"} {
		bad, pass := raw, password
		switch field {
		case "name":
			bad.Name = " \n "
		case "login":
			bad.Login = raw.Email
		case "email":
			bad.Email = raw.Login
		case "password":
			pass = "short"
		}
		err := service.RegisterProfile(ctx, bad, pass, nil)
		var problem *RegistrationError
		if !errors.As(err, &problem) || problem.Field != field || !errors.Is(err, ErrInvalidRegistration) || store.admins != 0 {
			t.Fatalf("field %s: %v, administrators %d", field, err, store.admins)
		}
	}
	if err := service.RegisterProfile(ctx, raw, password, nil); err != nil || store.identity != want || store.admins != 1 {
		t.Fatal(err, store.identity)
	}
	if err := service.RegisterProfile(ctx, raw, password, nil); !errors.Is(err, ErrInvitationRequired) {
		t.Fatal(err)
	}
}

func TestRegistrationInvitationTarget(t *testing.T) {
	ctx := t.Context()
	store := &memoryBootstrap{}
	service := NewRegistration(store)
	const password = "valid invitation password"
	for _, test := range []struct {
		key  string
		want InvitationTarget
	}{
		{"valid-invite", InvitationTarget{Login: "invited1"}},
		{"by-email", InvitationTarget{Email: "invited@example.com"}},
	} {
		target, err := service.PreviewInvitation(ctx, test.key)
		if err != nil || target != test.want {
			t.Fatal(target, err)
		}
		input := RegistrationIdentity{Name: "Guest User", Login: "guestuser", Email: "guest@example.com"}
		if err := service.RegisterProfile(ctx, input, password, &test.key); !errors.Is(err, ErrInvalidInvitation) {
			t.Fatal(err)
		}
		if target.Email != "" {
			input.Email = target.Email
		} else {
			input.Login = target.Login
		}
		if err := service.RegisterProfile(ctx, input, password, &test.key); err != nil || store.identity != input || store.admins != 0 {
			t.Fatal(err, store.identity)
		}
	}
	for _, key := range []string{"", "expired"} {
		if _, err := service.PreviewInvitation(ctx, key); !errors.Is(err, ErrInvalidInvitation) {
			t.Fatal(err)
		}
	}
}
